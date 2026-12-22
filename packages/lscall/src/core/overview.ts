/**
 * Service-collapsed overview projection. PURE and dependency-free (bundled into the browser client).
 * Derived only from the CallGraph: no re-scanning. Deterministic: every iteration is over sorted ids.
 *
 * Decisions:
 *  - route/handler/rpc/graphql_op/client/service nodes collapse into one card per `node.service`
 *    (id `service:<name>`); datastore/queue/table/external_api/cloud_resource/telemetry stay separate.
 *  - Owned operations become port counts (gRPC, HTTP, GraphQL, handlers) on the card; `db` counts the
 *    distinct data targets the service touches.
 *  - Parallel edges between a pair of cards collapse to one weighted edge: confidence = best member,
 *    diffStatus = worst member (removed > added > modified > unchanged), ambiguity reasons collected.
 *  - Edges whose endpoints share a card are self-calls (shown as a badge), except `defines`, which is
 *    structural and only feeds the port counts.
 *  - Hidden layers drop cards (telemetry by default); dimmed layers are reported in `dimmedIds`.
 *  - Columns: entry services (no inbound from other services) at 0, then BFS depth, then data/brokers,
 *    then external/telemetry. Cycle-safe.
 */
import type { CallEdge, CallGraph, CallNode, Confidence, DiffStatus, EdgeKind, Layer, MindMapView, NodeKind } from "./types.js";
import { CONFIDENCE_RANK } from "./types.js";
import { edgeLayer, layerOfId, rpcProtocol } from "./canonical.js";

export interface OverviewNode {
  id: string; // group id: `service:<name>` or the node's own id
  label: string;
  kind: NodeKind;
  layer: Layer;
  members: string[]; // sorted original node ids
  /** Drill-in target: the real node to focus. */
  focusId: string;
  ports: { grpc: number; http: number; graphql: number; handlers: number; db: number; /** Present only when the card serves any. */ trpc?: number; mcp?: number };
  selfCalls: number;
  selfEdgeIds: string[];
  /** Distinct cards that call this one / that this one calls (after aggregation, self excluded). */
  callers: number;
  callees: number;
  confidence: Confidence; // worst member confidence (what to distrust)
  /** callmap-style category used for ordering/headings: Apps, Services & APIs, Data, Messaging, SaaS, Cloud, Telemetry, Unresolved. */
  group: string;
  /** Cards for call targets whose owner could not be resolved (service "unknown"). */
  unresolved: boolean;
  diffStatus?: DiffStatus;
  warnings: number; // dynamic or ambiguous incident edges
  /** The original edge ids behind `warnings`, sorted (for the card's warning tooltip). */
  warningEdgeIds: string[];
  column: number;
}

export interface OverviewEdge {
  id: string; // `${source}>${target}`
  source: string;
  target: string;
  kinds: Record<string, number>; // EdgeKind -> member edge count
  count: number;
  edgeIds: string[]; // sorted
  /** Full, original operation names (RPC methods / `METHOD /path`) touched by this edge; sorted unique. Never nodes. */
  ops: string[];
  confidence: Confidence; // best member
  ambiguity: string[];
  diffStatus?: DiffStatus;
  label: string;
}

export interface OverviewGraph {
  nodes: OverviewNode[]; // sorted by column, then id
  edges: OverviewEdge[]; // sorted by id
  dimmedIds: string[];
  columns: number;
  warnings: number;
}

const OWNED: readonly NodeKind[] = ["service", "client", "route", "handler", "rpc", "graphql_op"];
const DATA: readonly NodeKind[] = ["datastore", "queue", "table", "cloud_resource"];
const OPS: readonly NodeKind[] = ["route", "handler", "rpc", "graphql_op"];
export const GROUP_ORDER: readonly string[] = ["Clients", "Apps", "Services & APIs", "Data", "Messaging", "SaaS", "Cloud", "Telemetry", "Unresolved"];
function categoryOf(kind: NodeKind, layer: Layer, unresolved: boolean, label = ""): string {
  if (unresolved) return "Unresolved";
  if (kind === "service") return CLIENT_NAME.test(label) ? "Clients" : "Apps";
  if (kind === "datastore" || kind === "table") return "Data";
  if (kind === "queue") return "Messaging";
  if (layer === "saas") return "SaaS";
  if (layer === "cloud" || kind === "cloud_resource") return "Cloud";
  if (layer === "telemetry" || kind === "telemetry") return "Telemetry";
  return "Services & APIs";
}
const DIFF_SEV: Record<DiffStatus, number> = { unchanged: 0, modified: 1, added: 2, removed: 3 };

