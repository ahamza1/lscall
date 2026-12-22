import { createHash } from "node:crypto";
import { CONFIDENCE_RANK, SCHEMA_VERSION, type CallEdge, type CallGraph, type CallNode, type Confidence, type Layer, type SourceLocation } from "../core/types.js";
import { edgeId, edgeLayer, isDataFile, layerOfId } from "../core/canonical.js";
import type { ExtractResult } from "../extractors/types.js";

export interface StitchOptions {
  generatedAt: string;
  toolVersion: string;
  commitSha?: string;
  /** Drop nodes in these layers (and every edge touching them) before hashing (`scan --exclude-layers`). */
  excludeLayers?: Layer[];
}

const sortedUnique = (xs: string[]) => [...new Set(xs)].sort(cmp);

const maxConf = (a: Confidence, b: Confidence): Confidence => (CONFIDENCE_RANK[a] >= CONFIDENCE_RANK[b] ? a : b);
const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

function locKey(l: SourceLocation) {
  return `${l.repo}\u0000${l.file}\u0000${String(l.line).padStart(8, "0")}\u0000${String(l.column).padStart(6, "0")}`;
}

export function mergeLocations(a: SourceLocation[], b: SourceLocation[]): SourceLocation[] {
  const map = new Map<string, SourceLocation>();
  for (const l of [...a, ...b]) map.set(locKey(l), { repo: l.repo, file: l.file, line: l.line, column: l.column });
  return [...map.keys()].sort(cmp).map((k) => map.get(k)!);
}

/** JSON.stringify with recursively sorted object keys (arrays keep their order). */
export function stableStringify(value: unknown, indent?: number): string {
  const sort = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(sort);
    if (v && typeof v === "object") {
      const o: Record<string, unknown> = {};
      for (const k of Object.keys(v as object).sort()) {
        const x = (v as Record<string, unknown>)[k];
        if (x !== undefined) o[k] = sort(x);
      }
      return o;
    }
    return v;
  };
  return JSON.stringify(sort(value), null, indent);
}

export function computeDigest(g: Pick<CallGraph, "nodesById" | "edgesById">): string {
  return createHash("sha256").update(stableStringify({ nodes: g.nodesById, edges: g.edgesById })).digest("hex");
}

/** Merge a duplicate node: upgrade confidence, append locations, never drop citations. */
function mergeNode(a: CallNode, b: CallNode): CallNode {
  return {
    ...a,
    confidence: maxConf(a.confidence, b.confidence),
    // prefer a concrete service over placeholders
    service: a.service === "unknown" ? b.service : a.service,
    groupKey: a.groupKey ?? b.groupKey,
    layer: a.layer ?? b.layer,
    locations: mergeLocations(a.locations, b.locations),
    meta: a.meta || b.meta ? { ...b.meta, ...a.meta } : undefined,
  };
}

function mergeEdge(a: CallEdge, b: CallEdge): CallEdge {
  // keep the ambiguity reason of the *weakest* contribution unless the merged result is exact
  const confidence = maxConf(a.confidence, b.confidence);
  const reasons = [a, b].filter((e) => e.confidence === confidence && e.ambiguityReason).map((e) => e.ambiguityReason!);
  const ambiguityReason = confidence === "exact" ? undefined : reasons[0] ?? a.ambiguityReason ?? b.ambiguityReason;
  const locations = mergeLocations(a.locations, b.locations);
  const resolvedFrom = a.resolvedFrom || b.resolvedFrom ? sortedUnique([...(a.resolvedFrom ?? []), ...(b.resolvedFrom ?? [])]) : undefined;
  return { ...a, confidence, ambiguityReason, locations, resolvedFrom, layer: a.layer ?? b.layer, rule: a.rule ?? b.rule };
}

const routeShape = (id: string) => id.replace(/\{[^}]*\}/g, "{}");

/**
 * An unowned route (service "unknown", i.e. only ever seen as a call target) whose method and parameter
 * SHAPE match exactly one defined route is the same route with a differently named parameter
 * (`/product/{param}` vs `/product/{id}`). Merge it into the definition; the edges become `inferred`.
 * Ambiguous shapes (several candidates) are left alone.
 */
