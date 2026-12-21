import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { JSDOM } from "jsdom";
import { describe, expect, it } from "vitest";
import { runScan } from "../src/cli/scan.js";
import { runMerge } from "../src/cli/merge.js";
import { runDiff } from "../src/cli/diff.js";
import { computeDigest } from "../src/stitcher/stitch.js";
import type { CallGraph } from "../src/core/types.js";

/**
 * Phase 3 (M6) golden tests over fixtures/polyglot-estate: five repos in four languages, scanned
 * separately (as separate CI pipelines would), merged into one atlas, and diffed against a PR variant of
 * py-orders (fixtures/polyglot-estate-pr/py-orders). Snapshots live in tests/__snapshots__/polyglot-estate/
 * (update with `npx vitest run -u` after an intentional change).
 */

const ESTATE = resolve(import.meta.dirname, "../fixtures/polyglot-estate");
const PR = resolve(import.meta.dirname, "../fixtures/polyglot-estate-pr");
const SNAP = resolve(import.meta.dirname, "__snapshots__/polyglot-estate");
const REPOS = ["ts-web", "py-orders", "go-billing", "java-notify", "dotnet-ledger"] as const;
const NO_ABS_PATHS = /\/Users\/|\/private\/|\/tmp\/|[A-Z]:\\/;

const read = (p: string) => readFileSync(p, "utf8");

async function scanAll(cwd: string): Promise<Record<string, string>> {
  process.env.SOURCE_DATE_EPOCH = "0";
  const out: Record<string, string> = {};
  for (const r of REPOS) {
    const res = await runScan([join(ESTATE, r)], join(cwd, `${r}.json`), cwd);
    out[r] = read(res.outPath);
  }
  const head = await runScan([join(PR, "py-orders")], join(cwd, "head/py-orders.json"), cwd);
  out["py-orders-head"] = read(head.outPath);
  return out;
}

const tmp = () => mkdtempSync(join(tmpdir(), "lscall-poly-")); // not a git repo => no commitSha

