import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Command } from "commander";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerMerge, runMerge } from "../src/cli/merge.js";
import type { CallEdge, CallGraph, CallNode } from "../src/core/types.js";
import { SCHEMA_VERSION } from "../src/core/types.js";
import { mergeGraphs, repoLabelFromPath, type MergeInput } from "../src/federation/merge.js";
import { federationReport, formatFederationReport } from "../src/federation/report.js";
import { stableStringify } from "../src/stitcher/stitch.js";

const FIX = resolve(import.meta.dirname, "fixtures/federation");
const NAMES = ["ts-web", "py-orders", "go-billing"];
const load = (name: string): MergeInput => ({ path: `tests/fixtures/federation/${name}.json`, graph: JSON.parse(readFileSync(join(FIX, `${name}.json`), "utf8")) as CallGraph });
const estate = () => NAMES.map(load);

function g(repo: string, nodes: CallNode[], edges: CallEdge[], meta: Partial<CallGraph["meta"]> = {}): CallGraph {
  const nodesById: Record<string, CallNode> = {};
  for (const n of nodes) nodesById[n.id] = n;
  const edgesById: Record<string, CallEdge> = {};
  for (const e of edges) edgesById[e.id] = e;
  return {
    meta: { schemaVersion: 2, generatedAt: "2026-01-01T00:00:00.000Z", contentDigest: `d-${repo}`, toolVersion: "1.5.0", coverage: { filesScanned: 1, unresolvedCount: 0 }, ...meta },
    nodesById,
    edgesById,
    outgoingById: {},
    incomingById: {},
  };
}
const loc = (repo: string, line = 1) => ({ repo, file: "f.ts", line, column: 1 });
const node = (id: string, repo: string, o: Partial<CallNode> = {}): CallNode => ({ id, kind: "route", label: id, service: "unknown", confidence: "exact", locations: [loc(repo)], ...o });
const edge = (source: string, kind: CallEdge["kind"], target: string, repo: string, o: Partial<CallEdge> = {}): CallEdge => ({
  id: `${source}|${kind}|${target}`,
  source,
  target,
  kind,
  confidence: "exact",
  locations: [loc(repo)],
  ...o,
});

