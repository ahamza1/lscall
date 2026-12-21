import { describe, expect, it } from "vitest";
import { deserializeView, initialMindMapState, mindMapReducer as r, serializeView } from "../src/core/reducer.js";
import type { MindMapEvent } from "../src/core/types.js";
import { DEFAULT_HIDDEN_LAYERS } from "../src/core/types.js";

const run = (events: MindMapEvent[], root = "R") => events.reduce(r, initialMindMapState(root));

describe("reducer", () => {
  it("initial state defaults", () => {
    const s = initialMindMapState("R");
    expect(s).toMatchObject({ rootId: "R", branchBudget: 6, layout: "tree", filters: {}, expandedDownstream: ["R"], expandedUpstream: [], focus: null });
  });

  it("no-op events return the same object", () => {
    const s = initialMindMapState("R");
    expect(r(s, { type: "UNDO" })).toBe(s);
    expect(r(s, { type: "REDO" })).toBe(s);
    expect(r(s, { type: "EXIT_FOCUS" })).toBe(s);
    expect(r(s, { type: "SET_FOCUS_RADIUS", radius: 3 })).toBe(s);
    expect(r(s, { type: "SELECT_NODE", nodeId: null })).toBe(s);
    expect(r(s, { type: "HOVER_NODE", nodeId: null })).toBe(s);
    expect(r(s, { type: "SET_LAYOUT", layout: "tree" })).toBe(s);
    expect(r(s, { type: "SET_BRANCH_BUDGET", budget: 6 })).toBe(s);
    expect(r(s, { type: "SET_PATH_FOCUS", pathFocus: null })).toBe(s);
    expect(r(s, { type: "UPDATE_FILTERS", filters: {} })).toBe(s);
  });

  it("hover/select are not history-worthy", () => {
    const s = run([{ type: "HOVER_NODE", nodeId: "x" }, { type: "SELECT_NODE", nodeId: "y" }]);
    expect(s.hoveredNodeId).toBe("x");
    expect(s.selectedNodeId).toBe("y");
    expect(s.history.past).toHaveLength(0);
  });

  it("toggle expand keeps sorted and is reversible", () => {
    let s = run([{ type: "TOGGLE_EXPAND", nodeId: "b", direction: "downstream" }, { type: "TOGGLE_EXPAND", nodeId: "a", direction: "downstream" }]);
    expect(s.expandedDownstream).toEqual(["R", "a", "b"]);
    s = r(s, { type: "TOGGLE_EXPAND", nodeId: "a", direction: "downstream" });
    expect(s.expandedDownstream).toEqual(["R", "b"]);
    s = r(s, { type: "TOGGLE_EXPAND", nodeId: "z", direction: "upstream" });
    expect(s.expandedUpstream).toEqual(["z"]);
  });

  it("unpack bucket, budget clamp, layout, filters", () => {
    let s = run([{ type: "UNPACK_BUCKET", bucketId: "R|downstream" }, { type: "SET_BRANCH_BUDGET", budget: 0 }, { type: "SET_LAYOUT", layout: "compact" }]);
    expect(s.unpackedBuckets).toEqual(["R|downstream"]);
    expect(s.branchBudget).toBe(1);
    expect(s.layout).toBe("compact");
    expect(r(s, { type: "UNPACK_BUCKET", bucketId: "R|downstream" })).toBe(s);
    s = r(s, { type: "UPDATE_FILTERS", filters: { kinds: ["queue", "client"], search: "x" } });
    expect(s.filters).toEqual({ kinds: ["client", "queue"], search: "x" });
    s = r(s, { type: "UPDATE_FILTERS", filters: { search: undefined } });
    expect(s.filters).toEqual({ kinds: ["client", "queue"] });
  });

  it("undo/redo", () => {
    let s = run([{ type: "TOGGLE_EXPAND", nodeId: "a", direction: "downstream" }, { type: "SET_LAYOUT", layout: "compact" }]);
    expect(s.history.past).toHaveLength(2);
    s = r(s, { type: "UNDO" });
    expect(s.layout).toBe("tree");
    expect(s.expandedDownstream).toEqual(["R", "a"]);
    s = r(s, { type: "UNDO" });
    expect(s.expandedDownstream).toEqual(["R"]);
    s = r(s, { type: "REDO" });
    expect(s.expandedDownstream).toEqual(["R", "a"]);
    s = r(s, { type: "TOGGLE_EXPAND", nodeId: "q", direction: "upstream" });
    expect(s.history.future).toEqual([]);
    expect(r(s, { type: "REDO" })).toBe(s);
  });

  it("history is capped at 100", () => {
    let s = initialMindMapState("R");
    for (let i = 0; i < 150; i++) s = r(s, { type: "TOGGLE_EXPAND", nodeId: `n${i}`, direction: "downstream" });
    expect(s.history.past).toHaveLength(100);
  });

  it("breadcrumbs: enter, dedupe, exit", () => {
    let s = run([{ type: "ENTER_FOCUS", nodeId: "a" }]);
    expect(s.focus).toEqual({ nodeId: "a", radius: 2, dim: "semantic" });
    s = r(s, { type: "ENTER_FOCUS", nodeId: "a" });
    expect(s.breadcrumbs).toEqual(["a"]);
    s = r(s, { type: "ENTER_FOCUS", nodeId: "b", radius: 3, dim: "isolate" });
    expect(s.breadcrumbs).toEqual(["a", "b"]);
    expect(s.focus).toEqual({ nodeId: "b", radius: 3, dim: "isolate" });
    s = r(s, { type: "EXIT_FOCUS" });
    expect(s.focus?.nodeId).toBe("a");
    expect(s.breadcrumbs).toEqual(["a"]);
    s = r(s, { type: "EXIT_FOCUS" });
    expect(s.focus).toBeNull();
    expect(s.breadcrumbs).toEqual([]);
  });

  it("breadcrumbs: revisiting a node on the trail cuts back to it; trail reset starts fresh", () => {
    let s = run([
      { type: "ENTER_FOCUS", nodeId: "a" },
      { type: "ENTER_FOCUS", nodeId: "b" },
      { type: "ENTER_FOCUS", nodeId: "c" },
      { type: "ENTER_FOCUS", nodeId: "a" },
    ]);
    expect(s.breadcrumbs).toEqual(["a"]);
    s = r(s, { type: "ENTER_FOCUS", nodeId: "b" });
    s = r(s, { type: "ENTER_FOCUS", nodeId: "x", trail: "reset" });
    expect(s.breadcrumbs).toEqual(["x"]);
    expect(s.focus?.nodeId).toBe("x");
  });

  it("focus radius clamps and undo of focus clears breadcrumbs", () => {
    let s = run([{ type: "ENTER_FOCUS", nodeId: "a" }, { type: "SET_FOCUS_RADIUS", radius: 9 as 3 }]);
    expect(s.focus?.radius).toBe(3);
    s = r(r(s, { type: "UNDO" }), { type: "UNDO" });
    expect(s.focus).toBeNull();
    expect(s.breadcrumbs).toEqual([]);
  });

  it("SET_ROOT resets focus/expansion", () => {
    const s = run([{ type: "ENTER_FOCUS", nodeId: "a" }, { type: "SET_ROOT", nodeId: "Z" }]);
    expect(s).toMatchObject({ rootId: "Z", focus: null, expandedDownstream: ["Z"], breadcrumbs: [] });
  });
});

