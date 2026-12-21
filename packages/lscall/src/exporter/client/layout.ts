/** Deterministic left-to-right tree layout of a ProjectedGraph. Pure; no DOM access. */
import type { CallGraph, CollapsedBucket, ProjectedGraph } from "../../core/types.js";

export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}
export interface LayoutResult {
  nodes: Record<string, Box>;
  buckets: Record<string, Box>;
  bounds: Box;
}
export interface LayoutOpts {
  compact: boolean;
  /** Minimum node width; lets the renderer fit full (untruncated) names. */
  minWidth?: number;
  /** node ids to leave out (isolate mode) */
  hidden?: Set<string>;
}

interface TNode {
  key: string; // node id or bucket id
  bucket: boolean;
  col: number;
  kids: TNode[];
  band: number;
  top: number;
  y: number;
}

function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function dims(compact: boolean) {
  return compact
    ? { w: 176, h: 38, rowGap: 6, colGap: 70, forestGap: 24 }
    : { w: 220, h: 54, rowGap: 10, colGap: 120, forestGap: 32 };
}

export function layoutGraph(graph: CallGraph, proj: ProjectedGraph, opts: LayoutOpts): LayoutResult {
  const D = dims(opts.compact);
  if (opts.minWidth && opts.minWidth > D.w) D.w = opts.minWidth;
  const hidden = opts.hidden ?? new Set<string>();
  const vis = new Set<string>();
  for (const id of proj.visibleNodeIds) if (!hidden.has(id) && graph.nodesById[id]) vis.add(id);

  // adjacency over solid tree edges; dir=+1 means "downstream" (one column to the right)
  const adj = new Map<string, { other: string; dir: number }[]>();
  const push = (a: string, o: { other: string; dir: number }) => {
    const l = adj.get(a);
    if (l) l.push(o);
    else adj.set(a, [o]);
  };
  for (const eid of proj.visibleEdgeIds) {
    const e = graph.edgesById[eid];
    if (!e || !vis.has(e.source) || !vis.has(e.target) || e.source === e.target) continue;
    push(e.source, { other: e.target, dir: 1 });
    push(e.target, { other: e.source, dir: -1 });
  }
  for (const l of adj.values()) l.sort((a, b) => cmp(a.other, b.other));

  const bucketsByParent = new Map<string, CollapsedBucket[]>();
  for (const b of proj.collapsedBuckets) {
    if (!vis.has(b.parentId)) continue;
    const l = bucketsByParent.get(b.parentId);
    if (l) l.push(b);
    else bucketsByParent.set(b.parentId, [b]);
  }

  const seen = new Set<string>();
  const roots: string[] = [];
  const order = Array.from(vis).sort(cmp);
  if (vis.has(proj.rootId)) roots.push(proj.rootId);
  for (const id of order) if (id !== proj.rootId) roots.push(id);

  const all: TNode[] = [];
  const buildTree = (rootKey: string): TNode => {
    const root: TNode = { key: rootKey, bucket: false, col: 0, kids: [], band: 0, top: 0, y: 0 };
    seen.add(rootKey);
    const queue = [root];
    for (let i = 0; i < queue.length; i++) {
      const t = queue[i];
      all.push(t);
      for (const a of adj.get(t.key) ?? []) {
        if (seen.has(a.other)) continue;
        seen.add(a.other);
        const k: TNode = { key: a.other, bucket: false, col: t.col + a.dir, kids: [], band: 0, top: 0, y: 0 };
        t.kids.push(k);
        queue.push(k);
      }
      for (const b of bucketsByParent.get(t.key) ?? []) {
        const k: TNode = { key: b.id, bucket: true, col: t.col + (b.direction === "downstream" ? 1 : -1), kids: [], band: 0, top: 0, y: 0 };
        t.kids.push(k);
        all.push(k);
      }
    }
    return root;
  };

  const measure = (t: TNode) => {
    // children grouped by side so upstream and downstream stacks are centered independently
    let up = 0;
    let down = 0;
    let nu = 0;
    let nd = 0;
    for (const k of t.kids) {
      measure(k);
      if (k.col < t.col) {
        up += k.band;
        nu++;
      } else {
        down += k.band;
        nd++;
      }
    }
    up += Math.max(0, nu - 1) * D.rowGap;
    down += Math.max(0, nd - 1) * D.rowGap;
    t.band = Math.max(D.h, up, down);
  };
  const place = (t: TNode, top: number) => {
    t.top = top;
    t.y = top + t.band / 2;
    for (const side of [-1, 1]) {
      const ks = t.kids.filter((k) => (k.col < t.col ? -1 : 1) === side);
      if (!ks.length) continue;
      let total = (ks.length - 1) * D.rowGap;
      for (const k of ks) total += k.band;
      let cur = top + (t.band - total) / 2;
      for (const k of ks) {
        place(k, cur);
        cur += k.band + D.rowGap;
      }
    }
  };

  let cursor = 0;
  for (const id of roots) {
    if (seen.has(id)) continue;
    const t = buildTree(id);
    measure(t);
    place(t, cursor);
    cursor += t.band + D.forestGap;
  }

  // Resolve overlaps within a column (deterministic): push down.
  const byCol = new Map<number, TNode[]>();
  for (const t of all) {
    const l = byCol.get(t.col);
    if (l) l.push(t);
    else byCol.set(t.col, [t]);
  }
  const bh = (t: TNode) => (t.bucket ? Math.min(D.h, 30) : D.h);
  for (const l of byCol.values()) {
    l.sort((a, b) => a.y - b.y || cmp(a.key, b.key));
    let minY = -Infinity;
    for (const t of l) {
      const top = t.y - bh(t) / 2;
      if (top < minY) t.y += minY - top;
      minY = t.y + bh(t) / 2 + D.rowGap;
    }
  }

  const res: LayoutResult = { nodes: {}, buckets: {}, bounds: { x: 0, y: 0, w: 1, h: 1 } };
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (const t of all) {
    const h = bh(t);
    const w = t.bucket ? D.w * 0.7 : D.w;
    const box: Box = { x: t.col * (D.w + D.colGap) + (t.bucket ? (D.w - w) / 2 : 0), y: t.y - h / 2, w, h };
    if (t.bucket) res.buckets[t.key] = box;
    else res.nodes[t.key] = box;
    x0 = Math.min(x0, box.x);
    y0 = Math.min(y0, box.y);
    x1 = Math.max(x1, box.x + box.w);
    y1 = Math.max(y1, box.y + box.h);
  }
  if (all.length) res.bounds = { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
  return res;
}