function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Telemetry-layer operations (the shared `grpc.health.v1.Health/Check` that every service serves) belong to no
 * single service, so they stay their own card instead of being credited to whichever copy was scanned first.
 */
function collapsesIntoService(n: { kind: NodeKind; layer?: Layer }, id: string): boolean {
  if (OWNED.indexOf(n.kind) < 0) return false;
  return n.kind === "service" || (n.layer || layerOfId(id)) !== "telemetry";
}

const CLIENT_NAME = /(^|[-_])(load[-_]?gen(erator)?|loadtest|locust|k6|e2e)([-_]|$)/i;

export function groupIdOf(graph: CallGraph, id: string): string {
  const n = graph.nodesById[id];
  if (!n) return id;
  if (!collapsesIntoService(n, id)) return id;
  return n.service === "unknown" ? "unresolved" : `service:${n.service}`;
}

export function projectOverview(graph: CallGraph, view: Pick<MindMapView, "hiddenLayers" | "dimmedLayers" | "filters">): OverviewGraph {
  const nodes = graph.nodesById;
  const hidden = new Set<Layer>(view.hiddenLayers || []);
  const dimmed = new Set<Layer>(view.dimmedLayers || []);
  const search = view.filters.search ? view.filters.search.toLowerCase() : "";
  const svcFilter = view.filters.services && view.filters.services.length ? new Set(view.filters.services) : null;
  const ids = Object.keys(nodes).sort(cmp);

  const groups = new Map<string, OverviewNode>();
  const groupOf = new Map<string, string>();
  for (const id of ids) {
    const n = nodes[id];
    const gid = groupIdOf(graph, id);
    groupOf.set(id, gid);
    let g = groups.get(gid);
    if (!g) {
      const owned = collapsesIntoService(n, id);
      const unresolved = gid === "unresolved";
      const layer: Layer = owned ? "domain" : n.layer || layerOfId(id);
      const kind: NodeKind = owned ? "service" : n.kind;
      g = {
        id: gid,
        label: unresolved ? "Unresolved targets" : owned ? n.service : n.label,
        kind,
        layer,
        group: categoryOf(kind, layer, unresolved, owned ? n.service : n.label),
        unresolved,
        members: [],
        focusId: id,
        ports: { grpc: 0, http: 0, graphql: 0, handlers: 0, db: 0 },
        selfCalls: 0,
        selfEdgeIds: [],
        callers: 0,
        callees: 0,
        confidence: "exact",
        warnings: 0,
        warningEdgeIds: [],
        column: 0,
      };
      groups.set(gid, g);
    }
    g.members.push(id);
    if (n.kind === "service") g.focusId = id; // prefer the real service node for drill-in
    if (n.kind === "rpc") {
      const p = rpcProtocol(id);
      g.ports[p] = (g.ports[p] ?? 0) + 1;
    }
    else if (n.kind === "route") g.ports.http++;
    else if (n.kind === "graphql_op") g.ports.graphql++;
    else if (n.kind === "handler") g.ports.handlers++;
    if (CONFIDENCE_RANK[n.confidence] < CONFIDENCE_RANK[g.confidence]) g.confidence = n.confidence;
  }

  const visible = (g: OverviewNode): boolean => {
    if (hidden.has(g.layer)) return false;
    if (svcFilter && !svcFilter.has(g.label) && g.members.every((m) => !svcFilter.has(nodes[m].service))) return false;
    if (search && g.label.toLowerCase().indexOf(search) < 0 && g.members.every((m) => nodes[m].label.toLowerCase().indexOf(search) < 0 && m.toLowerCase().indexOf(search) < 0)) return false;
    return true;
  };

  const agg = new Map<string, OverviewEdge>();
  const dbTargets = new Map<string, Set<string>>();
  let warnings = 0;
  for (const eid of Object.keys(graph.edgesById).sort(cmp)) {
    const e: CallEdge = graph.edgesById[eid];
    const a = groupOf.get(e.source);
    const b = groupOf.get(e.target);
    if (!a || !b) continue;
    const ga = groups.get(a)!;
    const gb = groups.get(b)!;
    // An edge is hidden by its OWN layer too (e.g. health-check rpc edges are telemetry), not only by its cards'.
    const srcN = nodes[e.source];
    const tgtN = nodes[e.target];
    const eLayer: Layer = e.layer || edgeLayer(srcN.layer || layerOfId(e.source), tgtN.layer || layerOfId(e.target));
    if (hidden.has(eLayer)) continue;
    // Definitional edges (route/rpc -> its owning service) are ports, not calls.
    if (OPS.indexOf(srcN.kind) >= 0 && tgtN.kind === "service") continue;
    const weird = e.confidence === "dynamic" || !!e.ambiguityReason;
    if (a === b) {
      if (e.kind !== "defines") {
        ga.selfCalls++;
        ga.selfEdgeIds.push(eid);
      }
      continue;
    }
    if (!visible(ga) || !visible(gb)) continue;
    if (weird) {
      ga.warnings++;
      gb.warnings++;
      ga.warningEdgeIds.push(eid);
      gb.warningEdgeIds.push(eid);
      warnings++;
    }
    // `DB` chip = distinct databases only (not queues, secrets or the metadata server, which share the data column)
    if ((gb.kind === "datastore" || gb.kind === "table") && ga.kind === "service") {
      let s = dbTargets.get(a);
      if (!s) dbTargets.set(a, (s = new Set()));
      s.add(b);
    }
    const key = `${a}>${b}`;
    let oe = agg.get(key);
    if (!oe) {
      oe = { id: key, source: a, target: b, kinds: {}, count: 0, edgeIds: [], ops: [], confidence: e.confidence, ambiguity: [], label: "" };
      agg.set(key, oe);
    }
    oe.kinds[e.kind] = (oe.kinds[e.kind] || 0) + 1;
    oe.count++;
    oe.edgeIds.push(eid);
    const op = opLabel(e, nodes[e.source], tgtN);
    if (oe.ops.indexOf(op) < 0) oe.ops.push(op);
    if (CONFIDENCE_RANK[e.confidence] > CONFIDENCE_RANK[oe.confidence]) oe.confidence = e.confidence;
    if (e.ambiguityReason && oe.ambiguity.indexOf(e.ambiguityReason) < 0) oe.ambiguity.push(e.ambiguityReason);
    const st: DiffStatus = e.diffStatus || "unchanged";
    if (e.diffStatus && (!oe.diffStatus || DIFF_SEV[st] > DIFF_SEV[oe.diffStatus])) oe.diffStatus = st;
  }
  for (const [gid, s] of dbTargets) groups.get(gid)!.ports.db = s.size;
  const vis = Array.from(groups.values()).filter(visible).sort((x, y) => cmp(x.id, y.id));
  for (const g of vis) {
    for (const m of g.members) {
      const st = nodes[m].diffStatus;
      if (st && (!g.diffStatus || DIFF_SEV[st] > DIFF_SEV[g.diffStatus])) g.diffStatus = st;
    }
  }
  const edges = Array.from(agg.values()).sort((x, y) => cmp(x.id, y.id));
  for (const oe of edges) {
    groups.get(oe.source)!.callees++;
    groups.get(oe.target)!.callers++;
  }
  for (const oe of edges) {
    oe.ambiguity.sort(cmp);
    oe.ops.sort(cmp);
    oe.label = Object.keys(oe.kinds).sort(cmp).map((k) => `${shortKind(k as EdgeKind)} \u00d7${oe.kinds[k]}`).join(" \u00b7 ");
  }

  // ---- columns ----
  // Service layering: shortest hop from an entry (compact), then no call left running sideways inside a column (below).
  // Topics stay with the data; a consume edge (topic -> service) runs back to its consumer. Cycles are broken
  // deterministically (DFS over sorted ids, back edges ignored). Pure sinks (data, external, unresolved) go last.
  const flow = vis.filter((g) => !g.unresolved && g.kind === "service");
  const flowIds = new Set(flow.map((g) => g.id));
  const outAdj = new Map<string, string[]>();
  const hasIn = new Set<string>();
  for (const oe of edges) {
    if (!flowIds.has(oe.source) || !flowIds.has(oe.target) || oe.source === oe.target) continue;
    hasIn.add(oe.target);
    const l = outAdj.get(oe.source);
    if (!l) outAdj.set(oe.source, [oe.target]);
    else if (l.indexOf(oe.target) < 0) l.push(oe.target);
  }
  for (const l of outAdj.values()) l.sort(cmp);
  const starts = flow.filter((g) => !hasIn.has(g.id) && g.kind === "service").map((g) => g.id);
  for (const g of flow) if (starts.indexOf(g.id) < 0) starts.push(g.id);
  const state = new Map<string, 1 | 2>(); // 1 on stack, 2 done
  const dag = new Map<string, string[]>();
  const topo: string[] = [];
  const dfs = (root: string) => {
    const stack: [string, number][] = [[root, 0]];
    state.set(root, 1);
    while (stack.length) {
      const top = stack[stack.length - 1];
      const kids = outAdj.get(top[0]) || [];
      if (top[1] < kids.length) {
        const k = kids[top[1]++];
        if (state.get(k) === 1) continue; // back edge: ignored for layering
        (dag.get(top[0]) || (dag.set(top[0], []), dag.get(top[0])!)).push(k);
        if (!state.has(k)) {
          state.set(k, 1);
          stack.push([k, 0]);
        }
      } else {
        state.set(top[0], 2);
        topo.push(top[0]);
        stack.pop();
      }
    }
  };
  for (const id of starts) if (!state.has(id)) dfs(id);
  topo.reverse();
  // Shortest hop from an entry keeps the picture compact; then a callee that shares its caller's column is pushed one
  // column right (in topological order, so it propagates), so no call runs sideways inside a column.
  const depth = new Map<string, number>();
  const bfs = starts.filter((id) => !hasIn.has(id));
  if (!bfs.length && topo.length) bfs.push(topo[0]);
  for (const id of bfs) depth.set(id, 0);
  for (let i = 0; i < bfs.length; i++)
    for (const k of outAdj.get(bfs[i]) || [])
      if (!depth.has(k)) {
        depth.set(k, depth.get(bfs[i])! + 1);
        bfs.push(k);
      }
  for (const id of topo) if (!depth.has(id)) depth.set(id, 0);
  for (const id of topo) for (const k of dag.get(id) || []) if (depth.get(k)! === depth.get(id)!) depth.set(k, depth.get(id)! + 1);
  let maxD = 0;
  for (const g of flow) {
    g.column = depth.get(g.id) ?? 0;
    if (g.column > maxD) maxD = g.column;
  }
  for (const g of vis) {
    if (flowIds.has(g.id)) continue;
    g.column = g.unresolved ? maxD + 2 : DATA.indexOf(g.kind) >= 0 ? maxD + 1 : maxD + 2;
  }
  // compact away empty columns
  const used = Array.from(new Set(vis.map((g) => g.column))).sort((x, y) => x - y);
  for (const g of vis) g.column = used.indexOf(g.column);
  vis.sort((x, y) => x.column - y.column || cmp(x.id, y.id));
  return {
    nodes: vis,
    edges,
    dimmedIds: vis.filter((g) => dimmed.has(g.layer)).map((g) => g.id).sort(cmp),
    columns: used.length,
    warnings,
  };
}

