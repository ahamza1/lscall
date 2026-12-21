import { describe, expect, it, beforeAll, afterAll } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { calleePosition, findOnPath, refineWithLsp, type LspServerSpec } from "../src/refiners/lsp.js";
import type { ExtractResult } from "../src/extractors/types.js";

const FAKE = resolve(__dirname, "fixtures/lsp/fake-server.mjs");
let root: string;
let mapFile: string;

const loc = (file: string, line: number, column = 1) => ({ repo: "estate", file, line, column });

function baseResults(): ExtractResult[] {
  return [
    {
      nodes: [
        { id: "http:POST:/orders", kind: "route", label: "POST /orders", service: "orders", confidence: "exact", locations: [loc("orders/routes.py", 10)] },
        { id: "http:GET:/orders/{id}", kind: "route", label: "GET /orders/{id}", service: "orders", confidence: "exact", locations: [loc("orders/routes.py", 20)] },
        { id: "kafka:orders.created", kind: "queue", label: "orders.created", service: "unknown", confidence: "exact", locations: [loc("orders/routes.py", 12)] },
        { id: "service:web", kind: "service", label: "web", service: "web", confidence: "exact", locations: [] },
      ],
      edges: [
        { id: "http:POST:/orders|http_call|service:orders", source: "http:POST:/orders", target: "service:orders", kind: "http_call", confidence: "exact", locations: [loc("orders/routes.py", 10)] },
        {
          id: "service:web|http_call|http:ANY:<dynamic>",
          source: "service:web",
          target: "http:ANY:<dynamic>",
          kind: "http_call",
          confidence: "dynamic",
          locations: [loc("web/client.py", 5, 5)],
          ambiguityReason: "URL built by wrapper",
        },
      ],
      filesScanned: 3,
      unresolved: [
        { file: "web/client.py", line: 5, reason: "URL built by wrapper" },
        { file: "web/other.py", line: 2, reason: "call through indirection" },
      ],
    },
  ];
}

const server = (mode: string): LspServerSpec => ({ command: process.execPath, args: [FAKE, mode, mapFile], name: "fake" });
const input = (languages = ["py"]) => ({ roots: [root], results: baseResults(), languages, serviceOf: (abs: string) => (abs.includes("/web/") ? "web" : "orders") });

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "lscall-lsp-")));
  mkdirSync(join(root, "web"));
  mkdirSync(join(root, "orders"));
  writeFileSync(join(root, "web/client.py"), "from api import create_order\n\n\ndef go(payload):\n    data = api.create_order(payload)\n    return data\n");
  writeFileSync(join(root, "web/other.py"), "def f():\n    x = fetch_order(1)\n");
  const routes = Array.from({ length: 25 }, (_, i) => `# line ${i + 1}`);
  routes[9] = '@app.post("/orders")';
  routes[10] = "def create_order(body):";
  routes[19] = '@app.get("/orders/{id}")';
  routes[20] = "def fetch_order(id):";
  writeFileSync(join(root, "orders/routes.py"), routes.join("\n") + "\n");
  mapFile = join(root, "map.json");
  const routesAbs = join(root, "orders/routes.py");
  writeFileSync(
    mapFile,
    JSON.stringify({
      // "    data = api.create_order(payload)" -> callee `create_order` at character 15
      "client.py:4:15": [{ file: routesAbs, line: 10, endLine: 13, link: true }],
      "other.py:1": [{ file: routesAbs, line: 20 }],
    }),
  );
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("calleePosition", () => {
  it("picks the identifier right before the first paren", () => {
    expect(calleePosition("    data = api.create_order(payload)", 4)).toBe(15);
    expect(calleePosition("    x = fetch_order (1)", 0)).toBe(8);
    expect(calleePosition("    no_call_here", 0)).toBe(4);
  });
});

describe("findOnPath", () => {
  it("finds node via absolute path and rejects unknown binaries", () => {
    expect(findOnPath(process.execPath)).toBe(process.execPath);
    expect(findOnPath("lscall-definitely-missing-lsp-binary")).toBeUndefined();
  });
});