describe("serialize", () => {
  it("round-trips including unicode", () => {
    let s = run([
      { type: "ENTER_FOCUS", nodeId: "kafka:orders.créé", radius: 3, dim: "isolate" },
      { type: "TOGGLE_EXPAND", nodeId: "a b/é€😀", direction: "upstream" },
      { type: "SET_LAYOUT", layout: "compact" },
      { type: "SET_BRANCH_BUDGET", budget: 9 },
      { type: "SET_PATH_FOCUS", pathFocus: { from: "x", to: "y", mode: "all" } },
      { type: "UPDATE_FILTERS", filters: { kinds: ["queue"], search: "ü" } },
      { type: "SELECT_NODE", nodeId: "sel" },
    ]);
    const str = serializeView(s);
    expect(str).toMatch(/^[A-Za-z0-9_-]+$/);
    const v = deserializeView(str)!;
    expect(v).toEqual({
      rootId: s.rootId, selectedNodeId: s.selectedNodeId, expandedDownstream: s.expandedDownstream, expandedUpstream: s.expandedUpstream,
      unpackedBuckets: s.unpackedBuckets, branchBudget: s.branchBudget, focus: s.focus, pathFocus: s.pathFocus, layout: s.layout, filters: s.filters,
      hiddenLayers: ["telemetry"], dimmedLayers: [], viewMode: "graph",
    });
    s = initialMindMapState("R");
    expect(deserializeView(serializeView(s))).toMatchObject({ rootId: "R", expandedDownstream: ["R"] });
  });

  it("returns null for garbage", () => {
    for (const g of ["", "!!!", "a", "e30", "bm90LWpzb24", "W10", "bnVsbA", "eyJ2IjoyfQ"]) expect(deserializeView(g)).toBeNull();
    expect(deserializeView(undefined as unknown as string)).toBeNull();
    // valid base64url JSON with bad shapes
    const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
    expect(deserializeView(enc({ v: 1, r: 5 }))).toBeNull();
    expect(deserializeView(enc({ v: 1, r: "R", d: "x" }))).toBeNull();
    expect(deserializeView(enc({ v: 1, r: "R", f: ["a", 1, "bogus"] }))).toBeNull();
    expect(deserializeView(enc({ v: 1, r: "R", q: { kinds: ["nope"] } }))).toBeNull();
  });
});