/**
 * The name a node is shown by: the endpoint itself. A gRPC method drops its proto package and service
 * (`hipstershop.CartService/EmptyCart` -> `EmptyCart`; the owning service is shown beside it anyway);
 * every other node keeps its label. The full name stays in the node id, tooltips and search.
 */
export function displayName(n: Pick<CallNode, "kind" | "label">): string {
  if (n.kind === "rpc") {
    const i = n.label.lastIndexOf("/");
    if (i >= 0 && i < n.label.length - 1) return n.label.slice(i + 1);
  }
  return n.label;
}

/**
 * What an edge does, protocol-aware and short: HTTP "GET /orders/{id}", gRPC "EmptyCart"
 * (method only), GraphQL "mutation updateStock", messaging "pub orders.created"; anything else
 * falls back to its verb ("queries", "reads", "uses"), since the target card already names the thing.
 */
export function opLabel(e: Pick<CallEdge, "kind" | "target">, src: CallNode | undefined, tgt: CallNode | undefined): string {
  const verb = shortKind(e.kind);
  if (tgt && tgt.kind === "rpc") return displayName(tgt);
  if (tgt && tgt.kind === "route") return /<dynamic>/.test(tgt.label) ? "HTTP (dynamic URL)" : tgt.label;
  if (tgt && tgt.kind === "graphql_op") {
    const m = /^(Query|Mutation|Subscription)\.(.+)$/.exec(tgt.label);
    return m ? m[1].toLowerCase() + " " + m[2] : tgt.label;
  }
  if (tgt && tgt.kind === "handler") return tgt.label;
  if (e.kind === "publishes" && tgt && tgt.kind === "queue") return verb + " " + tgt.label;
  if (e.kind === "consumes") {
    const q = tgt && tgt.kind === "queue" ? tgt : src && src.kind === "queue" ? src : undefined;
    if (q) return verb + " " + q.label;
  }
  return verb;
}

