import { describe, expect, it } from "vitest";
import { Command } from "commander";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { diffGraphs, formatDiffSummary } from "../src/diff/compare.js";
import { computeDigest, stableStringify } from "../src/stitcher/stitch.js";
import { registerDiff, runDiff } from "../src/cli/diff.js";
import { makeGraph, eid } from "./helpers/graph.js";
import { baseGraph, headGraph } from "./fixtures/diff/graphs.js";
import type { CallGraph } from "../src/core/types.js";

const FIX = resolve(__dirname, "fixtures/diff");

const statusMap = (rec: Record<string, { diffStatus?: string }>) => Object.fromEntries(Object.keys(rec).map((k) => [k, rec[k].diffStatus]));
const blastIds = (rec: Record<string, { blastRadius?: boolean }>) => Object.keys(rec).filter((k) => rec[k].blastRadius);

describe("diffGraphs statuses", () => {
  const base = baseGraph();
  const head = headGraph();
  const d = diffGraphs(base, head);

  it("tags every node of the union graph", () => {
    expect(statusMap(d.nodesById)).toEqual({
      "db:sql:orders": "unchanged",
      "http:ANY:<dynamic>": "added",
      "http:GET:/orders": "unchanged", // meta.rule + location changes are ignored
      "kafka:orders.created": "unchanged",
      "saas:legacy-pay": "removed",
      "saas:stripe": "added",
      "service:billing": "unchanged",
      "service:orders": "modified", // meta.auth
      "service:web": "unchanged", // location-only change
    });
  });

  it("tags every edge of the union graph", () => {
    expect(statusMap(d.edgesById)).toEqual({
      "http:GET:/orders|http_call|service:orders": "unchanged",
      "kafka:orders.created|consumes|service:billing": "unchanged",
      "service:billing|uses|saas:legacy-pay": "removed",
      "service:billing|uses|saas:stripe": "added",
      "service:orders|publishes|kafka:orders.created": "unchanged",
      "service:orders|queries|db:sql:orders": "modified",
      "service:web|http_call|http:ANY:<dynamic>": "added",
      "service:web|http_call|http:GET:/orders": "unchanged", // location/layer/resolvedFrom/rule only
    });
  });

  it("removed elements keep base data, others head data", () => {
    expect(d.nodesById["saas:legacy-pay"].locations).toEqual(base.nodesById["saas:legacy-pay"].locations);
    expect(d.edgesById["service:billing|uses|saas:legacy-pay"].source).toBe("service:billing");
    expect(d.nodesById["service:web"].locations).toEqual(head.nodesById["service:web"].locations);
    expect(d.edgesById["service:orders|queries|db:sql:orders"].confidence).toBe("inferred");
    expect(d.nodesById["service:orders"].meta?.auth).toBe("jwt");
  });

  it("rebuilds adjacency over the union graph", () => {
    expect(d.outgoingById["service:billing"]).toEqual(["service:billing|uses|saas:legacy-pay", "service:billing|uses|saas:stripe"]);
    expect(d.incomingById["saas:legacy-pay"]).toEqual(["service:billing|uses|saas:legacy-pay"]);
    for (const id of Object.keys(d.edgesById)) {
      const e = d.edgesById[id];
      expect(d.outgoingById[e.source]).toContain(id);
      expect(d.incomingById[e.target]).toContain(id);
    }
  });

  it("writes meta.diff with summary counts, new external deps and new dynamic edges", () => {
    expect(d.meta.diff).toEqual({
      baseDigest: base.meta.contentDigest,
      headDigest: head.meta.contentDigest,
      radius: 1,
      summary: {
        nodes: { added: 2, modified: 1, removed: 1, unchanged: 5 },
        edges: { added: 2, modified: 1, removed: 1, unchanged: 4 },
        newExternalDependencies: ["saas:stripe"],
        newDynamicEdges: ["service:web|http_call|http:ANY:<dynamic>"],
      },
    });
    expect(d.meta.generatedAt).toBe("head-time");
    expect(d.meta.contentDigest).toBe(computeDigest(d));
    expect(d.meta.contentDigest).not.toBe(head.meta.contentDigest);
    expect(formatDiffSummary(d.meta.diff!)).toContain("edges +2 -1 ~1");
  });

  it("does not mutate its inputs", () => {
    const b = baseGraph();
    const h = headGraph();
    const before = stableStringify([b, h]);
    diffGraphs(b, h, { radius: 2 });
    expect(stableStringify([b, h])).toBe(before);
  });

  it("identical graphs (modulo locations) are all unchanged with no blast radius", () => {
    const g = baseGraph();
    const shifted = JSON.parse(JSON.stringify(g)) as CallGraph;
    for (const x of [...Object.values(shifted.nodesById), ...Object.values(shifted.edgesById)]) for (const l of x.locations) l.line += 7;
    const dd = diffGraphs(g, shifted);
    expect(new Set(Object.values(statusMap(dd.nodesById)))).toEqual(new Set(["unchanged"]));
    expect(new Set(Object.values(statusMap(dd.edgesById)))).toEqual(new Set(["unchanged"]));
    expect(blastIds(dd.nodesById)).toEqual([]);
    expect(blastIds(dd.edgesById)).toEqual([]);
    expect(dd.meta.diff!.summary.newDynamicEdges).toEqual([]);
  });

  it("works across schema versions (v1 base without layers vs v2 head)", () => {
    const v1 = JSON.parse(JSON.stringify(baseGraph())) as CallGraph;
    v1.meta.schemaVersion = 1;
    for (const x of [...Object.values(v1.nodesById), ...Object.values(v1.edgesById)]) delete x.layer;
    const dd = diffGraphs(v1, headGraph());
    expect(statusMap(dd.nodesById)).toEqual(statusMap(d.nodesById));
    expect(statusMap(dd.edgesById)).toEqual(statusMap(d.edgesById));
  });
});

