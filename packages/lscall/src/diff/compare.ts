/**
 * Phase 3 (M5): base-vs-head graph diff.
 *
 * The result is a *union* graph: every node/edge of head plus the ones only present in base, each tagged
 * with a top-level `diffStatus`. Unchanged elements near a change get `blastRadius: true`.
 *
 * Decisions:
 *  - `modified` compares semantic fields only (node: kind, label, service, confidence, meta.method,
 *    meta.auth; edge: source, target, kind, confidence, ambiguityReason). Locations (line shifts), layer,
 *    resolvedFrom, rule, count, repos and groupKey are ignored, so a v1 graph diffs cleanly against v2.
 *  - Data: head's copy for added/modified/unchanged, base's copy for removed.
 *  - Blast radius: seeds are changed nodes plus both endpoints of every changed edge (distance 0). An
 *    undirected BFS over the union graph assigns distances up to `radius`. Unchanged nodes with
 *    distance <= radius and unchanged edges traversed by that BFS (one endpoint at distance < radius,
 *    the other <= radius) are marked. Changed elements themselves are never marked.
 *  - Deterministic: all iteration over sorted ids; contentDigest recomputed like stitch().
 */
import { computeDigest } from "../stitcher/stitch.js";
import type { CallEdge, CallGraph, CallNode, DiffMeta, DiffStatus } from "../core/types.js";

export interface DiffOptions {
  /** Blast radius in undirected hops from changed elements (default 1, min 0). */
  radius?: number;
}

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const has = (o: object, k: string) => Object.prototype.hasOwnProperty.call(o, k);
const STATUSES: DiffStatus[] = ["added", "modified", "removed", "unchanged"];
const EXTERNAL_PREFIXES = ["saas:", "cloud:", "external:"];

/** Semantic fingerprint of a node: the only fields that make it `modified`. */
export function nodeSignature(n: CallNode): string {
  return JSON.stringify([n.kind, n.label, n.service, n.confidence, n.meta?.method ?? null, n.meta?.auth ?? null]);
}

/** Semantic fingerprint of an edge: the only fields that make it `modified`. */
export function edgeSignature(e: CallEdge): string {
  return JSON.stringify([e.source, e.target, e.kind, e.confidence, e.ambiguityReason ?? null]);
}

function clone<T>(x: T): T {
  return JSON.parse(JSON.stringify(x)) as T;
}

function strip<T extends CallNode | CallEdge>(x: T): T {
  const c = clone(x);
  delete c.diffStatus;
  delete c.blastRadius;
  return c;
}

function emptyCounts(): Record<DiffStatus, number> {
  const r = {} as Record<DiffStatus, number>;
  for (const s of STATUSES) r[s] = 0;
  return r;
}

