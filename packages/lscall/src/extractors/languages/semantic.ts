import { edgeId, grpcId, mcpId, httpId, kafkaId, normalizeMethod, normalizePath, normalizeRouteTemplate, queueId } from "../../core/canonical.js";
import type { CallEdge, CallNode, Confidence } from "../../core/types.js";
import { serviceNode, type Resolved } from "../ts-shared.js";
import type { ExtractContext, ExtractResult, Unresolved } from "../types.js";
import type { LangFileFacts } from "./types.js";

/** Same sink ids as src/extractors/ts-http.ts / ts-kafka.ts. */
export const DYNAMIC_HTTP_ID = "http:ANY:<dynamic>";
export const DYNAMIC_KAFKA_ID = "kafka:<dynamic>";
export const DYNAMIC_GRPC_ID = "grpc:<dynamic>";

export interface HttpTarget {
  /** Normalized path, or null when not statically resolvable. */
  path: string | null;
  confidence: Confidence;
  reasons: string[];
}

/**
 * Phase 2 ts-http `toTarget` semantics for any language: turn a resolved URL/path into a normalized
 * path + confidence + reasons. Leading unresolvable placeholders (unknown base URL) are dropped
 * (=> inferred); client paths with `{param}` segments are inferred; server routes (`server: true`)
 * stay exact when literal. Framework route syntax is normalized via normalizeRouteTemplate().
 */