describe("polyglot-estate golden (Phase 3 M6)", async () => {
  const cwdA = tmp();
  const cwdB = tmp();
  const [a, b] = [await scanAll(cwdA), await scanAll(cwdB)];
  const g = (r: string) => JSON.parse(a[r]) as CallGraph;

  it("scan: byte-identical across runs, matches snapshots, digest valid, no absolute paths", async () => {
    for (const r of [...REPOS, "py-orders-head"]) {
      expect(a[r], r).toBe(b[r]);
      expect(a[r], r).not.toMatch(NO_ABS_PATHS);
      await expect(a[r]).toMatchFileSnapshot(join(SNAP, `${r}.graph.json`));
      const graph = g(r);
      expect(graph.meta.contentDigest).toBe(computeDigest(graph));
    }
    expect(g("py-orders").meta.languages).toEqual(["py"]);
    expect(g("java-notify").meta.languages).toEqual(["java", "kotlin"]);
    expect(g("ts-web").meta.languages).toBeUndefined(); // TS-only scans keep the Phase 2 shape
  });

  it("scan: every language emits the same canonical ids", () => {
    const edges = (r: string) => Object.keys(g(r).edgesById);
    expect(edges("ts-web")).toEqual(expect.arrayContaining(["service:ts-web|http_call|http:POST:/orders", "service:ts-web|http_call|http:GET:/orders/{id}"]));
    expect(edges("py-orders")).toEqual(
      expect.arrayContaining([
        "http:POST:/orders|http_call|service:py-orders",
        "http:GET:/orders/{id}|http_call|service:py-orders",
        "service:py-orders|publishes|kafka:orders.created",
        "service:py-orders|http_call|http:POST:/billing/charges",
      ]),
    );
    expect(edges("go-billing")).toEqual(
      expect.arrayContaining([
        "http:POST:/billing/charges|http_call|service:go-billing",
        "kafka:orders.created|consumes|service:go-billing",
        "service:go-billing|publishes|kafka:payments.settled",
        "grpc:billing.Billing/Charge|rpc_call|service:go-billing",
      ]),
    );
    expect(edges("java-notify")).toEqual(
      expect.arrayContaining([
        "http:POST:/notifications|http_call|service:java-notify",
        "kafka:orders.created|consumes|service:java-notify",
        "kafka:payments.settled|consumes|service:java-notify",
        "service:java-notify|http_call|http:GET:/orders/{id}",
        "service:java-notify|rpc_call|grpc:billing.Billing/Charge",
      ]),
    );
    // client-side billing.proto copy does not make java-notify a gRPC server
    expect(edges("java-notify")).not.toContain("grpc:billing.Billing/Charge|rpc_call|service:java-notify");
    expect(edges("dotnet-ledger")).toEqual(
      expect.arrayContaining([
        "http:POST:/ledger/entries|http_call|service:dotnet-ledger",
        "kafka:payments.settled|consumes|service:dotnet-ledger",
        "service:dotnet-ledger|http_call|http:POST:/notifications",
      ]),
    );
    for (const [r, table] of [["py-orders", "orders"], ["go-billing", "payments"], ["java-notify", "notifications"], ["dotnet-ledger", "ledger_entries"]]) {
      expect(Object.keys(g(r).nodesById), r).toContain(`db:sql:${table}`);
    }
  });

  it("merge: byte-identical regardless of input order, matches snapshot, stitches ts-web -> py-orders -> kafka -> go-billing", async () => {
    const files = REPOS.map((r) => `${r}.json`);
    const m1 = runMerge(files, cwdA, { out: "federated.json" });
    const m2 = runMerge([...files].reverse(), cwdA, { out: "federated-rev.json" });
    const text = read(m1.outPath);
    expect(read(m2.outPath)).toBe(text);
    expect(text).not.toMatch(NO_ABS_PATHS);
    await expect(text).toMatchFileSnapshot(join(SNAP, "federated.json"));

    const fed = m1.graph;
    expect(fed.meta.federation!.repos).toEqual([...REPOS].sort());
    expect(fed.meta.federation!.sourceArtifacts.map((s) => s.path)).toEqual([...files].sort());
    expect(fed.meta.federation!.conflicts).toEqual([]);
    for (const e of [
      "service:ts-web|http_call|http:POST:/orders",
      "http:POST:/orders|http_call|service:py-orders",
      "service:py-orders|publishes|kafka:orders.created",
      "kafka:orders.created|consumes|service:go-billing",
      "service:go-billing|publishes|kafka:payments.settled",
      "kafka:payments.settled|consumes|service:dotnet-ledger",
      "service:dotnet-ledger|http_call|http:POST:/notifications",
      "http:POST:/notifications|http_call|service:java-notify",
      "service:java-notify|rpc_call|grpc:billing.Billing/Charge",
      "grpc:billing.Billing/Charge|rpc_call|service:go-billing",
    ]) {
      expect(fed.edgesById[e], e).toBeDefined();
    }
    expect(fed.nodesById["http:POST:/orders"].service).toBe("py-orders");
    expect(fed.nodesById["http:POST:/orders"].repos).toEqual(["py-orders", "ts-web"]);
    expect(fed.nodesById["grpc:billing.Billing/Charge"].service).toBe("go-billing");
    expect(m1.report.stitchedIds).toEqual(
      expect.arrayContaining(["grpc:billing.Billing/Charge", "http:GET:/orders/{id}", "http:POST:/billing/charges", "http:POST:/notifications", "http:POST:/orders", "kafka:orders.created", "kafka:payments.settled"]),
    );
  });

  it("diff: PR variant of py-orders tags added/removed edges, new SaaS dep and new dynamic edge; JSON + offline HTML", async () => {
    const d1 = runDiff({ base: "py-orders.json", head: "head/py-orders.json", out: "diff.json", html: "diff.html" }, cwdA);
    const d2 = runDiff({ base: "py-orders.json", head: "head/py-orders.json", out: "diff.json", html: "diff.html" }, cwdB);
    const json = read(d1.outPath);
    expect(read(d2.outPath)).toBe(json);
    expect(read(d2.htmlPath!)).toBe(read(d1.htmlPath!));
    expect(json).not.toMatch(NO_ABS_PATHS);
    await expect(json).toMatchFileSnapshot(join(SNAP, "diff.json"));

    const { edgesById, meta } = d1.graph;
    expect(edgesById["service:py-orders|http_call|saas:stripe"].diffStatus).toBe("removed");
    expect(edgesById["service:py-orders|http_call|saas:openai"].diffStatus).toBe("added");
    expect(edgesById["http:DELETE:/orders/{id}|http_call|service:py-orders"].diffStatus).toBe("added");
    expect(edgesById["service:py-orders|publishes|kafka:orders.created"].diffStatus).toBe("unchanged");
    expect(meta.diff!.summary.newExternalDependencies).toEqual(["saas:openai"]);
    expect(meta.diff!.summary.newDynamicEdges).toEqual(["service:py-orders|http_call|http:ANY:<dynamic>"]);

    const html = read(d1.htmlPath!);
    // (no Windows-drive clause here: embedded JSON legitimately contains `ANY:\u003c...`)
    expect(html).not.toMatch(/\/Users\/|\/private\/|\/tmp\//);
    expect(html).not.toMatch(/<(script|link|img)[^>]+(src|href)=["']https?:/i); // single file, offline
    const dom = new JSDOM(html);
    expect(dom.window.document.querySelector("#diff-banner")).not.toBeNull();
    expect(dom.window.document.querySelector("#diff-banner")!.textContent).toContain("saas:openai");
  });
});
