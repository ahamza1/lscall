import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { callStrip, displayName, impactOf, opLabel, projectOverview } from "../src/core/overview.js";
import { deserializeView, initialMindMapState, mindMapReducer as r, serializeView } from "../src/core/reducer.js";
import { makeGraph, eid } from "./helpers/graph.js";
import type { CallGraph } from "../src/core/types.js";

const view = (o: Partial<ReturnType<typeof initialMindMapState>> = {}) => ({ hiddenLayers: [], dimmedLayers: [], filters: {}, ...o });

describe("projectOverview", () => {
  const g = JSON.parse(readFileSync("tests/__snapshots__/grpc-shop.graph.json", "utf8")) as CallGraph;
  const ov = projectOverview(g, view());

  it("collapses owned operations into one card per service with port counts", () => {
    const ids = ov.nodes.map((n) => n.id);
    expect(new Set(ids).size).toBe(ids.length);
    // only the shared telemetry-layer health rpc may stand alone; every domain operation collapses into its service
    expect(ov.nodes.filter((n) => /^(grpc|http):/.test(n.id) && n.layer !== "telemetry")).toEqual([]);
    expect(ids.some((i) => i.startsWith("http:"))).toBe(false);
    const fe = ov.nodes.find((n) => n.id === "service:frontend")!;
    expect(fe.ports.http).toBeGreaterThan(0);
    const cart = ov.nodes.find((n) => n.id === "service:cartsvc")!;
    expect(cart.ports.grpc).toBeGreaterThan(0);
    expect(cart.focusId).toBe("service:cartsvc");
  });

  it("aggregates parallel edges and keeps every member edge", () => {
    const total = ov.edges.reduce((n, e) => n + e.count, 0) + ov.nodes.reduce((n, x) => n + x.selfCalls, 0);
    expect(total).toBeLessThanOrEqual(Object.keys(g.edgesById).length);
    for (const e of ov.edges) {
      expect(e.edgeIds.length).toBe(e.count);
      expect(e.source).not.toBe(e.target);
    }
  });

  it("is deterministic regardless of insertion order", () => {
    expect(JSON.stringify(projectOverview(g, view()))).toBe(JSON.stringify(ov));
  });
});

describe("overview edge cases", () => {
  it("rolls up confidence (best), diff (worst) and self-calls; cycles do not hang", () => {
    const gr = makeGraph([["a", "b"], ["b", "a"], ["a", "a"], ["a", "c"]], { nodes: { c: { kind: "datastore", service: "c" } }, edgeConfidence: { "a>b": "dynamic" } });
    gr.edgesById[eid("a", "b")].diffStatus = "modified";
    const ov = projectOverview(gr, view());
    const a = ov.nodes.find((n) => n.id === "service:svc");
    expect(a).toBeTruthy(); // a and b share service "svc"
    expect(a!.selfCalls).toBe(3);
    expect(ov.nodes.find((n) => n.id === "c")!.column).toBeGreaterThan(a!.column);
  });

  it("hides layers", () => {
    const gr = makeGraph([["a", "t"]], { nodes: { a: { service: "a" }, t: { kind: "telemetry", service: "t" } } });
    gr.nodesById.t.layer = "telemetry";
    expect(projectOverview(gr, view({ hiddenLayers: ["telemetry"] })).nodes.map((n) => n.id)).toEqual(["service:a"]);
    expect(projectOverview(gr, view()).nodes).toHaveLength(2);
  });

  it("numbers hops along a path", () => {
    const gr = makeGraph([["a", "b"], ["b", "c"]]);
    expect(callStrip(gr, "a", [eid("a", "b"), eid("b", "c")]).map((h) => h.hop)).toEqual([1, 2]);
  });
});

describe("overview ownership rules", () => {
  it("keeps a shared telemetry-layer rpc as its own card and groups load generators as Clients", () => {
    const gr = makeGraph([["service:loadgenerator", "service:a"], ["service:a", "grpc:grpc.health.v1.Health/Check"]], {
      nodes: {
        "service:loadgenerator": { service: "loadgenerator" },
        "service:a": { service: "a" },
        "grpc:grpc.health.v1.Health/Check": { kind: "rpc", service: "a", label: "grpc.health.v1.Health/Check" },
      },
    });
    gr.nodesById["grpc:grpc.health.v1.Health/Check"].layer = "telemetry";
    const shown = projectOverview(gr, view({ hiddenLayers: [] }));
    const health = shown.nodes.find((n) => n.id === "grpc:grpc.health.v1.Health/Check")!;
    expect(health).toBeDefined();
    expect(health.group).toBe("Telemetry");
    expect(shown.nodes.find((n) => n.id === "service:loadgenerator")!.group).toBe("Clients");
    expect(shown.nodes.find((n) => n.id === "service:a")!.group).toBe("Apps");
  });
});