export function toHttpTarget(r: Resolved, exprText: string, server = false): HttpTarget {
  let text = r.text;
  const reasons = [...r.notes, ...r.problems];
  let dropped = false;
  while (/^\$\{[^}]*\}/.test(text)) {
    text = text.replace(/^\$\{[^}]*\}/, "");
    dropped = true;
  }
  const bare = text.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]*/i, "");
  // only a query is known (`${uri}&page=2`): the path itself is unresolved
  if (!text || (dropped && /^[?&#]/.test(text)) || (/^\$\{/.test(bare) && !bare.includes("/"))) {
    return { path: null, confidence: "dynamic", reasons: [`URL is not statically resolvable: ${exprText.slice(0, 80)}`, ...reasons] };
  }
  if (dropped) reasons.push("unresolved base URL prefix ignored");
  const path = normalizePath(server ? normalizeRouteTemplate(text) : text);
  const params = [...path.matchAll(/\{(\w+)\}/g)].map((m) => m[1]);
  const pathParamsAmbiguous = !server && params.length > 0;
  if (pathParamsAmbiguous) reasons.push(`path parameter(s) templated: ${params.join(", ")}`);
  const exact = r.notes.length === 0 && (server ? true : r.problems.length === 0) && !pathParamsAmbiguous && !dropped;
  const kept = reasons.filter((x) => !(params.length > 0 && /is not a resolvable const|unsupported expression|cannot resolve/.test(x)));
  return { path, confidence: exact ? "exact" : "inferred", reasons: exact ? [] : kept };
}

const sortedEvidence = (e: string[] | undefined) => (e && e.length ? [...new Set(e)].sort() : undefined);

/**
 * Semantic language facts -> nodes/edges, in EXACTLY the shapes of the TS extractors:
 * - route:     node `http:M:/p` (kind route, service owner, meta.method, label "M /p") +
 *              edge `http:M:/p --http_call--> service:<owner>`; null path -> unresolved only.
 * - httpCall:  edge `service:<caller> --http_call--> http:M:/p` (target service "unknown", no
 *              locations); null path -> sink `http:ANY:<dynamic>` + unresolved.
 * - producer:  `service --publishes--> kafka:<topic>` / `queue:<system>:<name>`;
 *   consumer:  `kafka:<topic> --consumes--> service`; null topic -> `<dynamic>` sink + unresolved.
 * - rpcServer: node `grpc:pkg.Svc/M` (kind rpc, owner) + edge `grpc --rpc_call--> service` (layer domain);
 *   rpcCall:   edge `service --rpc_call--> grpc:pkg.Svc/M` (target service "unknown", layer domain).
 * Route paths go through normalizeRouteTemplate() before httpId (Flask `<int:id>`, `{id:int}`, ...).
 */
export function factsToGraph(ctx: ExtractContext, files: LangFileFacts[]): ExtractResult {
  void ctx;
  const nodes: CallNode[] = [];
  const edges: CallEdge[] = [];
  const unresolved: Unresolved[] = [];

  for (const f of files) {
    const service = f.service;
    const svc = `service:${service}`;

    for (const r of f.routes) {
      if (r.path === null) {
        unresolved.push({ file: f.rel, line: r.loc.line, reason: r.reason ?? `server route path not resolvable (${r.framework})` });
        continue;
      }
      const method = normalizeMethod(r.method === "*" ? "ANY" : r.method);
      const path = normalizePath(normalizeRouteTemplate(r.path));
      const id = httpId(method, path);
      nodes.push({ id, kind: "route", label: `${method} ${path}`, service, confidence: r.confidence, locations: [r.loc], meta: r.handler ? { method, handler: r.handler } : { method } });
      nodes.push(serviceNode(service, r.loc));
      edges.push({
        id: edgeId(id, "http_call", svc),
        source: id,
        target: svc,
        kind: "http_call",
        confidence: r.confidence,
        locations: [r.loc],
        ambiguityReason: r.confidence === "exact" ? undefined : r.reason || undefined,
        resolvedFrom: sortedEvidence(r.evidence),
      });
    }

    for (const c of f.httpCalls) {
      const method = normalizeMethod(c.method === "*" ? "ANY" : c.method);
      let conf: Confidence = c.path === null ? "dynamic" : c.confidence;
      if (method === "ANY" && conf === "exact") conf = "inferred";
      let target: string;
      if (c.path === null) {
        target = DYNAMIC_HTTP_ID;
        unresolved.push({ file: f.rel, line: c.loc.line, reason: c.reason ?? "dynamic URL" });
        nodes.push({ id: target, kind: "route", label: "<dynamic>", service: "unknown", confidence: "dynamic", locations: [] });
      } else {
        const path = normalizePath(c.path);
        target = httpId(method, path);
        nodes.push({ id: target, kind: "route", label: `${method} ${path}`, service: "unknown", confidence: conf, locations: [], meta: { method } });
      }
      nodes.push(serviceNode(service, c.loc));
      edges.push({
        id: edgeId(svc, "http_call", target),
        source: svc,
        target,
        kind: "http_call",
        confidence: conf,
        locations: [c.loc],
        ambiguityReason: conf === "exact" ? undefined : c.reason || undefined,
        resolvedFrom: sortedEvidence(c.evidence),
      });
    }

    const message = (p: LangFileFacts["producers"][number], dir: "publishes" | "consumes") => {
      const kafka = p.system === "kafka";
      const dynamic = p.topic === null || p.topic === "";
      const id = kafka ? (dynamic ? DYNAMIC_KAFKA_ID : kafkaId(p.topic!)) : queueId(p.system, dynamic ? "<dynamic>" : p.topic!);
      const conf: Confidence = dynamic ? "dynamic" : p.confidence;
      if (dynamic) unresolved.push({ file: f.rel, line: p.loc.line, reason: p.reason ?? `${p.system} topic not statically resolvable` });
      const label = dynamic ? "<dynamic>" : p.topic!.trim();
      nodes.push(
        kafka
          ? { id, kind: "queue", label, service: "kafka", groupKey: "kafka", confidence: conf, locations: [] }
          : { id, kind: "queue", label, service: p.system.toLowerCase(), confidence: conf, locations: [] },
      );
      nodes.push(serviceNode(service, p.loc));
      const [source, target] = dir === "publishes" ? [svc, id] : [id, svc];
      edges.push({
        id: edgeId(source, dir, target),
        source,
        target,
        kind: dir,
        confidence: conf,
        locations: [p.loc],
        ambiguityReason: conf === "exact" ? undefined : p.reason || undefined,
        resolvedFrom: sortedEvidence(p.evidence),
      });
    };
    for (const p of f.producers) message(p, "publishes");
    for (const c of f.consumers) message(c, "consumes");

    for (const s of f.rpcServers) {
      const mcp = s.protocol === "mcp";
      const id = mcp ? mcpId(s.service, s.method) : grpcId(s.service, s.method);
      const short = mcp ? s.service : s.service.slice(s.service.lastIndexOf(".") + 1);
      const conf: Confidence = s.method === "<dynamic>" ? "dynamic" : (s.confidence ?? "exact");
      if (conf === "dynamic") unresolved.push({ file: f.rel, line: s.loc.line, reason: s.reason ?? "RPC name not statically resolvable" });
      nodes.push({ id, kind: "rpc", label: `${short}/${s.method}`, service, confidence: conf, layer: "domain", locations: [s.loc] });
      nodes.push({ ...serviceNode(service, s.loc), layer: "domain" });
      const e: CallEdge = { id: edgeId(id, "rpc_call", svc), source: id, target: svc, kind: "rpc_call", confidence: conf, layer: "domain", locations: [s.loc] };
      if (conf !== "exact" && s.reason) e.ambiguityReason = s.reason;
      edges.push(e);
    }

    for (const c of f.rpcCalls) {
      if (c.protocol === "mcp") continue; // linked by ts-mcp
      const dynamic = !c.service || !c.method;
      const target = dynamic ? DYNAMIC_GRPC_ID : grpcId(c.service!, c.method!);
      const conf: Confidence = dynamic ? "dynamic" : c.confidence;
      if (dynamic) unresolved.push({ file: f.rel, line: c.loc.line, reason: c.reason ?? "gRPC target not statically resolvable" });
      const short = dynamic ? "<dynamic>" : `${c.service!.slice(c.service!.lastIndexOf(".") + 1)}/${c.method}`;
      nodes.push({ id: target, kind: "rpc", label: short, service: "unknown", confidence: conf, layer: "domain", locations: [] });
      nodes.push({ ...serviceNode(service, c.loc), layer: "domain" });
      const e: CallEdge = { id: edgeId(svc, "rpc_call", target), source: svc, target, kind: "rpc_call", confidence: conf, layer: "domain", locations: [c.loc] };
      if (conf !== "exact" && c.reason) e.ambiguityReason = c.reason;
      const ev = sortedEvidence(c.evidence);
      if (ev) e.resolvedFrom = ev;
      edges.push(e);
    }
  }
  return { nodes, edges, filesScanned: files.length, unresolved };
}