function shortKind(k: EdgeKind): string {
  switch (k) {
    case "rpc_call": return "rpc";
    case "http_call": return "http";
    case "publishes": return "pub";
    case "consumes": return "sub";
    case "queries": return "queries";
    case "reads_from": return "reads";
    case "writes_to": return "writes";
    default: return k;
  }
}

/** Layer of an aggregated edge (for dimming), from its endpoint cards. */
export function overviewEdgeLayer(a: OverviewNode, b: OverviewNode): Layer {
  return edgeLayer(a.layer, b.layer);
}

/**
 * Ordered call strip for a path focus or an edge selection: BFS-ordered hop list with 1-based numbers.
 * Returns edges in walk order from `from` along the highlighted edge set (cycle-safe).
 */
export function callStrip(graph: CallGraph, from: string, edgeIds: string[]): { hop: number; edgeId: string }[] {
  const set = new Set(edgeIds);
  const out: { hop: number; edgeId: string }[] = [];
  const seenN = new Set<string>([from]);
  const seenE = new Set<string>();
  let frontier = [from];
  let hop = 1;
  while (frontier.length) {
    const next: string[] = [];
    for (const n of frontier) {
      for (const eid of (graph.outgoingById[n] || []).slice().sort(cmp)) {
        if (!set.has(eid) || seenE.has(eid)) continue;
        seenE.add(eid);
        out.push({ hop, edgeId: eid });
        const t = graph.edgesById[eid].target;
        if (!seenN.has(t)) {
          seenN.add(t);
          next.push(t);
        }
      }
    }
    next.sort(cmp);
    frontier = next;
    hop++;
  }
  return out;
}

