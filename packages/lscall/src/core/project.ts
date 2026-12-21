/**
 * Graph projection. PURE and dependency-free: bundled into the browser client unchanged.
 * Determinism: every iteration over ids goes through an explicitly sorted array; Set/Map are
 * used for membership only.
 *
 * Decisions:
 *  - Filters (kinds/confidence/services/search) hide nodes and edges, but rootId and focus.nodeId
 *    are pinned. Path-focus nodes/edges are forced visible regardless of filters.
 *  - Focus mode: the visible set is the undirected BFS ball of focus.radius around focus.nodeId
 *    (plus the root, which is always included). The spanning tree expands both directions of
 *    every visible node, restricted to the ball. A ball node (or a node already grown that way) that
 *    the user expanded in a direction (expandedDownstream/expandedUpstream) also grows past the ball
 *    in that direction; grown nodes count as part of the focus for highlighting.
 *  - Branch budget applies in focus mode too, except that the focus node at radius 1 gets an
 *    effective budget of 3*branchBudget per direction (so its whole 1-hop neighbourhood stays
 *    visible unless it is really large).
 *  - Bucket hiddenNodeIds only lists nodes that end up invisible (a node hidden under one parent
 *    but reached through another parent is not hidden).
 *  - pathFocus wins over focus for highlighting; paths are computed on the unfiltered graph.
 *  - Layers: a node's layer is `node.layer ?? layerOfId(id)` (v1 graphs carry no layer fields); an
 *    edge's is `edge.layer ?? edgeLayer(sourceLayer, targetLayer)`.
 *  - Hidden layers (state.hiddenLayers) behave exactly like a filter: a node in a hidden layer is
 *    excluded unless it is the pinned root/focus node, and an edge needs both endpoints to pass. The
 *    edge's own layer is not checked, so edges touching a pinned hidden-layer root stay visible.
 *    As with filters, path-focus forcing wins: nodes/edges on an active path are shown even when
 *    their layer is hidden (the user explicitly asked for that path).
 *  - Dimmed layers (state.dimmedLayers) never change the visible set; visible nodes in a dimmed
 *    layer are listed in dimmedNodeIds and visible/secondary edges whose layer is dimmed in
 *    dimmedEdgeIds (both sorted), for the renderer to draw at reduced opacity.
 */
import type { CallEdge, CallGraph, CollapsedBucket, Layer, MindMapState, ProjectedGraph } from "./types.js";
import { CONFIDENCE_RANK } from "./types.js";
import { edgeLayer, layerOfId } from "./canonical.js";

const MAX_PATHS = 50;
const MAX_PATH_DEPTH = 12;

function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function sorted(xs: Iterable<string>): string[] {
  const out = Array.from(xs);
  out.sort(cmp);
  return out;
}

function sortedCopy(xs: string[] | undefined): string[] {
  if (!xs || !xs.length) return [];
  const out = xs.slice();
  out.sort(cmp);
  return out;
}