describe("blast radius", () => {
  // chain a -> b -> c -> d -> e -> f ; head adds c -> x
  const chain: [string, string][] = [["a", "b"], ["b", "c"], ["c", "d"], ["d", "e"], ["e", "f"]];
  const base = makeGraph(chain);
  const head = makeGraph([...chain, ["c", "x"]]);

  it("radius 1 marks unchanged neighbours of the change and connecting edges", () => {
    const d = diffGraphs(base, head, { radius: 1 });
    expect(d.nodesById.x.diffStatus).toBe("added");
    expect(d.edgesById[eid("c", "x")].diffStatus).toBe("added");
    expect(d.edgesById[eid("c", "x")].blastRadius).toBeUndefined(); // changed elements are not blast
    expect(d.nodesById.x.blastRadius).toBeUndefined();
    expect(blastIds(d.nodesById)).toEqual(["b", "c", "d"]); // c: unchanged endpoint of the added edge
    expect(blastIds(d.edgesById)).toEqual([eid("b", "c"), eid("c", "d")]);
  });

  it("radius 2 reaches one hop further", () => {
    const d = diffGraphs(base, head, { radius: 2 });
    expect(blastIds(d.nodesById)).toEqual(["a", "b", "c", "d", "e"]);
    expect(blastIds(d.edgesById)).toEqual([eid("a", "b"), eid("b", "c"), eid("c", "d"), eid("d", "e")]);
    expect(d.meta.diff!.radius).toBe(2);
  });

  it("removed node propagates blast radius through base edges (undirected)", () => {
    const b = makeGraph([["p", "q"], ["q", "r"], ["s", "q"]]);
    const h = makeGraph([["s", "q"], ["q", "r"]]);
    const d = diffGraphs(b, h);
    expect(d.nodesById.p.diffStatus).toBe("removed");
    expect(d.edgesById[eid("p", "q")].diffStatus).toBe("removed");
    expect(blastIds(d.nodesById)).toEqual(["q", "r", "s"]);
    expect(blastIds(d.edgesById)).toEqual([eid("q", "r"), eid("s", "q")]);
    const d0 = diffGraphs(b, h, { radius: 0 });
    expect(blastIds(d0.nodesById)).toEqual(["q"]);
    expect(blastIds(d0.edgesById)).toEqual([]);
  });
});