describe("mergeGraphs", () => {
  it("is byte-identical regardless of input order", () => {
    const base = stableStringify(mergeGraphs(estate()).graph, 2);
    const perms = [
      [0, 1, 2],
      [2, 1, 0],
      [1, 0, 2],
      [2, 0, 1],
    ];
    for (const p of perms) {
      const inputs = p.map((i) => load(NAMES[i]));
      expect(stableStringify(mergeGraphs(inputs).graph, 2)).toBe(base);
    }
  });

  it("stitches by canonical id and records provenance", () => {
    const { graph } = mergeGraphs(estate());
    const fed = graph.meta.federation!;
    expect(graph.meta.schemaVersion).toBe(SCHEMA_VERSION);
    expect(fed.repos).toEqual(["go-billing", "py-orders", "ts-web"]);
    expect(fed.sourceArtifacts).toEqual([
      { path: "tests/fixtures/federation/go-billing.json", repo: "go-billing", contentDigest: "digest-billing" },
      { path: "tests/fixtures/federation/py-orders.json", repo: "py-orders", contentDigest: "digest-orders", commitSha: "bbb222" },
      { path: "tests/fixtures/federation/ts-web.json", repo: "ts-web", contentDigest: "digest-web", commitSha: "aaa111" },
    ]);
    expect(graph.meta.generatedAt).toBe("2026-12-03T00:00:00.000Z");
    expect(graph.meta.toolVersion).toBe("1.5.0");
    expect(graph.meta.commitSha).toBeUndefined();
    expect(graph.meta.coverage).toEqual({ filesScanned: 9, unresolvedCount: 1 });
    expect(graph.meta.languages).toEqual(["py"]);
    expect(graph.meta.contentDigest).toMatch(/^[0-9a-f]{64}$/);

    const post = graph.nodesById["http:POST:/orders"];
    expect(post.repos).toEqual(["py-orders", "ts-web"]);
    expect(post.service).toBe("orders"); // route owner wins over client-side "unknown"
    expect(post.confidence).toBe("exact");
    expect(post.meta).toEqual({ method: "POST", auth: "jwt" });
    expect(graph.nodesById["kafka:orders.created"].repos).toEqual(["go-billing", "py-orders"]);
    // v1 input got layers
    expect(graph.nodesById["service:billing"].layer).toBe("domain");
    expect(graph.edgesById["kafka:orders.created|consumes|service:billing"].layer).toBe("messaging");
    // every input edge survives
    const inputEdges = new Set(estate().flatMap((i) => Object.keys(i.graph.edgesById)));
    expect(Object.keys(graph.edgesById).sort()).toEqual([...inputEdges].sort());
    // indices consistent
    for (const [id, e] of Object.entries(graph.edgesById)) {
      expect(graph.outgoingById[e.source]).toContain(id);
      expect(graph.incomingById[e.target]).toContain(id);
    }
  });

  it("emits warnings for schemaVersion mismatch, dynamic sinks and orphans", () => {
    const { warnings } = mergeGraphs(estate());
    expect(warnings).toEqual([...warnings].sort());
    expect(warnings.some((w) => w.startsWith("schemaVersion mismatch"))).toBe(true);
    expect(warnings.some((w) => w.includes("http:ANY:<dynamic>") && w.includes("ts-web"))).toBe(true);
    expect(warnings.some((w) => w.startsWith("orphans: 1 unmatched"))).toBe(true);
  });

  it("confidence precedence exact > inferred > dynamic; locations merged; counts summed", () => {
    const a = g("a", [node("service:a", "a", { kind: "service", service: "a" }), node("http:GET:/x", "a", { confidence: "dynamic", locations: [] })], [
      edge("service:a", "http_call", "http:GET:/x", "a", { confidence: "dynamic", ambiguityReason: "dyn", count: 2, locations: [loc("a", 5), loc("a", 3)], resolvedFrom: ["b.env:1"] }),
    ]);
    const b = g("b", [node("service:a", "b", { kind: "service", service: "a", locations: [loc("b", 9)] }), node("http:GET:/x", "b", { confidence: "inferred", locations: [] })], [
      edge("service:a", "http_call", "http:GET:/x", "b", { confidence: "inferred", ambiguityReason: "inf", count: 1, resolvedFrom: ["a.env:2"] }),
    ]);
    const { graph } = mergeGraphs([
      { path: "a.json", graph: a },
      { path: "b.json", graph: b },
    ]);
    const e = graph.edgesById["service:a|http_call|http:GET:/x"];
    expect(e.confidence).toBe("inferred");
    expect(e.ambiguityReason).toBe("inf");
    expect(e.count).toBe(3);
    expect(e.resolvedFrom).toEqual(["a.env:2", "b.env:1"]);
    expect(e.locations.map((l) => `${l.repo}:${l.line}`)).toEqual(["a:3", "a:5", "b:1"]);
    expect(e.repos).toEqual(["a", "b"]);
    expect(graph.nodesById["http:GET:/x"].confidence).toBe("inferred");
    expect(graph.nodesById["service:a"].locations.map((l) => l.repo)).toEqual(["a", "b"]);

    const c = g("c", [node("http:GET:/x", "c")], [edge("service:a", "http_call", "http:GET:/x", "c")]);
    const r2 = mergeGraphs([
      { path: "a.json", graph: a },
      { path: "c.json", graph: c },
    ]).graph.edgesById["service:a|http_call|http:GET:/x"];
    expect(r2.confidence).toBe("exact");
    expect(r2.ambiguityReason).toBeUndefined();
  });

  it("records auth/method/kind conflicts without overwriting the winner", () => {
    const a = g("a", [node("grpc:p.S/M", "a", { kind: "rpc", service: "svc-a", meta: { auth: "mtls", method: "POST" } })], []);
    const b = g("b", [node("grpc:p.S/M", "b", { kind: "route", service: "unknown", confidence: "inferred", meta: { auth: "none", method: "GET" } })], []);
    const res = mergeGraphs([
      { path: "b.json", graph: b },
      { path: "a.json", graph: a },
    ]);
    const n = res.graph.nodesById["grpc:p.S/M"];
    expect(n.kind).toBe("rpc");
    expect(n.service).toBe("svc-a");
    expect(n.meta).toEqual({ auth: "mtls", method: "POST" });
    expect(res.conflicts.map((c) => [c.id, c.field, c.values])).toEqual([
      ["grpc:p.S/M", "auth", ["a=mtls", "b=none"]],
      ["grpc:p.S/M", "kind", ["a=rpc", "b=route"]],
      ["grpc:p.S/M", "method", ["a=POST", "b=GET"]],
    ]);
    expect(res.graph.meta.federation!.conflicts).toEqual(res.conflicts);
  });

  it("reports schema owner conflicts for rpc ids defined in two repos", () => {
    const mk = (repo: string) => g(repo, [node("grpc:billing.Billing/Charge", repo, { kind: "rpc", service: repo })], [edge("grpc:billing.Billing/Charge", "rpc_call", `service:${repo}`, repo)]);
    const res = mergeGraphs([
      { path: "x.json", graph: mk("billing") },
      { path: "y.json", graph: mk("notify") },
    ]);
    const owner = res.conflicts.filter((c) => c.field === "owner");
    expect(owner).toHaveLength(1);
    expect(owner[0].values).toEqual(["billing=service:billing", "notify=service:notify"]);
    // no owner conflict for the clean estate
    expect(mergeGraphs(estate()).conflicts).toEqual([]);
  });

  it("warns on duplicate repo labels and falls back to the path for labels", () => {
    const a = g("a", [node("service:a", "same")], []);
    const b = g("b", [node("service:b", "same")], []);
    const res = mergeGraphs([
      { path: "one.json", graph: a },
      { path: "two.json", graph: b },
    ]);
    expect(res.warnings.some((w) => w.startsWith('duplicate repo label "same"'))).toBe(true);
    expect(res.graph.meta.federation!.repos).toEqual(["same"]);
    const empty = g("e", [{ id: "service:e", kind: "service", label: "e", service: "e", confidence: "exact", locations: [] }], []);
    expect(mergeGraphs([{ path: "repos/edge-svc/.lscall/graph.json", graph: empty }]).graph.meta.federation!.repos).toEqual(["edge-svc"]);
    expect(repoLabelFromPath("out/web.json")).toBe("web");
  });
});