function resolveParamShapes(nodes: Map<string, CallNode>, edges: Map<string, CallEdge>): void {
  const defined = new Map<string, string[]>();
  for (const id of [...nodes.keys()].sort(cmp)) {
    const n = nodes.get(id)!;
    if (n.kind !== "route" || n.service === "unknown" || !id.startsWith("http:")) continue;
    // an ingress / gateway prefix (`/orders/{wildcard}` from a manifest) says where traffic goes, not which route exists
    if (id.includes("{wildcard}") && fromContract(n)) continue;
    const key = routeShape(id);
    const l = defined.get(key);
    if (l) l.push(id);
    else defined.set(key, [id]);
  }
  for (const id of [...nodes.keys()].sort(cmp)) {
    const n = nodes.get(id)!;
    if (n.kind !== "route" || n.service !== "unknown" || !id.startsWith("http:") || id.indexOf("{") < 0) continue;
    const m = /^http:([A-Z]+):(.*)$/.exec(id);
    if (!m) continue;
    const cands = new Set<string>();
    for (const method of m[1] === "ANY" ? [] : [m[1], "ANY"]) for (const c of defined.get(routeShape(`http:${method}:${m[2]}`)) ?? []) cands.add(c);
    if (m[1] === "ANY") for (const [k, v] of defined) if (k.endsWith(":" + routeShape(m[2])) ) for (const c of v) cands.add(c);
    if (cands.size !== 1) continue;
    const to = [...cands][0];
    const reason = `route parameter names differ: ${id} matched to ${to} by path shape`;
    for (const e of [...edges.values()]) {
      if (e.target !== id) continue;
      edges.delete(e.id);
      const moved: CallEdge = {
        ...e,
        id: edgeId(e.source, e.kind, to),
        target: to,
        confidence: e.confidence === "exact" ? "inferred" : e.confidence,
        ambiguityReason: e.ambiguityReason ?? reason,
      };
      const prev = edges.get(moved.id);
      edges.set(moved.id, prev ? mergeEdge(prev, moved) : moved);
    }
    const def = nodes.get(to)!;
    nodes.set(to, { ...def, locations: mergeLocations(def.locations, n.locations) });
    nodes.delete(id);
  }
}

/**
 * Route ids are global (`http:GET:/`, likewise `trpc:` and `mcp:` ids), so several services defining the same route used to collapse into
 * one node with an arbitrary owner. Each DEFINITION (a route node with a concrete service) of such a route
 * becomes `<id>#<service>`, and its owner edge (route -> service:<owner>) follows. Client calls keep the
 * bare id: their owner cannot be known from the call alone, so those edges are capped at inferred with the
 * reason recorded, and the bare node stays an unowned placeholder (shown as unresolved, not misattributed).
 */
/** Ids that do not name their service, so two services can define the same one: HTTP routes, tRPC paths, MCP tools. */
const isScopedOp = (n: CallNode) => (n.kind === "route" && n.id.startsWith("http:")) || (n.kind === "rpc" && /^(?:trpc|mcp):/.test(n.id));
/** A route node that comes from a contract file (OpenAPI), not from code: it describes, it does not serve. */
const fromContract = (n: CallNode) => n.locations.length > 0 && n.locations.every((l) => isDataFile(l.file));

function scopeSharedRoutes(results: ExtractResult[]): ExtractResult[] {
  const owners = new Map<string, Set<string>>();
  for (const r of results) {
    for (const n of r.nodes) {
      if (!isScopedOp(n) || n.service === "unknown" || fromContract(n)) continue;
      const set = owners.get(n.id);
      if (set) set.add(n.service);
      else owners.set(n.id, new Set([n.service]));
    }
  }
  const shared = new Map<string, string[]>();
  for (const [id, set] of owners) if (set.size > 1) shared.set(id, [...set].sort(cmp));
  if (!shared.size) return results;
  const scoped = (id: string, service: string) => `${id}#${service}`;
  return results.map((r) => {
    const nodes: CallNode[] = r.nodes.map((n) =>
      shared.has(n.id) && isScopedOp(n) && n.service !== "unknown" && !fromContract(n) ? { ...n, id: scoped(n.id, n.service) } : n,
    );
    const edges: CallEdge[] = r.edges.map((e) => {
      const tm = /^service:(.+)$/.exec(e.target);
      if (shared.has(e.source) && tm && shared.get(e.source)!.indexOf(tm[1]) >= 0) {
        const src = scoped(e.source, tm[1]);
        return { ...e, id: edgeId(src, e.kind, e.target), source: src };
      }
      if (shared.has(e.target)) {
        const reason = `${e.target.startsWith("http:") ? "route" : "procedure"} ${e.target.replace(/^http:/, "")} is defined by ${shared.get(e.target)!.join(", ")}; the callee cannot be told apart`;
        return { ...e, confidence: e.confidence === "exact" ? "inferred" : e.confidence, ambiguityReason: e.ambiguityReason ?? reason };
      }
      return e;
    });
    return { ...r, nodes, edges };
  });
}