describe("determinism", () => {
  it("is byte-identical regardless of input insertion order", () => {
    const a = stableStringify(diffGraphs(baseGraph(), headGraph()), 2);
    const b = stableStringify(diffGraphs(baseGraph(), headGraph()), 2);
    expect(a).toBe(b);
    const chain: [string, string][] = [["a", "b"], ["b", "c"], ["c", "d"]];
    const x = diffGraphs(makeGraph(chain), makeGraph([...chain, ["b", "z"]]), { radius: 2 });
    const y = diffGraphs(makeGraph(chain, { reverse: true }), makeGraph([...chain, ["b", "z"]], { reverse: true }), { radius: 2 });
    expect(JSON.stringify(x)).toBe(JSON.stringify(y));
  });

  it("diffing a diff graph's inputs again ignores prior diff tags", () => {
    const d = diffGraphs(baseGraph(), headGraph());
    const again = diffGraphs(d, d);
    expect(new Set(Object.values(statusMap(again.nodesById)))).toEqual(new Set(["unchanged"]));
    expect(blastIds(again.nodesById)).toEqual([]);
  });
});

describe("lscall diff CLI", () => {
  it("writes diff JSON + HTML from fixture files (runDiff)", () => {
    const dir = mkdtempSync(join(tmpdir(), "lscall-diff-"));
    const { graph, outPath, htmlPath } = runDiff({ base: join(FIX, "base.json"), head: join(FIX, "head.json"), out: join(dir, "d.json"), html: join(dir, "d.html") });
    const json = readFileSync(outPath, "utf8");
    expect(json).toBe(stableStringify(graph, 2) + "\n");
    expect(JSON.parse(json).meta.diff.summary.newExternalDependencies).toEqual(["saas:stripe"]);
    const html = readFileSync(htmlPath!, "utf8");
    expect(html).toContain('id="diff-banner"');
    expect(html).toContain('"diffFocus":true');
    // rerun: byte-identical
    const again = runDiff({ base: join(FIX, "base.json"), head: join(FIX, "head.json"), out: join(dir, "d2.json"), html: join(dir, "d2.html") });
    expect(readFileSync(again.outPath, "utf8")).toBe(json);
    expect(readFileSync(again.htmlPath!, "utf8")).toBe(html);
    expect(() => runDiff({ base: join(FIX, "base.json"), head: join(FIX, "head.json"), out: join(dir, "x.json"), radius: "-1" })).toThrow(/--radius/);
  });

  it("fixture files are in sync with the test helpers", () => {
    expect(readFileSync(join(FIX, "base.json"), "utf8")).toBe(stableStringify(baseGraph(), 2) + "\n");
    expect(readFileSync(join(FIX, "head.json"), "utf8")).toBe(stableStringify(headGraph(), 2) + "\n");
  });

  it("runs end-to-end through the commander command", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lscall-diff-cli-"));
    const program = new Command("lscall").exitOverride();
    registerDiff(program);
    const logs: string[] = [];
    const orig = console.log;
    console.log = (...a: unknown[]) => void logs.push(a.join(" "));
    try {
      await program.parseAsync(["diff", "--base", join(FIX, "base.json"), "--head", join(FIX, "head.json"), "--out", join(dir, "d.json"), "--radius", "2"], { from: "user" });
    } finally {
      console.log = orig;
    }
    const out = logs.join("\n");
    expect(out).toContain("edges +2 -1 ~1");
    expect(out).toContain("new external dependencies: saas:stripe");
    expect(JSON.parse(readFileSync(join(dir, "d.json"), "utf8")).meta.diff.radius).toBe(2);
  });
});

// Regenerate fixtures: LSCALL_WRITE_DIFF_FIXTURES=1 npx vitest run tests/diff.test.ts
if (process.env.LSCALL_WRITE_DIFF_FIXTURES) {
  writeFileSync(join(FIX, "base.json"), stableStringify(baseGraph(), 2) + "\n");
  writeFileSync(join(FIX, "head.json"), stableStringify(headGraph(), 2) + "\n");
}