describe("federationReport", () => {
  it("computes cross-repo stats and orphans", () => {
    const { graph } = mergeGraphs(estate());
    const r = federationReport(graph);
    expect(r.repos).toEqual(["go-billing", "py-orders", "ts-web"]);
    expect(r.stitchedNodes).toEqual(["http:GET:/orders/{id}", "http:POST:/billing/charges", "http:POST:/orders", "kafka:orders.created"]);
    expect(r.repoPairs).toEqual([
      { from: "py-orders", to: "go-billing", edges: 4 },
      { from: "ts-web", to: "py-orders", edges: 4 },
    ]);
    expect(r.crossRepoEdgeEndpoints).toBe(8);
    // headline: each join counted once
    expect(r.stitchedIds).toEqual(["http:GET:/orders/{id}", "http:POST:/billing/charges", "http:POST:/orders", "kafka:orders.created"]);
    expect(r.stitchedIdPairs).toEqual([
      { a: "go-billing", b: "py-orders", ids: ["http:POST:/billing/charges", "kafka:orders.created"] },
      { a: "py-orders", b: "ts-web", ids: ["http:GET:/orders/{id}", "http:POST:/orders"] },
    ]);
    expect(r.unmatchedCalls).toEqual([{ id: "http:GET:/legacy", callers: ["service:web"] }]);
    expect(r.uncalledEndpoints).toEqual(["http:DELETE:/orders/{id}"]);
    expect(r.dynamicSinks).toEqual([{ id: "http:ANY:<dynamic>", edges: 1 }]);
    const text = formatFederationReport(r, graph);
    expect(text.split("\n")[0]).toBe("stitched ids: 4");
    expect(text).toContain("cross-repo edge endpoints: 8");
    expect(text).toContain("http:GET:/legacy  <- service:web");
  });
});