describe("refineWithLsp", () => {
  it("adds inferred edges for definitions that land on known routes", async () => {
    const out = await refineWithLsp(input(), { servers: { py: server("ok") }, requestTimeoutMs: 5000 });
    expect(out.warnings).toEqual([]);
    expect(out.used).toEqual(["py:fake"]);
    expect(out.results.length).toBe(2);
    expect(out.results[0]).toEqual(baseResults()[0]);
    expect(out.results[1]).toEqual({
      nodes: [],
      filesScanned: 0,
      unresolved: [],
      edges: [
        {
          id: "service:web|http_call|http:GET:/orders/{id}",
          source: "service:web",
          target: "http:GET:/orders/{id}",
          kind: "http_call",
          confidence: "inferred",
          locations: [loc("web/other.py", 2)],
          ambiguityReason: "resolved via LSP (fake)",
          resolvedFrom: ["lsp:orders/routes.py:21"],
        },
        {
          id: "service:web|http_call|http:POST:/orders",
          source: "service:web",
          target: "http:POST:/orders",
          kind: "http_call",
          confidence: "inferred",
          locations: [loc("web/client.py", 5, 5)],
          ambiguityReason: "resolved via LSP (fake)",
          resolvedFrom: ["lsp:orders/routes.py:11"],
        },
      ],
    });
    // deterministic across runs
    const again = await refineWithLsp(input(), { servers: { py: server("ok") }, requestTimeoutMs: 5000 });
    expect(JSON.stringify(again)).toBe(JSON.stringify(out));
  });

  it("missing binary => explicit warning and identical results", async () => {
    const inp = input();
    const out = await refineWithLsp(inp, { servers: { py: { command: "lscall-no-such-lsp-xyz", args: [] } } });
    expect(out.warnings).toEqual(['lsp: py server "lscall-no-such-lsp-xyz" not found on PATH; falling back to tree-sitter facts']);
    expect(out.results).toBe(inp.results);
    expect(out.results).toEqual(baseResults());
    expect(out.used).toEqual([]);
  });

  it("default server table: none on PATH => warning naming the candidates", async () => {
    const out = await refineWithLsp(input(), { which: () => undefined });
    expect(out.warnings).toEqual(['lsp: py server "pyright-langserver" or "pylsp" not found on PATH; falling back to tree-sitter facts']);
    expect(out.results).toEqual(baseResults());
  });

  it("languages not enabled => no queries, no warnings", async () => {
    let spawned = false;
    const out = await refineWithLsp(input(["ts"]), { spawn: (() => { spawned = true; throw new Error("no"); }) as never });
    expect(spawned).toBe(false);
    expect(out).toEqual({ results: baseResults(), warnings: [], used: [] });
  });

  it.each(["crash", "crash-on-definition"])("server %s => warning and unchanged results", async (mode) => {
    const out = await refineWithLsp(input(), { servers: { py: server(mode) }, requestTimeoutMs: 5000 });
    expect(out.warnings).toHaveLength(1);
    expect(out.warnings[0]).toMatch(/^lsp: py server ".*" failed \(server exited .*\); falling back to tree-sitter facts$/);
    expect(out.results).toEqual(baseResults());
    expect(out.used).toEqual([]);
  });

  it("hanging server times out gracefully", async () => {
    const t0 = Date.now();
    const out = await refineWithLsp(input(), { servers: { py: server("hang") }, requestTimeoutMs: 300, timeoutMs: 5000 });
    expect(Date.now() - t0).toBeLessThan(4000);
    expect(out.warnings).toHaveLength(1);
    expect(out.warnings[0]).toMatch(/timed out after 300ms/);
    expect(out.results).toEqual(baseResults());
  });

  it("global budget exhaustion is a graceful failure", async () => {
    const out = await refineWithLsp(input(), { servers: { py: server("hang") }, requestTimeoutMs: 10_000, timeoutMs: 400 });
    expect(out.warnings[0]).toMatch(/failed \(.*(timed out|budget).*\)/);
    expect(out.results).toEqual(baseResults());
  });

  it("spawn throwing synchronously => warning, never throws", async () => {
    const out = await refineWithLsp(input(), {
      servers: { py: server("ok") },
      spawn: (() => {
        throw new Error("EACCES");
      }) as never,
    });
    expect(out.warnings).toEqual([`lsp: py server "${process.execPath}" failed (EACCES); falling back to tree-sitter facts`]);
    expect(out.results).toEqual(baseResults());
  });
});