describe("viewMode reducer + hash", () => {
  it("ENTER_FOCUS from the whole-estate flow focuses it; Back unwinds to the estate; Endpoints keeps focus", () => {
    let s = initialMindMapState("R", { viewMode: "flow" });
    s = r(s, { type: "ENTER_FOCUS", nodeId: "A" });
    expect(s.viewMode).toBe("flow");
    expect(s.focus!.nodeId).toBe("A");
    s = r(s, { type: "ENTER_FOCUS", nodeId: "B" });
    expect(s.breadcrumbs).toEqual(["A", "B"]);
    const g = r(s, { type: "SET_VIEW_MODE", mode: "graph" });
    expect(g.viewMode).toBe("graph");
    expect(g.focus!.nodeId).toBe("B");
    expect(r(g, { type: "EXIT_FOCUS" }).viewMode).toBe("graph");
    s = r(s, { type: "EXIT_FOCUS" });
    expect(s.focus!.nodeId).toBe("A");
    s = r(s, { type: "EXIT_FOCUS" });
    expect(s.viewMode).toBe("flow");
    expect(s.focus).toBeNull();
    expect(r(s, { type: "SET_VIEW_MODE", mode: "flow" })).toBe(s); // already the whole estate
    expect(r(s, { type: "UNDO" }).focus!.nodeId).toBe("A");
  });

  it("SET_VIEW_MODE flow widens a focus to the whole estate, but keeps it when coming from Endpoints", () => {
    let s = r(initialMindMapState("R", { viewMode: "mindmap" }), { type: "ENTER_FOCUS", nodeId: "A" });
    s = r(s, { type: "ENTER_FOCUS", nodeId: "B" });
    const wide = r(s, { type: "SET_VIEW_MODE", mode: "flow" });
    expect(wide.focus).toBeNull();
    expect(wide.breadcrumbs).toEqual([]);
    expect(r(wide, { type: "ENTER_FOCUS", nodeId: "C" }).homeMode).toBe("flow");
    const g = r(s, { type: "SET_VIEW_MODE", mode: "graph" });
    const back = r(g, { type: "SET_VIEW_MODE", mode: "flow" });
    expect(back.focus!.nodeId).toBe("B");
    expect(back.breadcrumbs).toEqual(["A", "B"]);
  });

  it("Back from the last Focus level returns to the home view Focus was entered from", () => {
    for (const home of ["mindmap", "flow"] as const) {
      let s = r(initialMindMapState("R", { viewMode: home }), { type: "ENTER_FOCUS", nodeId: "A" });
      s = r(s, { type: "ENTER_FOCUS", nodeId: "B" });
      s = r(r(s, { type: "EXIT_FOCUS" }), { type: "EXIT_FOCUS" });
      expect(s.viewMode).toBe(home);
    }
  });

  it("round-trips viewMode, focus and breadcrumbs through the hash", () => {
    let s = initialMindMapState("R", { viewMode: "flow" });
    s = r(r(s, { type: "ENTER_FOCUS", nodeId: "A", radius: 3, dim: "isolate" }), { type: "ENTER_FOCUS", nodeId: "B" });
    const v = deserializeView(serializeView(s))!;
    expect(v.viewMode).toBe("flow");
    expect(v.breadcrumbs).toEqual(["A", "B"]);
    const back = initialMindMapState(v.rootId, v);
    expect(back.breadcrumbs).toEqual(["A", "B"]);
    expect(serializeView(back)).toBe(serializeView(s));
    const ov = initialMindMapState("R", { viewMode: "flow" });
    const ovv = deserializeView(serializeView(ov))!;
    expect(ovv.viewMode).toBe("flow");
    expect(ovv.focus).toBeNull();
    const mm = initialMindMapState("R", { viewMode: "mindmap" });
    expect(deserializeView(serializeView(mm))!.viewMode).toBe("mindmap");
  });
});

describe("DB port count", () => {
  it("counts databases, not secrets or queues", () => {
    const gr = makeGraph([["service:a", "db:spanner"], ["service:a", "cloud:secretmanager"], ["service:a", "queue:x"]], {
      nodes: { "service:a": { service: "a" }, "db:spanner": { kind: "datastore", service: "spanner" }, "cloud:secretmanager": { kind: "cloud_resource", service: "sm" }, "queue:x": { kind: "queue", service: "x" } },
    });
    expect(projectOverview(gr, view()).nodes.find((n) => n.id === "service:a")!.ports.db).toBe(1);
  });
});

