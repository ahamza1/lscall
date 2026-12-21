/**
 * Minimal JSON-RPC 2.0 over stdio client for the Language Server Protocol (Content-Length framing).
 * No dependencies. Every request has a timeout; a crashed/exited server rejects all pending requests.
 * Server -> client requests (workspace/configuration, client/registerCapability, ...) are answered
 * with benign defaults so servers don't stall waiting for us.
 */
import type { ChildProcess, SpawnOptions } from "node:child_process";

export type SpawnFn = (command: string, args: string[], options: SpawnOptions) => ChildProcess;

interface Pending {
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
}

export class LspClient {
  private nextId = 1;
  private buf = Buffer.alloc(0);
  private pending = new Map<number, Pending>();
  private dead: Error | undefined;
  readonly stderr: string[] = [];

  constructor(private readonly proc: ChildProcess) {
    proc.stdout?.on("data", (chunk: Buffer) => this.onData(chunk));
    proc.stderr?.on("data", (chunk: Buffer) => {
      if (this.stderr.length < 50) this.stderr.push(String(chunk));
    });
    proc.on("error", (e) => this.fail(new Error(`spawn error: ${e.message}`)));
    proc.on("exit", (code, signal) => this.fail(new Error(`server exited (code ${code ?? "null"}${signal ? `, signal ${signal}` : ""})`)));
    proc.stdin?.on("error", (e) => this.fail(new Error(`stdin error: ${e.message}`)));
  }

  static start(spawn: SpawnFn, command: string, args: string[], cwd: string): LspClient {
    const proc = spawn(command, args, { cwd, stdio: ["pipe", "pipe", "pipe"], env: process.env });
    return new LspClient(proc);
  }

  get failure(): Error | undefined {
    return this.dead;
  }

  private fail(err: Error) {
    if (this.dead) return;
    this.dead = err;
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(err);
    }
    this.pending.clear();
  }

  private write(msg: object) {
    if (this.dead) return;
    const body = Buffer.from(JSON.stringify({ jsonrpc: "2.0", ...msg }), "utf8");
    try {
      this.proc.stdin?.write(Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, "ascii"), body]));
    } catch (e) {
      this.fail(e instanceof Error ? e : new Error(String(e)));
    }
  }

  private onData(chunk: Buffer) {
    this.buf = Buffer.concat([this.buf, chunk]);
    for (;;) {
      const headerEnd = this.buf.indexOf("\r\n\r\n");
      if (headerEnd < 0) return;
      const header = this.buf.subarray(0, headerEnd).toString("ascii");
      const m = /Content-Length:\s*(\d+)/i.exec(header);
      if (!m) {
        this.fail(new Error("protocol error: missing Content-Length header"));
        return;
      }
      const len = Number(m[1]);
      const start = headerEnd + 4;
      if (this.buf.length < start + len) return;
      const body = this.buf.subarray(start, start + len).toString("utf8");
      this.buf = this.buf.subarray(start + len);
      let msg: { id?: number | string; method?: string; params?: unknown; result?: unknown; error?: { message?: string } };
      try {
        msg = JSON.parse(body);
      } catch {
        this.fail(new Error("protocol error: invalid JSON body"));
        return;
      }
      this.onMessage(msg);
    }
  }

  private onMessage(msg: { id?: number | string; method?: string; params?: unknown; result?: unknown; error?: { message?: string } }) {
    if (msg.method !== undefined) {
      // server -> client request (has id) or notification (no id)
      if (msg.id !== undefined) this.write({ id: msg.id, result: defaultReply(msg.method, msg.params) });
      return;
    }
    if (typeof msg.id !== "number") return;
    const p = this.pending.get(msg.id);
    if (!p) return;
    this.pending.delete(msg.id);
    clearTimeout(p.timer);
    if (msg.error) p.reject(new Error(`server error: ${msg.error.message ?? "unknown"}`));
    else p.resolve(msg.result);
  }

  request<T = unknown>(method: string, params: unknown, timeoutMs: number): Promise<T> {
    if (this.dead) return Promise.reject(this.dead);
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} timed out after ${timeoutMs}ms`));
      }, Math.max(1, timeoutMs));
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
      this.write({ id, method, params });
    });
  }

  notify(method: string, params: unknown) {
    this.write({ method, params });
  }

  /** Polite shutdown (bounded), then force-kill. Never throws. */
  async close(timeoutMs: number): Promise<void> {
    if (!this.dead) {
      try {
        await this.request("shutdown", null, timeoutMs);
        this.notify("exit", null);
      } catch {
        /* ignore */
      }
    }
    this.fail(new Error("client closed"));
    try {
      this.proc.stdin?.end();
    } catch {
      /* ignore */
    }
    if (this.proc.exitCode === null && this.proc.signalCode === null) {
      try {
        this.proc.kill("SIGKILL");
      } catch {
        /* ignore */
      }
    }
  }
}

function defaultReply(method: string, params: unknown): unknown {
  if (method === "workspace/configuration") {
    const items = (params as { items?: unknown[] } | undefined)?.items;
    return Array.isArray(items) ? items.map(() => null) : [];
  }
  if (method === "workspace/workspaceFolders") return null;
  return null;
}