export function diffGraphs(base: CallGraph, head: CallGraph, opts: DiffOptions = {}): CallGraph {
  const radius = Math.max(0, Math.floor(opts.radius ?? 1));
  const nodes = new Map<string, CallNode>();
  const edges = new Map<string, CallEdge>();

  const nodeIds = [...new Set([...Object.keys(base.nodesById), ...Object.keys(head.nodesById)])].sort(cmp);
  for (const id of nodeIds) {
    const b = has(base.nodesById, id) ? base.nodesById[id] : undefined;
    const h = has(head.nodesById, id) ? head.nodesById[id] : undefined;
    const src = h ?? b!;
    const n = strip(src);
    n.diffStatus = !b ? "added" : !h ? "removed" : nodeSignature(b) === nodeSignature(h) ? "unchanged" : "modified";
    nodes.set(id, n);
  }

  const edgeIds = [...new Set([...Object.keys(base.edgesById), ...Object.keys(head.edgesById)])].sort(cmp);
  for (const id of edgeIds) {
    const b = has(base.edgesById, id) ? base.edgesById[id] : undefined;
    const h = has(head.edgesById, id) ? head.edgesById[id] : undefined;
    const e = strip(h ?? b!);
    e.diffStatus = !b ? "added" : !h ? "removed" : edgeSignature(b) === edgeSignature(h) ? "unchanged" : "modified";
    edges.set(id, e);
    // Malformed inputs: never drop an edge, add a placeholder endpoint (stitch() convention).
    for (const nid of [e.source, e.target]) {
      if (!nodes.has(nid)) {
        nodes.set(nid, { id: nid, kind: "service", label: nid, service: "unknown", confidence: "dynamic", locations: [], diffStatus: e.diffStatus });
      }
    }
  }

  const sortedNodeIds = [...nodes.keys()].sort(cmp);
  const nodesById: Record<string, CallNode> = {};
  for (const id of sortedNodeIds) nodesById[id] = nodes.get(id)!;
  const edgesById: Record<string, CallEdge> = {};
  for (const id of edgeIds) edgesById[id] = edges.get(id)!;

  const outgoingById: Record<string, string[]> = {};
  const incomingById: Record<string, string[]> = {};
  for (const id of sortedNodeIds) {
    outgoingById[id] = [];
    incomingById[id] = [];
  }
  for (const id of edgeIds) {
    const e = edgesById[id];
    outgoingById[e.source].push(id);
    incomingById[e.target].push(id);
  }

  // ---- blast radius ----
  const changed = (x: CallNode | CallEdge) => x.diffStatus !== "unchanged";
  const dist = new Map<string, number>();
  let frontier: string[] = [];
  const seed = (id: string) => {
    if (!dist.has(id)) {
      dist.set(id, 0);
      frontier.push(id);
    }
  };
  for (const id of sortedNodeIds) if (changed(nodesById[id])) seed(id);
  for (const id of edgeIds) {
    const e = edgesById[id];
    if (changed(e)) {
      seed(e.source);
      seed(e.target);
    }
  }
  frontier.sort(cmp);
  for (let d = 1; d <= radius && frontier.length; d++) {
    const next: string[] = [];
    for (const n of frontier) {
      for (const eid of [...outgoingById[n], ...incomingById[n]]) {
        const e = edgesById[eid];
        const other = e.source === n ? e.target : e.source;
        if (!dist.has(other)) {
          dist.set(other, d);
          next.push(other);
        }
      }
    }
    frontier = next.sort(cmp);
  }
  for (const id of sortedNodeIds) {
    const n = nodesById[id];
    if (!changed(n) && dist.has(id) && dist.get(id)! <= radius) n.blastRadius = true;
  }
  for (const id of edgeIds) {
    const e = edgesById[id];
    if (changed(e)) continue;
    const ds = dist.get(e.source);
    const dt = dist.get(e.target);
    if (ds !== undefined && dt !== undefined && Math.min(ds, dt) < radius) e.blastRadius = true;
  }

  // ---- summary ----
  const nodeCounts = emptyCounts();
  const edgeCounts = emptyCounts();
  const newExternalDependencies: string[] = [];
  const newDynamicEdges: string[] = [];
  for (const id of sortedNodeIds) {
    const n = nodesById[id];
    nodeCounts[n.diffStatus!]++;
    if (n.diffStatus === "added" && EXTERNAL_PREFIXES.some((p) => id.startsWith(p))) newExternalDependencies.push(id);
  }
  for (const id of edgeIds) {
    const e = edgesById[id];
    edgeCounts[e.diffStatus!]++;
    if ((e.diffStatus === "added" || e.diffStatus === "modified") && e.confidence === "dynamic") newDynamicEdges.push(id);
  }
  const diff: DiffMeta = {
    baseDigest: base.meta?.contentDigest ?? "",
    headDigest: head.meta?.contentDigest ?? "",
    radius,
    summary: { nodes: nodeCounts, edges: edgeCounts, newExternalDependencies, newDynamicEdges },
  };

  const meta = clone(head.meta);
  delete meta.diff;
  const graph: CallGraph = {
    meta: { ...meta, contentDigest: "", diff },
    nodesById,
    edgesById,
    outgoingById,
    incomingById,
  };
  graph.meta.contentDigest = computeDigest(graph);
  return graph;
}

/** One-paragraph human summary used by the CLI. */
export function formatDiffSummary(d: DiffMeta): string {
  const s = d.summary;
  const fmt = (c: Record<DiffStatus, number>) => `+${c.added} -${c.removed} ~${c.modified}`;
  const lines = [`edges ${fmt(s.edges)} (${s.edges.unchanged} unchanged), nodes ${fmt(s.nodes)} (${s.nodes.unchanged} unchanged), blast radius ${d.radius}`];
  lines.push(`new external dependencies: ${s.newExternalDependencies.length ? s.newExternalDependencies.join(", ") : "none"}`);
  lines.push(`new dynamic edges: ${s.newDynamicEdges.length ? s.newDynamicEdges.join(", ") : "none"}`);
  return lines.join("\n");
}