describe("opLabel", () => {
  const n = (kind: string, label: string) => ({ id: label, kind, label, service: "s", confidence: "exact", locations: [] }) as never;
  it("names the operation per protocol, without proto packages", () => {
    expect(opLabel({ kind: "rpc_call", target: "x" }, undefined, n("rpc", "hipstershop.CartService/EmptyCart"))).toBe("EmptyCart");
    expect(opLabel({ kind: "rpc_call", target: "x" }, undefined, n("rpc", "acme.inventory.v1.InventoryService/GetStock"))).toBe("GetStock");
    expect(opLabel({ kind: "http_call", target: "x" }, undefined, n("route", "GET /orders/{id}"))).toBe("GET /orders/{id}");
    expect(opLabel({ kind: "http_call", target: "x" }, undefined, n("route", "<dynamic>"))).toBe("HTTP (dynamic URL)");
    expect(opLabel({ kind: "graphql_call" as never, target: "x" }, undefined, n("graphql_op", "Mutation.updateStock"))).toBe("mutation updateStock");
    expect(opLabel({ kind: "publishes", target: "x" }, undefined, n("queue", "orders.created"))).toBe("pub orders.created");
    expect(opLabel({ kind: "consumes", target: "x" }, n("queue", "payments.settled"), n("service", "ledger"))).toBe("sub payments.settled");
    expect(opLabel({ kind: "reads_from", target: "x" }, undefined, n("table", "SQL orders"))).toBe("reads");
  });

  it("displayName shows the endpoint itself: gRPC method only, everything else unchanged", () => {
    expect(displayName(n("rpc", "hipstershop.CartService/EmptyCart"))).toBe("EmptyCart");
    expect(displayName(n("route", "GET /cart"))).toBe("GET /cart");
    expect(displayName(n("queue", "orders.created"))).toBe("orders.created");
  });

  it("aggregated overview edges carry the operations, not the raw node labels", () => {
    const g = JSON.parse(readFileSync("tests/__snapshots__/grpc-shop.graph.json", "utf8")) as CallGraph;
    const ops = projectOverview(g, view()).edges.flatMap((e) => e.ops);
    expect(ops).toContain("EmptyCart");
    expect(ops.some((o) => o.indexOf("shop.") >= 0 || o.indexOf("/EmptyCart") >= 0)).toBe(false);
  });
});

describe("impactOf", () => {
  it("lists direct callers, then indirect ones with the chain they go through; consumes edges are not dependencies", () => {
    const g = makeGraph(
      [["service:web", "service:api"], ["service:api", "service:db"], ["service:job", "service:web"], ["kafka:t", "service:db"]],
      { nodes: { "kafka:t": { kind: "queue", service: "kafka" } } },
    );
    g.edgesById[eid("kafka:t", "service:db")].kind = "consumes";
    for (const id of Object.keys(g.nodesById)) if (g.nodesById[id].kind === "service") g.nodesById[id].service = id.slice(8);
    const imp = impactOf(g, ["service:db"]);
    expect(imp.direct).toEqual(["service:api"]);
    expect(imp.indirect).toEqual([
      { id: "service:web", via: ["service:api"] },
      { id: "service:job", via: ["service:web", "service:api"] },
    ]);
    expect(impactOf(g, ["service:job"])).toEqual({ direct: [], indirect: [] });
  });
});

describe("overview layout", async () => {
  const { layoutOverview, layoutFocus } = await import("../src/exporter/client/overview-layout.js");
  const { projectServiceFocus } = await import("../src/core/overview.js");
  const g = JSON.parse(readFileSync("tests/__snapshots__/grpc-shop.graph.json", "utf8")) as CallGraph;
  const ov = projectOverview(g, view());
  const noOverlap = (boxes: { x: number; y: number; h: number }[]) => {
    const byX = new Map<number, { y: number; h: number }[]>();
    for (const b of boxes) (byX.get(b.x) || (byX.set(b.x, []), byX.get(b.x)!)).push(b);
    for (const col of byX.values()) {
      col.sort((p, q) => p.y - q.y);
      for (let i = 1; i < col.length; i++) expect(col[i].y).toBeGreaterThanOrEqual(col[i - 1].y + col[i - 1].h);
    }
  };

  it("never runs a service call sideways inside one column", () => {
    const col = new Map(ov.nodes.map((n) => [n.id, n] as const));
    for (const e of ov.edges) {
      const a = col.get(e.source)!;
      const b = col.get(e.target)!;
      if (a.kind === "service" && b.kind === "service" && !a.unresolved && !b.unresolved) expect(a.column === b.column && e.source !== e.target).toBe(false);
    }
  });

  it("stacks cards without overlap and is deterministic", () => {
    const L = layoutOverview(ov);
    noOverlap(Object.values(L.nodes));
    expect(JSON.stringify(layoutOverview(projectOverview(g, view())))).toBe(JSON.stringify(L));
    for (const n of ov.nodes) {
      const sf = projectServiceFocus(ov, n.id, 2);
      if (sf) noOverlap(Object.values(layoutFocus(sf).nodes));
    }
  });
});
