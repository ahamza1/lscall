/**
 * Diff Focus projection (Phase 3, M5). Pure, no DOM: bundled into the browser client and unit-tested.
 *
 * The diff neighbourhood is every changed (added/removed/modified) or blastRadius node/edge, plus the
 * endpoints of such edges. In Diff Focus the whole neighbourhood is shown as a spanning forest (no
 * expansion state, no buckets), so disconnected changes and removed elements are all visible at once.
 * Kind/confidence/search filters and hidden layers still apply to *unchanged* blast-radius nodes;
 * changed nodes are always shown.
 */
import type { CallEdge, CallGraph, CallNode, Layer, MindMapState, ProjectedGraph } from "../../core/types.js";
import { edgeLayer, layerOfId } from "../../core/canonical.js";

function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function isChanged(x: CallNode | CallEdge | undefined): boolean {
  return !!x && !!x.diffStatus && x.diffStatus !== "unchanged";
}

export function inDiffNeighbourhood(x: CallNode | CallEdge | undefined): boolean {
  return !!x && (isChanged(x) || x.blastRadius === true);
}

/** Sorted node and edge ids of the diff neighbourhood. */
export function diffNeighbourhood(graph: CallGraph): { nodeIds: string[]; edgeIds: string[] } {
  const nodes = new Set<string>();
  const edgeIds: string[] = [];
  for (const id of Object.keys(graph.nodesById).sort(cmp)) if (inDiffNeighbourhood(graph.nodesById[id])) nodes.add(id);
  for (const id of Object.keys(graph.edgesById).sort(cmp)) {
    const e = graph.edgesById[id];
    if (!inDiffNeighbourhood(e)) continue;
    edgeIds.push(id);
    if (graph.nodesById[e.source]) nodes.add(e.source);
    if (graph.nodesById[e.target]) nodes.add(e.target);
  }
  return { nodeIds: Array.from(nodes).sort(cmp), edgeIds };
}

export function projectDiffFocus(graph: CallGraph, state: MindMapState): ProjectedGraph {
  const nodes = graph.nodesById;
  const edges = graph.edgesById;
  const nb = diffNeighbourhood(graph);
  const f = state.filters || {};
  const kinds = f.kinds && f.kinds.length ? new Set<string>(f.kinds) : null;
  const confs = f.confidence && f.confidence.length ? new Set<string>(f.confidence) : null;
  const services = f.services && f.services.length ? new Set<string>(f.services) : null;
  const search = f.search ? f.search.toLowerCase() : "";
  const hiddenLayers = new Set<Layer>(state.hiddenLayers || []);
  const dimmedLayers = new Set<Layer>(state.dimmedLayers || []);
  const nodeLayer = (id: string): Layer => (nodes[id] && nodes[id].layer) || layerOfId(id);
  const layerOfEdge = (e: CallEdge): Layer => e.layer || edgeLayer(nodeLayer(e.source), nodeLayer(e.target));

  const nodeOk = (id: string): boolean => {
    const n = nodes[id];
    if (!n) return false;
    if (isChanged(n)) return true;
    if (hiddenLayers.has(nodeLayer(id))) return false;
    if (kinds && !kinds.has(n.kind)) return false;
    if (confs && !confs.has(n.confidence)) return false;
    if (services && !services.has(n.service)) return false;
    if (search && n.label.toLowerCase().indexOf(search) < 0 && id.toLowerCase().indexOf(search) < 0) return false;
    return true;
  };
  const vis = new Set<string>(nb.nodeIds.filter(nodeOk));
  const visEdges = nb.edgeIds.filter((id) => {
    const e = edges[id];
    if (!vis.has(e.source) || !vis.has(e.target)) return false;
    return isChanged(e) || !confs || confs.has(e.confidence);
  });

  // Spanning forest: roots are the state root (if visible), then nodes without visible incoming
  // edges, then everything else; BFS over undirected visible edges in sorted order.
  const adj = new Map<string, { eid: string; other: string }[]>();
  const hasIncoming = new Set<string>();
  for (const eid of visEdges) {
    const e = edges[eid];
    if (e.source === e.target) continue;
    hasIncoming.add(e.target);
    (adj.get(e.source) || adj.set(e.source, []).get(e.source)!).push({ eid, other: e.target });
    (adj.get(e.target) || adj.set(e.target, []).get(e.target)!).push({ eid, other: e.source });
  }
  for (const l of adj.values()) l.sort((a, b) => cmp(a.eid, b.eid));
  const ordered = Array.from(vis).sort(cmp);
  const starts: string[] = [];
  if (vis.has(state.rootId)) starts.push(state.rootId);
  for (const id of ordered) if (!hasIncoming.has(id)) starts.push(id);
  for (const id of ordered) starts.push(id);

  const seen = new Set<string>();
  const tree = new Set<string>();
  let firstRoot: string | null = null;
  for (const s of starts) {
    if (seen.has(s)) continue;
    if (firstRoot === null) firstRoot = s;
    seen.add(s);
    const queue = [s];
    for (let i = 0; i < queue.length; i++) {
      for (const a of adj.get(queue[i]) || []) {
        if (seen.has(a.other)) continue;
        seen.add(a.other);
        tree.add(a.eid);
        queue.push(a.other);
      }
    }
  }
  const visibleNodeIds = ordered;
  const visibleEdgeIds = visEdges.filter((id) => tree.has(id));
  const secondaryEdgeIds = visEdges.filter((id) => !tree.has(id));
  return {
    rootId: firstRoot ?? state.rootId,
    focusNodeId: null,
    visibleNodeIds,
    visibleEdgeIds,
    secondaryEdgeIds,
    collapsedBuckets: [],
    highlightedNodeIds: [],
    highlightedEdgeIds: [],
    dimmedNodeIds: dimmedLayers.size ? visibleNodeIds.filter((id) => dimmedLayers.has(nodeLayer(id))) : [],
    dimmedEdgeIds: dimmedLayers.size ? visEdges.filter((id) => dimmedLayers.has(layerOfEdge(edges[id]))) : [],
  };
}
