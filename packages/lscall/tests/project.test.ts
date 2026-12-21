import { describe, expect, it } from "vitest";
import { projectGraph } from "../src/core/project.js";
import { initialMindMapState, mindMapReducer } from "../src/core/reducer.js";
import type { MindMapView } from "../src/core/types.js";
import { eid, makeGraph } from "./helpers/graph.js";

const st = (root: string, o: Partial<MindMapView> = {}) => initialMindMapState(root, o);
const all = (ids: string[]) => ({ expandedDownstream: ids });

describe("projectGraph", () => {
  it("renders back edges of a cycle as secondary", () => {
    const g = makeGraph([["A", "B"], ["B", "C"], ["C", "A"]]);
    const p = projectGraph(g, st("A", all(["A", "B", "C"])));
    expect(p.visibleNodeIds).toEqual(["A", "B", "C"]);
    expect(p.visibleEdgeIds).toEqual([eid("A", "B"), eid("B", "C")]);
    expect(p.secondaryEdgeIds).toEqual([eid("C", "A")]);
  });

  it("puts diamond cross-links in secondary", () => {
    const g = makeGraph([["A", "B"], ["A", "C"], ["B", "D"], ["C", "D"]]);
    const p = projectGraph(g, st("A", all(["A", "B", "C", "D"])));
    expect(p.visibleEdgeIds).toEqual([eid("A", "B"), eid("A", "C"), eid("B", "D")]);
    expect(p.secondaryEdgeIds).toEqual([eid("C", "D")]);
  });

  it("only expands expanded nodes", () => {
    const g = makeGraph([["A", "B"], ["B", "C"]]);
    expect(projectGraph(g, st("A")).visibleNodeIds).toEqual(["A", "B"]);
    expect(projectGraph(g, st("A", { expandedDownstream: [] })).visibleNodeIds).toEqual(["A"]);
  });

  it("walks upstream", () => {
    const g = makeGraph([["X", "A"], ["Y", "X"]]);
    const p = projectGraph(g, st("A", { expandedDownstream: [], expandedUpstream: ["A", "X"] }));
    expect(p.visibleNodeIds).toEqual(["A", "X", "Y"]);
    expect(p.visibleEdgeIds).toEqual([eid("X", "A"), eid("Y", "X")]);
  });

  it("collapses buckets by budget, confidence first, and unpacks", () => {
    const kids = ["c1", "c2", "c3", "c4", "c5"];
    const g = makeGraph(kids.map((k) => ["R", k] as [string, string]), { edgeConfidence: { "R>c5": "exact", "R>c1": "dynamic", "R>c2": "inferred", "R>c3": "dynamic", "R>c4": "inferred" } });
    const p = projectGraph(g, st("R", { branchBudget: 2 }));
    // exact c5 first, then inferred c2
    expect(p.visibleNodeIds).toEqual(["R", "c2", "c5"]);
    expect(p.collapsedBuckets).toEqual([{ id: "R|downstream", parentId: "R", direction: "downstream", hiddenNodeIds: ["c1", "c3", "c4"], count: 3 }]);
    let s = mindMapReducer(st("R", { branchBudget: 2 }), { type: "UNPACK_BUCKET", bucketId: "R|downstream" });
    const q = projectGraph(g, s);
    expect(q.visibleNodeIds).toHaveLength(6);
    expect(q.collapsedBuckets).toEqual([]);
  });

  it("does not list nodes as hidden if reachable via another parent", () => {
    const g = makeGraph([["R", "a"], ["R", "b"], ["R", "z"], ["a", "z"]]);
    const p = projectGraph(g, st("R", { branchBudget: 2, expandedDownstream: ["R", "a", "b"] }));
    expect(p.visibleNodeIds).toEqual(["R", "a", "b", "z"]);
    expect(p.collapsedBuckets).toEqual([]);
  });

  describe("focus", () => {
    const chain = makeGraph([["n0", "n1"], ["n1", "n2"], ["n2", "n3"], ["n3", "n4"], ["n4", "n5"]]);
    it("an expand toggle on the ball's edge grows past the ball; collapsing it shrinks back", () => {
      let s = mindMapReducer(st("n0"), { type: "ENTER_FOCUS", nodeId: "n2", radius: 1 });
      expect(projectGraph(chain, s).visibleNodeIds).not.toContain("n4");
      s = mindMapReducer(s, { type: "TOGGLE_EXPAND", nodeId: "n3", direction: "downstream" });
      let p = projectGraph(chain, s);
      expect(p.visibleNodeIds).toContain("n4");
      expect(p.highlightedNodeIds).toContain("n4"); // grown nodes are part of the focus, not dimmed
      expect(p.visibleNodeIds).not.toContain("n5");
      s = mindMapReducer(s, { type: "TOGGLE_EXPAND", nodeId: "n4", direction: "downstream" });
      expect(projectGraph(chain, s).visibleNodeIds).toContain("n5");
      s = mindMapReducer(s, { type: "TOGGLE_EXPAND", nodeId: "n3", direction: "downstream" });
      p = projectGraph(chain, s);
      expect(p.visibleNodeIds).not.toContain("n4");
      expect(p.visibleNodeIds).not.toContain("n5");
    });
    for (const [radius, expected] of [
      [1, ["n1", "n2", "n3"]],
      [2, ["n0", "n1", "n2", "n3", "n4"]],
      [3, ["n0", "n1", "n2", "n3", "n4", "n5"]],
    ] as const) {
      it(`radius ${radius} on a chain`, () => {
        const s = mindMapReducer(st("n0"), { type: "ENTER_FOCUS", nodeId: "n2", radius });
        const p = projectGraph(chain, s);
        expect(p.focusNodeId).toBe("n2");
        const ball = expected;
        expect(p.highlightedNodeIds).toEqual([...ball]);
        // root always present
        expect(p.visibleNodeIds).toContain("n0");
        for (const n of ball) expect(p.visibleNodeIds).toContain(n);
        if (radius < 3) expect(p.visibleNodeIds).not.toContain("n5");
      });
    }

    it("semantic and isolate give identical projections", () => {
      const a = projectGraph(chain, mindMapReducer(st("n0"), { type: "ENTER_FOCUS", nodeId: "n2", dim: "semantic" }));
      const b = projectGraph(chain, mindMapReducer(st("n0"), { type: "ENTER_FOCUS", nodeId: "n2", dim: "isolate" }));
      expect(a).toEqual(b);
      expect(a.highlightedNodeIds.length).toBeGreaterThan(0);
    });

    it("keeps all 1-hop neighbours at radius 1 up to 3*budget", () => {
      const kids = Array.from({ length: 12 }, (_, i) => `k${String(i).padStart(2, "0")}`);
      const g = makeGraph(kids.map((k) => ["F", k] as [string, string]));
      const s = mindMapReducer(st("F", { branchBudget: 4 }), { type: "ENTER_FOCUS", nodeId: "F", radius: 1 });
      expect(projectGraph(g, s).visibleNodeIds).toHaveLength(13);
      const s2 = mindMapReducer(st("F", { branchBudget: 3 }), { type: "ENTER_FOCUS", nodeId: "F", radius: 1 });
      const p2 = projectGraph(g, s2);
      expect(p2.visibleNodeIds).toHaveLength(10);
      expect(p2.collapsedBuckets[0].count).toBe(3);
    });
  });

  describe("pathFocus", () => {
    const g = makeGraph([["A", "B"], ["B", "D"], ["A", "C"], ["C", "E"], ["E", "D"], ["D", "A"]]);
    it("shortest", () => {
      const s = st("A", { expandedDownstream: [], pathFocus: { from: "A", to: "D", mode: "shortest" } });
      const p = projectGraph(g, s);
      expect(p.highlightedNodeIds).toEqual(["A", "B", "D"]);
      expect(p.highlightedEdgeIds).toEqual([eid("A", "B"), eid("B", "D")]);
      expect(p.visibleNodeIds).toEqual(["A", "B", "D"]);
    });
    it("all", () => {
      const s = st("A", { expandedDownstream: [], pathFocus: { from: "A", to: "D", mode: "all" } });
      const p = projectGraph(g, s);
      expect(p.highlightedNodeIds).toEqual(["A", "B", "C", "D", "E"]);
      expect(p.highlightedEdgeIds).toHaveLength(5);
      expect(p.visibleNodeIds).toEqual(["A", "B", "C", "D", "E"]);
      expect(p.secondaryEdgeIds).toEqual([eid("D", "A"), eid("E", "D")]); // back edge + diamond cross-link
      for (const e of p.highlightedEdgeIds) expect([...p.visibleEdgeIds, ...p.secondaryEdgeIds]).toContain(e);
    });
    it("no path or unknown nodes yields no highlight", () => {
      const p = projectGraph(g, st("A", { pathFocus: { from: "B", to: "ZZ", mode: "all" } }));
      expect(p.highlightedNodeIds).toEqual([]);
    });
    it("path nodes forced visible despite filters", () => {
      const g2 = makeGraph([["A", "B"], ["B", "C"]], { nodes: { B: { kind: "queue" } } });
      const s = st("A", { filters: { kinds: ["service"] }, pathFocus: { from: "A", to: "C", mode: "shortest" } });
      expect(projectGraph(g2, s).visibleNodeIds).toEqual(["A", "B", "C"]);
    });
  });

  describe("filters", () => {
    const g = makeGraph([["R", "a"], ["R", "b"], ["a", "c"]], { nodes: { a: { kind: "queue", service: "s1" }, b: { kind: "route", service: "s2", label: "Billing" }, c: { kind: "queue" } } });
    it("kind filter hides but pins root", () => {
      const p = projectGraph(g, st("R", { filters: { kinds: ["route"] }, expandedDownstream: ["R", "a"] }));
      expect(p.visibleNodeIds).toEqual(["R", "b"]);
    });
    it("search and services", () => {
      expect(projectGraph(g, st("R", { filters: { search: "bill" } })).visibleNodeIds).toEqual(["R", "b"]);
      expect(projectGraph(g, st("R", { filters: { services: ["s1"] } })).visibleNodeIds).toEqual(["R", "a"]);
    });
    it("pins focus node even if filtered out", () => {
      const s = mindMapReducer(st("R", { filters: { kinds: ["route"] } }), { type: "ENTER_FOCUS", nodeId: "a", radius: 1 });
      const p = projectGraph(g, s);
      expect(p.visibleNodeIds).toContain("a");
      expect(p.visibleNodeIds).toContain("R");
    });
    it("confidence filter on edges", () => {
      const g2 = makeGraph([["R", "a"], ["R", "b"]], { edgeConfidence: { "R>a": "dynamic" } });
      expect(projectGraph(g2, st("R", { filters: { confidence: ["exact"] } })).visibleNodeIds).toEqual(["R", "b"]);
    });
  });

  it("handles missing root gracefully", () => {
    const p = projectGraph(makeGraph([["A", "B"]]), st("nope"));
    expect(p.visibleNodeIds).toEqual([]);
    expect(p.rootId).toBe("nope");
  });

  it("is deterministic regardless of insertion order", () => {
    const pairs: [string, string][] = [["A", "B"], ["A", "C"], ["B", "D"], ["C", "D"], ["D", "A"], ["A", "E"], ["E", "F"]];
    const s = st("A", { branchBudget: 2, expandedDownstream: ["A", "B", "C", "D", "E", "F"] });
    const a = projectGraph(makeGraph(pairs), s);
    const b = projectGraph(makeGraph(pairs, { reverse: true }), s);
    expect(a).toEqual(b);
    expect(projectGraph(makeGraph(pairs), s)).toEqual(a);
  });

  it("projects a 1,000-node graph in <50ms (median of 5)", () => {
    const pairs: [string, string][] = [];
    for (let i = 1; i < 1000; i++) {
      pairs.push([`n${Math.floor((i - 1) / 3)}`, `n${i}`]);
      if (i % 7 === 0) pairs.push([`n${i}`, `n${Math.floor(i / 2)}`]);
    }
    const g = makeGraph(pairs);
    const all = Object.keys(g.nodesById);
    const s = st("n0", { branchBudget: 100, expandedDownstream: all, expandedUpstream: all });
    projectGraph(g, s); // warm-up
    const times: number[] = [];
    for (let i = 0; i < 5; i++) {
      const t0 = performance.now();
      const p = projectGraph(g, s);
      times.push(performance.now() - t0);
      expect(p.visibleNodeIds.length).toBe(1000);
    }
    times.sort((x, y) => x - y);
    expect(times[2]).toBeLessThan(50);
  });
  describe("layers", () => {
    // service:api -> db:sql:orders, service:api -> telemetry:sentry, service:api -> saas:stripe -> telemetry:sentry
    const g = makeGraph([
      ["service:api", "db:sql:orders"],
      ["service:api", "telemetry:sentry"],
      ["service:api", "saas:stripe"],
      ["saas:stripe", "telemetry:sentry"],
    ]);
    const exp = { expandedDownstream: ["service:api", "saas:stripe"] };

    it("hides telemetry by default (v1 graph without layer fields)", () => {
      const p = projectGraph(g, st("service:api", exp));
      expect(p.visibleNodeIds).toEqual(["db:sql:orders", "saas:stripe", "service:api"]);
      expect([...p.visibleEdgeIds, ...p.secondaryEdgeIds].some((e) => e.includes("telemetry"))).toBe(false);
      expect(p.dimmedNodeIds).toEqual([]);
      expect(p.dimmedEdgeIds).toEqual([]);
    });

    it("showing telemetry brings it back", () => {
      const p = projectGraph(g, st("service:api", { ...exp, hiddenLayers: [] }));
      expect(p.visibleNodeIds).toContain("telemetry:sentry");
      expect(p.secondaryEdgeIds).toEqual([eid("saas:stripe", "telemetry:sentry")]);
    });

    it("keeps a pinned telemetry root (and focus node) visible", () => {
      const p = projectGraph(g, st("telemetry:sentry", { expandedDownstream: [], expandedUpstream: ["telemetry:sentry"] }));
      expect(p.visibleNodeIds).toEqual(["saas:stripe", "service:api", "telemetry:sentry"]);
      const f = mindMapReducer(st("service:api"), { type: "ENTER_FOCUS", nodeId: "telemetry:sentry", radius: 1 });
      expect(projectGraph(g, f).visibleNodeIds).toContain("telemetry:sentry");
    });

    it("explicit node.layer wins over the id prefix", () => {
      const g2 = makeGraph([["service:api", "service:metrics"]]);
      g2.nodesById["service:metrics"].layer = "telemetry";
      expect(projectGraph(g2, st("service:api")).visibleNodeIds).toEqual(["service:api"]);
    });

    it("path focus forcing wins over hidden layers", () => {
      const s = st("service:api", { expandedDownstream: [], pathFocus: { from: "service:api", to: "telemetry:sentry", mode: "shortest" } });
      expect(projectGraph(g, s).visibleNodeIds).toContain("telemetry:sentry");
    });

    it("dimmed layers stay visible and are listed in dimmed ids (sorted)", () => {
      const s = st("service:api", { ...exp, hiddenLayers: [], dimmedLayers: ["telemetry"] });
      const p = projectGraph(g, s);
      expect(p.visibleNodeIds).toContain("telemetry:sentry");
      expect(p.dimmedNodeIds).toEqual(["telemetry:sentry"]);
      // edge layer = most peripheral endpoint layer -> both edges into sentry are telemetry
      expect(p.dimmedEdgeIds).toEqual([eid("saas:stripe", "telemetry:sentry"), eid("service:api", "telemetry:sentry")].sort());
      const q = projectGraph(g, st("service:api", { ...exp, dimmedLayers: ["data", "saas"] }));
      expect(q.dimmedNodeIds).toEqual(["db:sql:orders", "saas:stripe"]);
      expect(q.dimmedEdgeIds).toEqual([eid("service:api", "db:sql:orders"), eid("service:api", "saas:stripe")]);
    });

    it("explicit edge.layer is used for dimming", () => {
      const g2 = makeGraph([["service:a", "service:b"]]);
      g2.edgesById[eid("service:a", "service:b")].layer = "cloud";
      const p = projectGraph(g2, st("service:a", { dimmedLayers: ["cloud"] }));
      expect(p.dimmedNodeIds).toEqual([]);
      expect(p.dimmedEdgeIds).toEqual([eid("service:a", "service:b")]);
    });
  });
});
