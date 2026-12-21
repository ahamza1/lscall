/**
 * Phase 3 (M6): optional LSP refiner (`lscall scan --lsp`).
 *
 * Strictly opt-in and best-effort. For each language present among the refinement targets we look up a
 * local language server on PATH (never install, never probe unknown binaries by spawning them). If none
 * is found we emit an explicit warning and keep the tree-sitter facts. Any spawn error, protocol error,
 * timeout or crash of a server => warning, and that language contributes NOTHING (all-or-nothing per
 * language keeps the output independent of response timing). This function never throws.
 *
 * Targets:
 *   - edges with confidence "dynamic", or whose ambiguityReason mentions a wrapper / indirection;
 *   - `unresolved` entries.
 * For each target we ask textDocument/definition and textDocument/implementation at the callee position
 * of the call on that line. If a returned location lands on a known route/handler/rpc/queue node
 * location (same file, node line within [defStart - 3, defEnd] so decorators/annotations count), we add
 * an `inferred` edge (never exact) with ambiguityReason "resolved via LSP (<server>)" and
 * resolvedFrom ["lsp:<relfile>:<line>"]. Existing edges are never modified.
 */
import { spawn as nodeSpawn } from "node:child_process";
import { accessSync, constants, existsSync, readFileSync, statSync } from "node:fs";
import { basename, delimiter, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import type { CallEdge, CallNode, EdgeKind, SourceLocation } from "../core/types.js";
import { edgeId } from "../core/canonical.js";
import type { ExtractResult, Unresolved } from "../extractors/types.js";
import { LspClient, type SpawnFn } from "./lsp-client.js";

export type LspLanguage = "ts" | "py" | "go" | "java" | "kotlin" | "cs";

export interface LspServerSpec {
  command: string;
  args: string[];
  /** Display name used in ambiguityReason; defaults to basename(command) without extension. */
  name?: string;
}

export interface LspRefineInput {
  /** Absolute scan roots (ctx.roots). Relative files in results are resolved against these. */
  roots: string[];
  /** Extractor results, unchanged order. */
  results: ExtractResult[];
  /** Languages enabled for this scan (e.g. ["ts","py"]); targets in other languages are skipped. */
  languages: string[];
  /** Optional: service of an absolute file (ctx.serviceOf) — used to give unresolved entries a source. */
  serviceOf?: (absFile: string) => string;
}

export interface LspRefineOptions {
  /** Per-language server overrides (first entry of DEFAULT_SERVERS otherwise; first found on PATH wins). */
  servers?: Partial<Record<string, LspServerSpec | LspServerSpec[]>>;
  /** Global budget for the whole refinement (default 60000ms). */
  timeoutMs?: number;
  /** Per-request timeout (default 10000ms, capped by the remaining global budget). */
  requestTimeoutMs?: number;
  /** Injectable process spawner (tests). Defaults to node:child_process.spawn. */
  spawn?: SpawnFn;
  /** Injectable PATH lookup (tests). Defaults to a filesystem PATH search (no spawning). */
  which?: (command: string) => string | undefined;
  log?: (msg: string) => void;
}

export interface LspRefineOutput {
  /** Input results plus (when anything was resolved) one trailing ExtractResult holding the new edges. */
  results: ExtractResult[];
  /** Sorted, human-readable warnings (missing servers, crashes, timeouts). */
  warnings: string[];
  /** Sorted `<lang>:<server>` entries for servers that completed successfully. */
  used: string[];
}

export const DEFAULT_SERVERS: Record<LspLanguage, LspServerSpec[]> = {
  ts: [{ command: "typescript-language-server", args: ["--stdio"] }],
  py: [
    { command: "pyright-langserver", args: ["--stdio"] },
    { command: "pylsp", args: [] },
  ],
  go: [{ command: "gopls", args: [] }],
  java: [{ command: "jdtls", args: [] }],
  kotlin: [{ command: "kotlin-language-server", args: [] }],
  cs: [
    { command: "csharp-ls", args: [] },
    { command: "OmniSharp", args: ["-lsp"] },
  ],
};

const EXT_LANG: Record<string, LspLanguage> = {
  ".ts": "ts", ".tsx": "ts", ".mts": "ts", ".cts": "ts", ".js": "ts", ".jsx": "ts", ".mjs": "ts", ".cjs": "ts",
  ".py": "py",
  ".go": "go",
  ".java": "java",
  ".kt": "kotlin", ".kts": "kotlin",
  ".cs": "cs",
};

const LSP_LANGUAGE_ID: Record<string, string> = {
  ".ts": "typescript", ".mts": "typescript", ".cts": "typescript", ".tsx": "typescriptreact",
  ".js": "javascript", ".mjs": "javascript", ".cjs": "javascript", ".jsx": "javascriptreact",
  ".py": "python", ".go": "go", ".java": "java", ".kt": "kotlin", ".kts": "kotlin", ".cs": "csharp",
};

export function languageOfFile(file: string): LspLanguage | undefined {
  return EXT_LANG[extname(file).toLowerCase()];
}

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const WRAPPER_RE = /wrapper|indirect/i;
const TARGET_KINDS = new Set(["route", "handler", "rpc", "queue", "graphql_op"]);
const COMPAT: Partial<Record<EdgeKind, Set<string>>> = {
  http_call: new Set(["route", "handler"]),
  rpc_call: new Set(["rpc", "handler"]),
  publishes: new Set(["queue"]),
  consumes: new Set(["queue"]),
};

/** PATH lookup without spawning anything. Absolute/relative paths are checked directly. */
export function findOnPath(command: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const isExec = (p: string) => {
    try {
      if (!statSync(p).isFile()) return false;
      if (process.platform !== "win32") accessSync(p, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  };
  if (command.includes("/") || command.includes(sep)) return isExec(command) ? resolve(command) : undefined;
  const exts = process.platform === "win32" ? ["", ...(env.PATHEXT ?? ".EXE;.CMD;.BAT").split(";").map((e) => e.toLowerCase())] : [""];
  for (const dir of (env.PATH ?? "").split(delimiter).filter(Boolean)) {
    for (const ext of exts) {
      const p = join(dir, command + ext);
      if (isExec(p)) return p;
    }
  }
  return undefined;
}

interface Target {
  lang: LspLanguage;
  abs: string;
  rel: string;
  repo: string;
  line: number; // 1-based
  column: number; // 1-based (as reported)
  source?: string; // node id
  kind?: EdgeKind;
  /** Existing edge target, to avoid re-adding the same edge. */
  origTarget?: string;
}

interface Candidate {
  id: string;
  kind: string;
  file: string; // rel
  line: number;
}

interface LspPosition {
  line: number;
  character: number;
}
interface LspRange {
  start: LspPosition;
  end: LspPosition;
}
type LspLoc = { uri: string; range: LspRange } | { targetUri: string; targetRange: LspRange; targetSelectionRange?: LspRange };

function resolveAbs(roots: string[], rel: string): string | undefined {
  if (isAbsolute(rel)) return existsSync(rel) ? rel : undefined;
  for (const r of [...roots].sort(cmp)) {
    const p = resolve(r, rel);
    if (existsSync(p)) return p;
  }
  return undefined;
}

function toRel(roots: string[], abs: string): string | undefined {
  const root = roots.filter((r) => abs === r || abs.startsWith(r + sep)).sort((a, b) => b.length - a.length)[0];
  return root ? relative(root, abs).split(sep).join("/") : undefined;
}

/** Callee position on a line: identifier just before the first "(" at/after `col0`; else first non-space. */
export function calleePosition(lineText: string, col0: number): number {
  const from = Math.max(0, Math.min(col0, lineText.length));
  const paren = lineText.indexOf("(", from);
  if (paren > 0) {
    let end = paren;
    while (end > from && /\s/.test(lineText[end - 1])) end--;
    let start = end;
    while (start > 0 && /[\w$]/.test(lineText[start - 1])) start--;
    if (start < end) return start;
  }
  const ws = /\S/.exec(lineText.slice(from));
  return ws ? from + ws.index : from;
}

function collectTargets(input: LspRefineInput, langs: Set<string>): Target[] {
  const out = new Map<string, Target>();
  const add = (t: Omit<Target, "lang" | "abs"> & { file: string }) => {
    const lang = languageOfFile(t.file);
    if (!lang || !langs.has(lang)) return;
    const abs = resolveAbs(input.roots, t.file);
    if (!abs) return;
    const key = `${t.rel}\u0000${String(t.line).padStart(8, "0")}\u0000${String(t.column).padStart(6, "0")}\u0000${t.source ?? ""}\u0000${t.kind ?? ""}`;
    if (!out.has(key)) out.set(key, { lang, abs, rel: t.rel, repo: t.repo, line: t.line, column: t.column, source: t.source, kind: t.kind, origTarget: t.origTarget });
  };
  const edgeAt = new Map<string, CallEdge>();
  for (const r of input.results) {
    for (const e of r.edges) {
      const isTarget = e.confidence === "dynamic" || (e.ambiguityReason !== undefined && WRAPPER_RE.test(e.ambiguityReason));
      for (const l of e.locations) {
        const k = `${l.file}:${l.line}`;
        const prev = edgeAt.get(k);
        if (!prev || cmp(e.id, prev.id) < 0) edgeAt.set(k, e);
        if (isTarget) add({ file: l.file, rel: l.file, repo: l.repo, line: l.line, column: l.column, source: e.source, kind: e.kind, origTarget: e.target });
      }
    }
  }
  const repoDefault = input.results.flatMap((r) => [...r.nodes.flatMap((n) => n.locations), ...r.edges.flatMap((e) => e.locations)])[0]?.repo ?? basename(input.roots[0] ?? ".");
  for (const r of input.results) {
    for (const u of r.unresolved as Unresolved[]) {
      const e = edgeAt.get(`${u.file}:${u.line}`);
      if (e) {
        const l = e.locations.find((x) => x.file === u.file && x.line === u.line)!;
        add({ file: u.file, rel: u.file, repo: l.repo, line: u.line, column: l.column, source: e.source, kind: e.kind, origTarget: e.target });
      } else {
        const abs = resolveAbs(input.roots, u.file);
        const svc = abs && input.serviceOf ? input.serviceOf(abs) : undefined;
        add({ file: u.file, rel: u.file, repo: repoDefault, line: u.line, column: 1, source: svc ? `service:${svc}` : undefined });
      }
    }
  }
  return [...out.entries()].sort((a, b) => cmp(a[0], b[0])).map(([, t]) => t);
}

function collectCandidates(results: ExtractResult[]): Candidate[] {
  const out: Candidate[] = [];
  for (const r of results) {
    for (const n of r.nodes as CallNode[]) {
      if (!TARGET_KINDS.has(n.kind)) continue;
      for (const l of n.locations) out.push({ id: n.id, kind: n.kind, file: l.file, line: l.line });
    }
  }
  return out;
}

function kindForTarget(id: string): EdgeKind | undefined {
  if (id.startsWith("http:")) return "http_call";
  if (id.startsWith("grpc:")) return "rpc_call";
  return undefined;
}

function normLocs(raw: unknown): { uri: string; range: LspRange }[] {
  const arr = raw == null ? [] : Array.isArray(raw) ? raw : [raw];
  const out: { uri: string; range: LspRange }[] = [];
  for (const x of arr as LspLoc[]) {
    if (!x || typeof x !== "object") continue;
    if ("targetUri" in x && typeof x.targetUri === "string" && x.targetRange) out.push({ uri: x.targetUri, range: x.targetRange });
    else if ("uri" in x && typeof x.uri === "string" && x.range) out.push({ uri: x.uri, range: x.range });
  }
  return out;
}

interface Resolution {
  target: Target;
  defRel: string;
  defLine: number; // 1-based
  node: Candidate;
}

function matchCandidate(cands: Candidate[], defRel: string, startLine: number, endLine: number, kind?: EdgeKind): Candidate | undefined {
  const compat = kind ? COMPAT[kind] : undefined;
  const hits = cands
    .filter((c) => c.file === defRel && c.line >= startLine - 3 && c.line <= Math.max(startLine, endLine))
    .filter((c) => !compat || compat.has(c.kind));
  hits.sort((a, b) => Math.abs(a.line - startLine) - Math.abs(b.line - startLine) || cmp(a.id, b.id));
  return hits[0];
}

async function runLanguage(
  lang: LspLanguage,
  server: LspServerSpec,
  name: string,
  targets: Target[],
  cands: Candidate[],
  roots: string[],
  opts: { spawn: SpawnFn; deadline: number; requestTimeoutMs: number; log: (m: string) => void },
): Promise<Resolution[]> {
  const budget = () => {
    const left = opts.deadline - Date.now();
    if (left <= 0) throw new Error("global LSP time budget exhausted");
    return Math.min(opts.requestTimeoutMs, left);
  };
  const cwd = [...roots].sort(cmp)[0] ?? process.cwd();
  const client = LspClient.start(opts.spawn, server.command, server.args, cwd);
  try {
    await client.request(
      "initialize",
      {
        processId: process.pid,
        rootUri: pathToFileURL(cwd).href,
        workspaceFolders: [...roots].sort(cmp).map((r) => ({ uri: pathToFileURL(r).href, name: basename(r) })),
        capabilities: {
          textDocument: {
            definition: { linkSupport: true },
            implementation: { linkSupport: true },
            synchronization: { didSave: false },
          },
          workspace: { configuration: true, workspaceFolders: true },
        },
        initializationOptions: {},
      },
      budget(),
    );
    client.notify("initialized", {});
    const opened = new Set<string>();
    const out: Resolution[] = [];
    for (const t of targets) {
      const uri = pathToFileURL(t.abs).href;
      let text: string;
      try {
        text = readFileSync(t.abs, "utf8");
      } catch {
        continue;
      }
      if (!opened.has(uri)) {
        opened.add(uri);
        client.notify("textDocument/didOpen", { textDocument: { uri, languageId: LSP_LANGUAGE_ID[extname(t.abs).toLowerCase()] ?? lang, version: 1, text } });
      }
      const lineText = text.split(/\r?\n/)[t.line - 1] ?? "";
      const position = { line: t.line - 1, character: calleePosition(lineText, Math.max(0, t.column - 1)) };
      const params = { textDocument: { uri }, position };
      const locs = [
        ...normLocs(await client.request("textDocument/definition", params, budget())),
        ...normLocs(await client.request("textDocument/implementation", params, budget()).catch((e: Error) => {
          // implementation is optional: "method not found"-style errors are fine, crashes/timeouts are not
          if (client.failure || /timed out/.test(e.message)) throw e;
          return null;
        })),
      ];
      const seen = new Set<string>();
      const matches: Resolution[] = [];
      for (const l of locs) {
        let abs: string;
        try {
          abs = fileURLToPath(l.uri);
        } catch {
          continue;
        }
        const defRel = toRel(roots, abs);
        if (!defRel) continue;
        const startLine = l.range.start.line + 1;
        const node = matchCandidate(cands, defRel, startLine, l.range.end.line + 1, t.kind);
        if (!node) continue;
        const k = `${node.id}\u0000${defRel}:${startLine}`;
        if (seen.has(k)) continue;
        seen.add(k);
        matches.push({ target: t, defRel, defLine: startLine, node });
      }
      out.push(...matches);
    }
    opts.log(`lsp: ${lang} via ${name}: ${targets.length} queries, ${out.length} resolutions`);
    return out;
  } finally {
    await client.close(Math.min(2000, Math.max(1, opts.deadline - Date.now())));
  }
}

function serverName(s: LspServerSpec): string {
  return s.name ?? basename(s.command).replace(/\.(exe|cmd|bat)$/i, "");
}

/**
 * Refine extractor results with local language servers. Never throws; on any problem the input results
 * are returned unchanged (per language) together with an explicit warning.
 */
export async function refineWithLsp(input: LspRefineInput, opts: LspRefineOptions = {}): Promise<LspRefineOutput> {
  const warnings: string[] = [];
  const used: string[] = [];
  const log = opts.log ?? (() => {});
  try {
    const langs = new Set(input.languages.flatMap((l) => (l === "java" ? ["java", "kotlin"] : [l])));
    const targets = collectTargets(input, langs);
    if (!targets.length) return { results: input.results, warnings, used };
    const cands = collectCandidates(input.results);
    const byLang = new Map<LspLanguage, Target[]>();
    for (const t of targets) byLang.set(t.lang, [...(byLang.get(t.lang) ?? []), t]);
    const which = opts.which ?? ((c: string) => findOnPath(c));
    const spawn = opts.spawn ?? (nodeSpawn as unknown as SpawnFn);
    const deadline = Date.now() + (opts.timeoutMs ?? 60_000);
    const requestTimeoutMs = opts.requestTimeoutMs ?? 10_000;

    const jobs = [...byLang.keys()].sort(cmp).map(async (lang) => {
      const override = opts.servers?.[lang];
      const specs = override ? (Array.isArray(override) ? override : [override]) : DEFAULT_SERVERS[lang];
      const found = specs.map((s) => ({ s, path: which(s.command) })).find((x) => x.path);
      if (!found) {
        const cmdText = specs.map((s) => s.command).join('" or "');
        warnings.push(`lsp: ${lang} server "${cmdText}" not found on PATH; falling back to tree-sitter facts`);
        return [] as Resolution[];
      }
      const name = serverName(found.s);
      try {
        const res = await runLanguage(lang, { ...found.s, command: found.path! }, name, byLang.get(lang)!, cands, input.roots, { spawn, deadline, requestTimeoutMs, log });
        used.push(`${lang}:${name}`);
        return res;
      } catch (e) {
        warnings.push(`lsp: ${lang} server "${found.s.command}" failed (${(e as Error).message}); falling back to tree-sitter facts`);
        return [] as Resolution[];
      }
    });
    const resolutions = (await Promise.all(jobs)).flat();

    const existing = new Set(input.results.flatMap((r) => r.edges.map((e) => e.id)));
    const added = new Map<string, CallEdge>();
    for (const r of resolutions) {
      const t = r.target;
      if (!t.source) continue;
      const kind = t.kind ?? kindForTarget(r.node.id);
      if (!kind) continue;
      if (r.node.id === t.source || r.node.id === t.origTarget) continue;
      const id = edgeId(t.source, kind, r.node.id);
      if (existing.has(id)) continue;
      const loc: SourceLocation = { repo: t.repo, file: t.rel, line: t.line, column: t.column };
      const lang = t.lang;
      const srvName = used.find((u) => u.startsWith(`${lang}:`))?.slice(lang.length + 1) ?? lang;
      const evidence = `lsp:${r.defRel}:${r.defLine}`;
      const prev = added.get(id);
      if (prev) {
        const locKey = (l: SourceLocation) => `${l.repo}\u0000${l.file}\u0000${String(l.line).padStart(8, "0")}\u0000${String(l.column).padStart(6, "0")}`;
        const locs = new Map([...prev.locations, loc].map((l) => [locKey(l), l]));
        prev.locations = [...locs.keys()].sort(cmp).map((k) => locs.get(k)!);
        prev.resolvedFrom = [...new Set([...(prev.resolvedFrom ?? []), evidence])].sort(cmp);
      } else {
        added.set(id, {
          id,
          source: t.source,
          target: r.node.id,
          kind,
          confidence: "inferred",
          locations: [loc],
          ambiguityReason: `resolved via LSP (${srvName})`,
          resolvedFrom: [evidence],
        });
      }
    }
    warnings.sort(cmp);
    used.sort(cmp);
    if (!added.size) return { results: input.results, warnings, used };
    const edges = [...added.values()].sort((a, b) => cmp(a.id, b.id));
    return { results: [...input.results, { nodes: [], edges, filesScanned: 0, unresolved: [] }], warnings, used };
  } catch (e) {
    warnings.push(`lsp: refinement aborted (${(e as Error).message}); falling back to tree-sitter facts`);
    return { results: input.results, warnings: warnings.sort(cmp), used: [] };
  }
}