export function projectGraph(graph: CallGraph, state: MindMapState): ProjectedGraph {
  const rootId = state.rootId;
  const focusNodeId = state.focus?.nodeId ?? null;
  const empty: ProjectedGraph = {
    rootId,
    focusNodeId,
    visibleNodeIds: [],
    visibleEdgeIds: [],
    secondaryEdgeIds: [],
    collapsedBuckets: [],
    highlightedNodeIds: [],
    highlightedEdgeIds: [],
    dimmedNodeIds: [],
    dimmedEdgeIds: [],
  };
  const nodes = graph.nodesById;
  const edges = graph.edgesById;
  if (!Object.prototype.hasOwnProperty.call(nodes, rootId)) return empty;

  const out = (id: string) => sortedCopy(graph.outgoingById[id]);
  const inc = (id: string) => sortedCopy(graph.incomingById[id]);

  // ---- filters ----
  const f = state.filters;
  const kinds = f.kinds && f.kinds.length ? new Set(f.kinds) : null;
  const confs = f.confidence && f.confidence.length ? new Set(f.confidence) : null;
  const services = f.services && f.services.length ? new Set(f.services) : null;
  const search = f.search ? f.search.toLowerCase() : "";
  const focusExists = focusNodeId !== null && Object.prototype.hasOwnProperty.call(nodes, focusNodeId);
  const pinned = (id: string) => id === rootId || (focusExists && id === focusNodeId);
  const hiddenLayers = state.hiddenLayers && state.hiddenLayers.length ? new Set<Layer>(state.hiddenLayers) : null;
  const dimmedLayers = state.dimmedLayers && state.dimmedLayers.length ? new Set<Layer>(state.dimmedLayers) : null;
  const nodeLayer = (id: string): Layer => (nodes[id] && nodes[id].layer) || layerOfId(id);
  const layerOfEdge = (e: CallEdge): Layer => e.layer || edgeLayer(nodeLayer(e.source), nodeLayer(e.target));

  const nodeOkMemo = new Map<string, boolean>();
  const nodeOk = (id: string): boolean => {
    const memo = nodeOkMemo.get(id);
    if (memo !== undefined) return memo;
    const n = nodes[id];
    let ok = !!n;
    if (ok && !pinned(id)) {
      if (hiddenLayers && hiddenLayers.has(nodeLayer(id))) ok = false;
      else if (kinds && !kinds.has(n.kind)) ok = false;
      else if (confs && !confs.has(n.confidence)) ok = false;
      else if (services && !services.has(n.service)) ok = false;
      else if (search && n.label.toLowerCase().indexOf(search) < 0 && id.toLowerCase().indexOf(search) < 0) ok = false;
    }
    nodeOkMemo.set(id, ok);
    return ok;
  };
  const edgeOk = (eid: string): boolean => {
    const e = edges[eid];
    if (!e) return false;
    if (confs && !confs.has(e.confidence)) return false;
    return nodeOk(e.source) && nodeOk(e.target);
  };

  // ---- path focus (unfiltered) ----
  const pathNodes = new Set<string>();
  const pathEdges = new Set<string>();
  let pathEdgeList: string[] = [];
  const pf = state.pathFocus;
  if (pf && nodes[pf.from] && nodes[pf.to]) {
    computePaths(graph, pf.from, pf.to, pf.mode, pathNodes, pathEdges);
    pathEdgeList = sorted(pathEdges);
  }
  const pathActive = pathNodes.size > 0;

  // ---- focus ball ----
  const ball = new Set<string>();
  const focusMode = focusExists;
  if (focusMode) {
    const radius = state.focus!.radius;
    ball.add(focusNodeId!);
    let frontier = [focusNodeId!];
    for (let d = 0; d < radius && frontier.length; d++) {
      const nextF: string[] = [];
      for (const n of frontier) {
        for (const eid of out(n)) {
          if (!edgeOk(eid)) continue;
          const t = edges[eid].target;
          if (!ball.has(t)) {
            ball.add(t);
            nextF.push(t);
          }
        }
        for (const eid of inc(n)) {
          if (!edgeOk(eid)) continue;
          const s = edges[eid].source;
          if (!ball.has(s)) {
            ball.add(s);
            nextF.push(s);
          }
        }
      }
      nextF.sort(cmp);
      frontier = nextF;
    }
  }

  // ---- spanning tree ----
  const expDown = new Set(state.expandedDownstream);
  const expUp = new Set(state.expandedUpstream);
  const unpacked = new Set(state.unpackedBuckets);
  const budget = Math.max(1, Math.floor(state.branchBudget || 1));
  const treeNodes = new Set<string>();
  const treeEdges = new Set<string>();
  const grown = new Set<string>(); // focus mode: nodes revealed past the ball by an explicit expand
  const inner = (id: string) => ball.has(id) || grown.has(id);
  const pending: { parentId: string; direction: "downstream" | "upstream"; hidden: string[] }[] = [];
  let queue: string[] = [];

  const expand = (n: string, dir: "downstream" | "upstream") => {
    const list = dir === "downstream" ? out(n) : inc(n);
    const past = focusMode && inner(n) && (dir === "downstream" ? expDown : expUp).has(n);
    const cands: { eid: string; other: string; rank: number }[] = [];
    const seen = new Set<string>();
    for (const eid of list) {
      if (!edgeOk(eid)) continue;
      const e = edges[eid];
      const other = dir === "downstream" ? e.target : e.source;
      if (other === n || treeNodes.has(other) || seen.has(other)) continue;
      if (focusMode && !ball.has(other) && !past) continue;
      seen.add(other);
      cands.push({ eid, other, rank: CONFIDENCE_RANK[e.confidence] ?? 0 });
    }
    cands.sort((a, b) => b.rank - a.rank || cmp(a.other, b.other) || cmp(a.eid, b.eid));
    let limit = budget;
    if (focusMode && state.focus!.radius === 1 && n === focusNodeId) limit = budget * 3;
    if (unpacked.has(`${n}|${dir}`)) limit = cands.length;
    const shown = cands.slice(0, limit);
    for (const c of shown) {
      if (focusMode && !ball.has(c.other)) grown.add(c.other);
      treeNodes.add(c.other);
      treeEdges.add(c.eid);
      queue.push(c.other);
    }
    if (cands.length > limit) {
      pending.push({ parentId: n, direction: dir, hidden: cands.slice(limit).map((c) => c.other) });
    }
  };

  const run = (start: string) => {
    if (!treeNodes.has(start)) treeNodes.add(start);
    queue = [start];
    for (let i = 0; i < queue.length; i++) {
      const n = queue[i];
      if (focusMode || expDown.has(n)) expand(n, "downstream");
      if (focusMode || expUp.has(n)) expand(n, "upstream");
    }
  };
  run(rootId);
  if (focusMode && !treeNodes.has(focusNodeId!)) run(focusNodeId!);

  // ---- force path nodes/edges visible ----
  if (pathActive) {
    let changed = true;
    while (changed) {
      changed = false;
      for (const eid of pathEdgeList) {
        const e = edges[eid];
        if (treeNodes.has(e.source) && !treeNodes.has(e.target)) {
          treeNodes.add(e.target);
          treeEdges.add(eid);
          changed = true;
        } else if (treeNodes.has(e.target) && !treeNodes.has(e.source)) {
          treeNodes.add(e.source);
          treeEdges.add(eid);
          changed = true;
        }
      }
    }
    for (const id of pathNodes) treeNodes.add(id);
  }

  // ---- secondary edges ----
  const visibleNodeIds = sorted(treeNodes);
  const secondary: string[] = [];
  const allEdgesVisible = new Set<string>(treeEdges);
  for (const n of visibleNodeIds) {
    for (const eid of out(n)) {
      if (treeEdges.has(eid)) continue;
      const e = edges[eid];
      if (!treeNodes.has(e.target)) continue;
      if (!edgeOk(eid) && !pathEdges.has(eid)) continue;
      if (focusMode && !pathActive && (!inner(e.source) || !inner(e.target))) continue;
      secondary.push(eid);
      allEdgesVisible.add(eid);
    }
  }
  secondary.sort(cmp);

  // ---- buckets ----
  const buckets: CollapsedBucket[] = [];
  for (const p of pending) {
    const hidden = sorted(p.hidden.filter((id) => !treeNodes.has(id)));
    if (!hidden.length) continue;
    buckets.push({
      id: `${p.parentId}|${p.direction}`,
      parentId: p.parentId,
      direction: p.direction,
      hiddenNodeIds: hidden,
      count: hidden.length,
    });
  }
  buckets.sort((a, b) => cmp(a.id, b.id));

  // ---- highlights ----
  let highlightedNodeIds: string[] = [];
  let highlightedEdgeIds: string[] = [];
  if (pathActive) {
    highlightedNodeIds = sorted(pathNodes);
    highlightedEdgeIds = pathEdgeList;
  } else if (focusMode) {
    highlightedNodeIds = visibleNodeIds.filter(inner);
    highlightedEdgeIds = sorted(allEdgesVisible).filter((eid) => {
      const e: CallEdge = edges[eid];
      return inner(e.source) && inner(e.target);
    });
  }

  // ---- layer dimming ----
  const visibleEdgeIds = sorted(treeEdges);
  let dimmedNodeIds: string[] = [];
  let dimmedEdgeIds: string[] = [];
  if (dimmedLayers) {
    dimmedNodeIds = visibleNodeIds.filter((id) => dimmedLayers.has(nodeLayer(id)));
    dimmedEdgeIds = sorted(allEdgesVisible).filter((eid) => dimmedLayers.has(layerOfEdge(edges[eid])));
  }

  return {
    rootId,
    focusNodeId,
    visibleNodeIds,
    visibleEdgeIds,
    secondaryEdgeIds: secondary,
    collapsedBuckets: buckets,
    highlightedNodeIds,
    highlightedEdgeIds,
    dimmedNodeIds,
    dimmedEdgeIds,
  };
}

