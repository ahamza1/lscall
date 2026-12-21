import { stitch } from "../../../src/stitcher/stitch.js";
import type { CallEdge, CallGraph, CallNode, Confidence, EdgeKind, NodeKind } from "../../../src/core/types.js";

const loc = (file: string, line: number) => [{ repo: "r", file, line, column: 1 }];

export function n(id: string, kind: NodeKind, service: string, extra: Partial<CallNode> = {}): CallNode {
  return { id, kind, label: id, service, confidence: "exact", locations: loc("src/a.ts", 1), ...extra };
}

export function e(source: string, kind: EdgeKind, target: string, confidence: Confidence = "exact", extra: Partial<CallEdge> = {}): CallEdge {
  return { id: `${source}|${kind}|${target}`, source, target, kind, confidence, locations: loc("src/a.ts", 10), ...extra };
}

export function build(nodes: CallNode[], edges: CallEdge[], generatedAt = "t"): CallGraph {
  return stitch([{ nodes, edges, filesScanned: 1, unresolved: [] }], { generatedAt, toolVersion: "test" });
}

/** base: web -> GET /orders -> orders -> (db, kafka) ; kafka -> billing -> saas:legacy-pay */
export function baseGraph(): CallGraph {
  return build(
    [
      n("service:web", "service", "web"),
      n("http:GET:/orders", "route", "orders", { meta: { method: "GET" } }),
      n("service:orders", "service", "orders"),
      n("db:sql:orders", "table", "orders"),
      n("kafka:orders.created", "queue", "orders"),
      n("service:billing", "service", "billing"),
      n("saas:legacy-pay", "external_api", "billing"),
    ],
    [
      e("service:web", "http_call", "http:GET:/orders"),
      e("http:GET:/orders", "http_call", "service:orders"),
      e("service:orders", "queries", "db:sql:orders"),
      e("service:orders", "publishes", "kafka:orders.created"),
      e("kafka:orders.created", "consumes", "service:billing"),
      e("service:billing", "uses", "saas:legacy-pay"),
    ],
    "base-time",
  );
}

/**
 * head vs base:
 *  - web -> GET /orders: location shifted + different layer/resolvedFrom/rule (unchanged)
 *  - service:orders: meta.auth added (modified node)
 *  - orders -> db: confidence exact -> inferred (modified edge)
 *  - saas:legacy-pay + its edge removed; saas:stripe + billing -> stripe added
 *  - web -> http:ANY:<dynamic> added, dynamic
 */
export function headGraph(): CallGraph {
  return build(
    [
      n("service:web", "service", "web", { locations: loc("src/web.ts", 99) }),
      n("http:GET:/orders", "route", "orders", { meta: { method: "GET", rule: "x/y" }, locations: loc("src/routes.ts", 42) }),
      n("service:orders", "service", "orders", { meta: { auth: "jwt" } }),
      n("db:sql:orders", "table", "orders"),
      n("kafka:orders.created", "queue", "orders"),
      n("service:billing", "service", "billing"),
      n("saas:stripe", "external_api", "billing"),
      n("http:ANY:<dynamic>", "route", "unknown", { confidence: "dynamic" }),
    ],
    [
      e("service:web", "http_call", "http:GET:/orders", "exact", { locations: loc("src/web.ts", 120), layer: "saas", resolvedFrom: ["x.env:1"], rule: "p/r" }),
      e("http:GET:/orders", "http_call", "service:orders"),
      e("service:orders", "queries", "db:sql:orders", "inferred", { ambiguityReason: "table name from variable" }),
      e("service:orders", "publishes", "kafka:orders.created"),
      e("kafka:orders.created", "consumes", "service:billing"),
      e("service:billing", "uses", "saas:stripe"),
      e("service:web", "http_call", "http:ANY:<dynamic>", "dynamic", { ambiguityReason: "url from env" }),
    ],
    "head-time",
  );
}