describe("lscall merge CLI", () => {
  const files = NAMES.map((n) => join(FIX, `${n}.json`));
  afterEach(() => {
    vi.restoreAllMocks();
    process.exitCode = undefined;
  });

  it("runMerge writes deterministic output; strict mode yields exit code 2 on conflicts", () => {
    const cwd = mkdtempSync(join(tmpdir(), "lscall-fed-"));
    const r1 = runMerge(files, cwd, { out: "a/fed.json" });
    const r2 = runMerge([...files].reverse(), cwd, { out: "b/fed.json", strictConflicts: true });
    expect(readFileSync(r1.outPath, "utf8")).toBe(readFileSync(r2.outPath, "utf8"));
    expect(r2.exitCode).toBe(0);

    const conflictA = g("a", [node("http:POST:/x", "a", { service: "a", meta: { auth: "jwt" } })], []);
    const conflictB = g("b", [node("http:POST:/x", "b", { service: "b", meta: { auth: "none" } })], []);
    writeFileSync(join(cwd, "ca.json"), JSON.stringify(conflictA));
    writeFileSync(join(cwd, "cb.json"), JSON.stringify(conflictB));
    const strict = runMerge(["ca.json", "cb.json"], cwd, { out: "c.json", strictConflicts: true });
    expect(strict.exitCode).toBe(2);
    expect(strict.conflicts).toHaveLength(1);
    expect(JSON.parse(readFileSync(strict.outPath, "utf8")).meta.federation.sourceArtifacts.map((a: { path: string }) => a.path)).toEqual(["ca.json", "cb.json"]);
    expect(runMerge(["ca.json", "cb.json"], cwd, { out: "d.json" }).exitCode).toBe(0);

    writeFileSync(join(cwd, "bad.json"), "{ nope");
    expect(() => runMerge(["bad.json"], cwd)).toThrow(/not valid JSON/);
    expect(() => runMerge(["missing.json"], cwd)).toThrow(/cannot read graph file missing.json/);
    writeFileSync(join(cwd, "notgraph.json"), "[]");
    expect(() => runMerge(["notgraph.json"], cwd)).toThrow(/does not look like an lscall graph/);
  });

  it("commander action prints a summary and sets exit code 2 with --strict-conflicts", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "lscall-fedcli-"));
    writeFileSync(join(cwd, "ca.json"), JSON.stringify(g("a", [node("http:POST:/x", "a", { service: "a", meta: { method: "POST" } })], [])));
    writeFileSync(join(cwd, "cb.json"), JSON.stringify(g("b", [node("http:POST:/x", "b", { service: "b", meta: { method: "PUT" } })], [])));
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((m: string) => void logs.push(m));
    vi.spyOn(console, "error").mockImplementation((m: string) => void logs.push(m));
    vi.spyOn(process, "cwd").mockReturnValue(cwd);
    const program = new Command("lscall").exitOverride();
    registerMerge(program);
    await program.parseAsync(["node", "lscall", "merge", "ca.json", "cb.json", "--out", "fed.json", "--strict-conflicts", "--report"]);
    expect(process.exitCode).toBe(2);
    expect(logs[0]).toMatch(/merged 2 graph\(s\): 1 stitched ids, 1 nodes, 0 edges, 2 repos, 0 cross-repo edge endpoints, 1 conflicts/);
    expect(logs.join("\n")).toContain("[method] http:POST:/x: a=POST, b=PUT");
    expect(JSON.parse(readFileSync(join(cwd, "fed.json"), "utf8")).meta.federation.conflicts).toHaveLength(1);
  });
});