export interface ServiceFocus {
  focusId: string;
  /** Signed hop distance: callers -1..-radius, focus 0, callees +1..+radius. */
  hop: Record<string, number>;
  nodes: OverviewNode[]; // sorted by hop, GROUP_ORDER, label, id
  edges: OverviewEdge[]; // induced on `nodes`
}

/** callmap-style ego graph over the aggregated service graph. Pure; deterministic. */
export function projectServiceFocus(ov: OverviewGraph, focusId: string, radius: number): ServiceFocus | null {
  const byId = new Map<string, OverviewNode>();
  for (const n of ov.nodes) byId.set(n.id, n);
  if (!byId.has(focusId)) return null;
  const outs = new Map<string, string[]>();
  const ins = new Map<string, string[]>();
  for (const e of ov.edges) {
    (outs.get(e.source) || (outs.set(e.source, []), outs.get(e.source)!)).push(e.target);
    (ins.get(e.target) || (ins.set(e.target, []), ins.get(e.target)!)).push(e.source);
  }
  const hop: Record<string, number> = { [focusId]: 0 };
  const walk = (adj: Map<string, string[]>, sign: number) => {
    let frontier = [focusId];
    for (let d = 1; d <= radius && frontier.length; d++) {
      const next: string[] = [];
      for (const n of frontier) {
        for (const o of adj.get(n) || []) {
          if (Object.prototype.hasOwnProperty.call(hop, o)) continue;
          hop[o] = sign * d;
          next.push(o);
        }
      }
      next.sort(cmp);
      frontier = next;
    }
  };
  walk(outs, 1); // callees first: a node that is both caller and callee reads as a callee
  walk(ins, -1);
  const gi = (n: OverviewNode) => GROUP_ORDER.indexOf(n.group);
  const nodes = Object.keys(hop).map((id) => byId.get(id)!).sort((a, b) => hop[a.id] - hop[b.id] || gi(a) - gi(b) || cmp(a.label.toLowerCase(), b.label.toLowerCase()) || cmp(a.id, b.id));
  const keep = new Set(nodes.map((n) => n.id));
  // Ego graph: only edges along the hop ladder (caller -> ... -> focus -> ... -> callee), like callmap; no callee<->callee links.
  const ladder = (e: OverviewEdge) => {
    const hs = hop[e.source];
    const ht = hop[e.target];
    return ht === hs + 1 && (hs >= 0 || ht <= 0);
  };
  return { focusId, hop, nodes, edges: ov.edges.filter((e) => keep.has(e.source) && keep.has(e.target) && ladder(e)) };
}