export function stitch(inputResults: ExtractResult[], opts: StitchOptions): CallGraph {
  const results = scopeSharedRoutes(inputResults);
  const nodes = new Map<string, CallNode>();
  const edges = new Map<string, CallEdge>();
  let filesScanned = 0;
  let unresolvedCount = 0;

  // A service node is reported once per call: collect its locations and sort them once, not on every merge.
  const located = new Map<CallNode | CallEdge, SourceLocation[]>();
  const add = <T extends CallNode | CallEdge>(into: Map<string, T>, x: T, merge: (a: T, b: T) => T) => {
    const prev = into.get(x.id);
    const all = (prev && located.get(prev)) ?? [];
    for (const l of x.locations) all.push(l);
    const next = prev ? merge(prev, { ...x, locations: [] }) : { ...x, locations: [] };
    if (prev) located.delete(prev);
    located.set(next, all);
    into.set(x.id, next);
  };

  for (const r of results) {
    filesScanned = Math.max(filesScanned, r.filesScanned);
    unresolvedCount += r.unresolved.length;
    for (const n of r.nodes) add(nodes, n, mergeNode);
    for (const e of r.edges) add(edges, { ...e, resolvedFrom: e.resolvedFrom?.length ? sortedUnique(e.resolvedFrom) : undefined, count: undefined }, mergeEdge);
  }
  for (const [x, all] of located) x.locations = mergeLocations([], all);

  resolveParamShapes(nodes, edges);

  // rpc nodes carry their fully-qualified original name (`hipstershop.CartService/AddItem`), derived from the id.
  for (const n of nodes.values()) if (n.kind === "rpc" && n.id.startsWith("grpc:") && n.label !== "<dynamic>") n.label = n.id.slice(5);

  // Edges must reference existing nodes; create placeholder nodes rather than dropping edges.
  for (const e of edges.values()) {
    for (const id of [e.source, e.target]) {
      if (!nodes.has(id)) {
        nodes.set(id, { id, kind: "service", label: id, service: "unknown", confidence: "dynamic", locations: [] });
      }
    }
  }

  // Every node/edge carries a layer: explicit (rule/extractor) wins, else derived from the canonical id.
  for (const n of nodes.values()) n.layer ??= layerOfId(n.id);
  for (const e of edges.values()) e.layer ??= edgeLayer(nodes.get(e.source)!.layer!, nodes.get(e.target)!.layer!);

  const excluded = new Set(opts.excludeLayers ?? []);
  if (excluded.size) {
    for (const [id, n] of [...nodes]) if (excluded.has(n.layer!)) nodes.delete(id);
    for (const [id, e] of [...edges]) if (excluded.has(e.layer!) || !nodes.has(e.source) || !nodes.has(e.target)) edges.delete(id);
  }

  const nodesById: Record<string, CallNode> = {};
  for (const id of [...nodes.keys()].sort(cmp)) nodesById[id] = nodes.get(id)!;
  const edgesById: Record<string, CallEdge> = {};
  for (const id of [...edges.keys()].sort(cmp)) {
    const e = edges.get(id)!;
    edgesById[id] = { ...e, count: e.locations.length || 1 };
  }

  const outgoingById: Record<string, string[]> = {};
  const incomingById: Record<string, string[]> = {};
  for (const id of Object.keys(nodesById)) {
    outgoingById[id] = [];
    incomingById[id] = [];
  }
  for (const id of Object.keys(edgesById)) {
    const e = edgesById[id];
    outgoingById[e.source].push(id);
    incomingById[e.target].push(id);
  }

  const graph: CallGraph = {
    meta: {
      schemaVersion: SCHEMA_VERSION,
      generatedAt: opts.generatedAt,
      commitSha: opts.commitSha,
      contentDigest: "",
      toolVersion: opts.toolVersion,
      coverage: { filesScanned, unresolvedCount },
    },
    nodesById,
    edgesById,
    outgoingById,
    incomingById,
  };
  graph.meta.contentDigest = computeDigest(graph);
  return graph;
}