function computePaths(
  graph: CallGraph,
  from: string,
  to: string,
  mode: "shortest" | "all",
  nodesOut: Set<string>,
  edgesOut: Set<string>,
): void {
  const edges = graph.edgesById;
  const outE = (id: string) => sortedCopy(graph.outgoingById[id]);
  if (from === to) {
    nodesOut.add(from);
    return;
  }
  if (mode === "shortest") {
    const parent = new Map<string, string>(); // node -> edge id used to reach it
    const seen = new Set<string>([from]);
    const q = [from];
    for (let i = 0; i < q.length && !seen.has(to); i++) {
      for (const eid of outE(q[i])) {
        const e = edges[eid];
        if (!e || seen.has(e.target) || !graph.nodesById[e.target]) continue;
        seen.add(e.target);
        parent.set(e.target, eid);
        q.push(e.target);
      }
    }
    if (!seen.has(to)) return;
    let cur = to;
    nodesOut.add(cur);
    while (cur !== from) {
      const eid = parent.get(cur)!;
      edgesOut.add(eid);
      cur = edges[eid].source;
      nodesOut.add(cur);
    }
    return;
  }
  // all simple paths, pruned by distance-to-target; capped by count and depth
  const dist = new Map<string, number>([[to, 0]]);
  const rq = [to];
  for (let i = 0; i < rq.length; i++) {
    const d = dist.get(rq[i])!;
    for (const eid of sortedCopy(graph.incomingById[rq[i]])) {
      const e = edges[eid];
      if (!e || dist.has(e.source)) continue;
      dist.set(e.source, d + 1);
      rq.push(e.source);
    }
  }
  if (!dist.has(from)) return;
  let found = 0;
  const onPath = new Set<string>([from]);
  const nodeStack: string[] = [from];
  const edgeStack: string[] = [];
  const dfs = (n: string) => {
    if (found >= MAX_PATHS) return;
    for (const eid of outE(n)) {
      if (found >= MAX_PATHS) return;
      const e = edges[eid];
      if (!e || onPath.has(e.target)) continue;
      const dt = dist.get(e.target);
      if (dt === undefined || edgeStack.length + 1 + dt > MAX_PATH_DEPTH) continue;
      edgeStack.push(eid);
      nodeStack.push(e.target);
      if (e.target === to) {
        found++;
        for (const x of nodeStack) nodesOut.add(x);
        for (const x of edgeStack) edgesOut.add(x);
      } else {
        onPath.add(e.target);
        dfs(e.target);
        onPath.delete(e.target);
      }
      edgeStack.pop();
      nodeStack.pop();
    }
  };
  dfs(from);
}