describe("layers", () => {
  const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const dec = (str: string) => JSON.parse(Buffer.from(str, "base64url").toString("utf8"));

  it("defaults: telemetry hidden, nothing dimmed", () => {
    const s = initialMindMapState("R");
    expect(s.hiddenLayers).toEqual([...DEFAULT_HIDDEN_LAYERS]);
    expect(s.dimmedLayers).toEqual([]);
    // overrides are normalized: sorted, deduped, disjoint (hidden wins)
    const o = initialMindMapState("R", { hiddenLayers: ["saas", "data", "saas"], dimmedLayers: ["saas", "cloud"] });
    expect(o.hiddenLayers).toEqual(["data", "saas"]);
    expect(o.dimmedLayers).toEqual(["cloud"]);
  });

  it("SET_LAYER_MODE moves a layer between hidden/dimmed/neither, keeping lists sorted and disjoint", () => {
    let s = initialMindMapState("R");
    s = r(s, { type: "SET_LAYER_MODE", layer: "telemetry", mode: "show" });
    expect([s.hiddenLayers, s.dimmedLayers]).toEqual([[], []]);
    s = r(s, { type: "SET_LAYER_MODE", layer: "telemetry", mode: "dim" });
    s = r(s, { type: "SET_LAYER_MODE", layer: "cloud", mode: "dim" });
    expect([s.hiddenLayers, s.dimmedLayers]).toEqual([[], ["cloud", "telemetry"]]);
    s = r(s, { type: "SET_LAYER_MODE", layer: "telemetry", mode: "hide" });
    s = r(s, { type: "SET_LAYER_MODE", layer: "data", mode: "hide" });
    expect([s.hiddenLayers, s.dimmedLayers]).toEqual([["data", "telemetry"], ["cloud"]]);
    // same mode again / unknown layer: no-op, same object
    expect(r(s, { type: "SET_LAYER_MODE", layer: "data", mode: "hide" })).toBe(s);
    expect(r(s, { type: "SET_LAYER_MODE", layer: "bogus" as never, mode: "hide" })).toBe(s);
    expect(s.history.past).toHaveLength(5);
  });

  it("layer changes go through undo/redo", () => {
    let s = initialMindMapState("R");
    s = r(s, { type: "SET_LAYER_MODE", layer: "telemetry", mode: "show" });
    s = r(s, { type: "SET_LAYER_MODE", layer: "saas", mode: "dim" });
    s = r(s, { type: "UNDO" });
    expect([s.hiddenLayers, s.dimmedLayers]).toEqual([[], []]);
    s = r(s, { type: "UNDO" });
    expect([s.hiddenLayers, s.dimmedLayers]).toEqual([["telemetry"], []]);
    s = r(s, { type: "REDO" });
    s = r(s, { type: "REDO" });
    expect([s.hiddenLayers, s.dimmedLayers]).toEqual([[], ["saas"]]);
  });

  it("hash omits layer keys at defaults and round-trips non-defaults", () => {
    const d = initialMindMapState("R");
    const p = dec(serializeView(d));
    expect(p).not.toHaveProperty("h");
    expect(p).not.toHaveProperty("m");
    expect(deserializeView(serializeView(d))).toMatchObject({ hiddenLayers: ["telemetry"], dimmedLayers: [] });

    let s = r(d, { type: "SET_LAYER_MODE", layer: "telemetry", mode: "dim" });
    s = r(s, { type: "SET_LAYER_MODE", layer: "cloud", mode: "hide" });
    expect(dec(serializeView(s))).toMatchObject({ v: 1, h: ["cloud"], m: ["telemetry"] });
    expect(deserializeView(serializeView(s))).toMatchObject({ hiddenLayers: ["cloud"], dimmedLayers: ["telemetry"] });
    // showing everything is a non-default: encoded as an empty hidden list
    const all = r(d, { type: "SET_LAYER_MODE", layer: "telemetry", mode: "show" });
    expect(dec(serializeView(all)).h).toEqual([]);
    expect(deserializeView(serializeView(all))).toMatchObject({ hiddenLayers: [], dimmedLayers: [] });
  });

  it("old (pre-layer) hashes still parse with default layers; bad layer names are rejected", () => {
    const old = enc({ v: 1, r: "R", d: ["R"], l: "compact" });
    expect(deserializeView(old)).toMatchObject({ rootId: "R", layout: "compact", hiddenLayers: ["telemetry"], dimmedLayers: [] });
    expect(deserializeView(enc({ v: 1, r: "R", h: ["nope"] }))).toBeNull();
    expect(deserializeView(enc({ v: 1, r: "R", m: ["telemetry", 3] }))).toBeNull();
    expect(deserializeView(enc({ v: 1, r: "R", h: "telemetry" }))).toBeNull();
    // overlapping payload: hidden wins
    expect(deserializeView(enc({ v: 1, r: "R", h: ["saas"], m: ["saas", "data"] }))).toMatchObject({ hiddenLayers: ["saas"], dimmedLayers: ["data"] });
  });
});

describe("GOTO_CRUMB", () => {
  it("truncates the trail instead of appending", () => {
    let s = initialMindMapState("a");
    for (const id of ["frontend", "cartservice"]) s = r(s, { type: "ENTER_FOCUS", nodeId: id });
    s = r(s, { type: "GOTO_CRUMB", index: 0 });
    expect(s.breadcrumbs).toEqual(["frontend"]);
    expect(s.focus!.nodeId).toBe("frontend");
  });
});