/** callmap's default centre: the card with the most callers + callees (ties: id). */
export function defaultFocusId(ov: OverviewGraph): string | null {
  let best: OverviewNode | null = null;
  for (const n of ov.nodes) {
    if (n.kind !== "service" || n.unresolved) continue;
    if (!best || n.callers + n.callees > best.callers + best.callees) best = n;
  }
  return best ? best.id : ov.nodes.length ? ov.nodes[0].id : null;
}

/** Display label of an overview group id: `service:<name>` -> name, else the node's display name. */
export function groupLabel(graph: CallGraph, gid: string): string {
  if (gid === "unresolved") return "Unresolved targets";
  if (gid.startsWith("service:")) return gid.slice("service:".length);
  const n = graph.nodesById[gid];
  return n ? displayName(n) : gid;
}

export interface Impact {
  /** Services that call the start nodes themselves. */
  direct: string[];
  /** Services that reach them only through other services; `via` is the chain from the caller towards the start (group ids). */
  indirect: { id: string; via: string[] }[];
}

/**
 * "If this fails": which services depend on the given nodes, directly or through other services.
 * Works at service level (overview groups). `consumes` edges are skipped: they run from a topic to its
 * consumer, so following them would blame publishers for a consumer's failure. Deterministic (sorted BFS).
 */
export function impactOf(graph: CallGraph, start: string[]): Impact {
  const nodes = graph.nodesById;
  const edges = graph.edgesById;
  const self = new Set(start.map((id) => groupIdOf(graph, id)));
  const callers = new Map<string, Set<string>>();
  for (const eid of Object.keys(edges).sort(cmp)) {
    const e = edges[eid];
    if (e.kind === "consumes" || !nodes[e.source] || !nodes[e.target]) continue;
    const a = groupIdOf(graph, e.source);
    const b = groupIdOf(graph, e.target);
    if (a === b) continue;
    let s = callers.get(b);
    if (!s) callers.set(b, (s = new Set()));
    s.add(a);
  }
  const depth = new Map<string, number>();
  const via = new Map<string, string>();
  const first: string[] = [];
  for (const id of start) {
    for (const eid of graph.incomingById[id] || []) {
      const e = edges[eid];
      if (!e || e.kind === "consumes") continue;
      const g = groupIdOf(graph, e.source);
      if (self.has(g) || depth.has(g)) continue;
      depth.set(g, 1);
      first.push(g);
    }
  }
  const queue = first.sort(cmp);
  for (let i = 0; i < queue.length; i++) {
    const x = queue[i];
    for (const c of Array.from(callers.get(x) || []).sort(cmp)) {
      if (self.has(c) || depth.has(c)) continue;
      depth.set(c, depth.get(x)! + 1);
      via.set(c, x);
      queue.push(c);
    }
  }
  const isApp = (g: string) => g.startsWith("service:");
  const byLabel = (a: string, b: string) => cmp(groupLabel(graph, a).toLowerCase(), groupLabel(graph, b).toLowerCase()) || cmp(a, b);
  const direct = queue.filter((g) => depth.get(g) === 1 && isApp(g)).sort(byLabel);
  const indirect = queue
    .filter((g) => depth.get(g)! > 1 && isApp(g))
    .sort((a, b) => depth.get(a)! - depth.get(b)! || byLabel(a, b))
    .map((g) => {
      const chain: string[] = [];
      for (let x = via.get(g); x !== undefined; x = via.get(x)) chain.push(x);
      return { id: g, via: chain };
    });
  return { direct, indirect };
}
