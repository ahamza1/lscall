/** Deterministic column layouts for the service overview and the service-level focus. Pure; no DOM access. */
import type { OverviewGraph, OverviewNode, ServiceFocus } from "../../core/overview.js";
import type { Box } from "./layout.js";

/** Card heights: category line over the name; port chips add a row (or two) plus bottom breathing room. */
export const CARD_H = 56;
const CHIP_PAD = 8;
const CHIP_ROW = 22;
const MIN_W = 240;
const MAX_W = 520;
const COL_GAP = 150;
const LABEL_PX = 5.4; // approx width per char of the 10px edge labels
const ROW_GAP = 12;
const BAND_H = 34;
const HEAD_H = 22;

export interface OverviewLayout {
  nodes: Record<string, Box>;
  bands: { column: number; label: string; x: number; w: number }[];
  headings: { x: number; y: number; w: number; text: string }[];
  bounds: Box;
  cardW: number;
}

/** Card width that fits the longest ORIGINAL name (no truncation): 44px glyph gutter + ~7.6px/char + the in/out counters. */
export function cardWidth(nodes: readonly OverviewNode[]): number {
  let longest = 0;
  for (const n of nodes) if (n.label.length > longest) longest = n.label.length;
  return Math.max(MIN_W, Math.min(MAX_W, Math.ceil(16 + longest * 7.8 + 104)));
}

/** The port/self-call chips a card shows, in order: [text, word]. Shared by the renderer and the height. */
export function cardChips(n: OverviewNode): [string, string][] {
  const out: [string, string][] = [];
  if (n.ports.grpc) out.push(["gRPC " + n.ports.grpc, "gRPC"]);
  if (n.ports.http) out.push(["HTTP " + n.ports.http, "HTTP"]);
  if (n.ports.graphql) out.push(["GraphQL " + n.ports.graphql, "GraphQL"]);
  if (n.ports.trpc) out.push(["tRPC " + n.ports.trpc, "tRPC"]);
  if (n.ports.mcp) out.push(["MCP " + n.ports.mcp, "MCP"]);
  if (n.ports.handlers) out.push(["handlers " + n.ports.handlers, "handlers"]);
  if (n.ports.db) out.push(["DB " + n.ports.db, "DB"]);
  if (n.selfCalls) out.push(["\u21bb " + n.selfCalls, "self"]);
  return out;
}
export const chipWidth = (text: string) => Math.round(text.length * 6.2 + 14);
/** Warning pill text and width (0 when the card has no warnings). It sits bottom-right, so chip rows stop short of it. */
export const warnText = (n: OverviewNode) => "\u26a0 " + n.warnings;
export const warnWidth = (n: OverviewNode) => (n.warnings ? Math.round(warnText(n).length * 6.4 + 14) : 0);
/** Right edge available to chips on a card of width w. */
export const chipLimit = (n: OverviewNode, w: number) => w - 16 - (n.warnings ? warnWidth(n) + 6 : 0);

/** Rows of chips a card of width w needs (0 when it has none). */
export function chipRows(n: OverviewNode, w: number): number {
  const chips = cardChips(n);
  if (!chips.length) return 0;
  let rows = 1;
  let x = 16;
  for (const [t] of chips) {
    const cw = chipWidth(t);
    if (x + cw > chipLimit(n, w) && x > 16) {
      rows++;
      x = 16;
    }
    x += cw + 5;
  }
  return rows;
}
export const cardHeight = (n: OverviewNode, w: number) => {
  const r = chipRows(n, w);
  return CARD_H + (r ? r * CHIP_ROW + CHIP_PAD : 0);
};

function bandLabel(ns: OverviewNode[], col: number): string {
  if (ns.length && ns.every((n) => n.unresolved)) return "Unresolved";
  const kinds = new Set(ns.map((n) => n.kind));
  if (kinds.size === 1 && kinds.has("service")) return col === 0 ? "Entry" : "Services \u00b7 hop " + col;
  if (ns.every((n) => n.group === "Data" || n.group === "Messaging")) return "Brokers & data";
  if (ns.every((n) => n.group !== "Apps" && n.group !== "Data" && n.group !== "Messaging")) return "External & telemetry";
  return "Services";
}

interface Link {
  source: string;
  target: string;
}

/** Crossings between two adjacent columns for the given orders (edges in either direction). */
function crossings(a: string[], b: string[], links: Link[]): number {
  const pa = new Map(a.map((id, i) => [id, i]));
  const pb = new Map(b.map((id, i) => [id, i]));
  const segs: [number, number][] = [];
  for (const l of links) {
    if (pa.has(l.source) && pb.has(l.target)) segs.push([pa.get(l.source)!, pb.get(l.target)!]);
    else if (pa.has(l.target) && pb.has(l.source)) segs.push([pa.get(l.target)!, pb.get(l.source)!]);
  }
  let n = 0;
  for (let i = 0; i < segs.length; i++) for (let j = i + 1; j < segs.length; j++) if ((segs[i][0] - segs[j][0]) * (segs[i][1] - segs[j][1]) < 0) n++;
  return n;
}

/**
 * Order cards inside each column to cut edge crossings (barycenter sweeps, best of several kept).
 * Cards stay grouped by category in GROUP order (the incoming order); only the order inside a category changes.
 * Deterministic: ties keep the incoming order.
 */
function orderColumns(cols: OverviewNode[][], links: Link[]): OverviewNode[][] {
  const colOf = new Map<string, number>();
  cols.forEach((c, i) => c.forEach((n) => colOf.set(n.id, i)));
  const nbr = new Map<string, string[]>();
  for (const l of links) {
    if (l.source === l.target || !colOf.has(l.source) || !colOf.has(l.target)) continue;
    if (colOf.get(l.source) === colOf.get(l.target)) continue;
    (nbr.get(l.source) || (nbr.set(l.source, []), nbr.get(l.source)!)).push(l.target);
    (nbr.get(l.target) || (nbr.set(l.target, []), nbr.get(l.target)!)).push(l.source);
  }
  let order = cols.map((c) => c.slice());
  const total = (o: OverviewNode[][]) => {
    let n = 0;
    for (let i = 0; i + 1 < o.length; i++) n += crossings(o[i].map((x) => x.id), o[i + 1].map((x) => x.id), links);
    return n;
  };
  let best = order.map((c) => c.slice());
  let bestN = total(best);
  const sweep = (ci: number, from: (c: number) => boolean) => {
    const pos = new Map<string, number>();
    order.forEach((c, i) => c.forEach((n, j) => pos.set(n.id, (j + 0.5) / c.length)));
    const col = order[ci];
    const bary = new Map<string, number>();
    col.forEach((n, j) => {
      const ys = (nbr.get(n.id) || []).filter((o) => from(colOf.get(o)!)).map((o) => pos.get(o)!);
      bary.set(n.id, ys.length ? ys.reduce((a, b) => a + b, 0) / ys.length : (j + 0.5) / col.length);
    });
    const idx = new Map(col.map((n, j) => [n.id, j]));
    const gi = new Map<string, number>();
    col.forEach((n) => gi.has(n.group) || gi.set(n.group, gi.size));
    order[ci] = col.slice().sort((a, b) => gi.get(a.group)! - gi.get(b.group)! || bary.get(a.id)! - bary.get(b.id)! || idx.get(a.id)! - idx.get(b.id)!);
  };
  for (let it = 0; it < 6 && bestN > 0; it++) {
    if (it % 2 === 0) for (let ci = 1; ci < order.length; ci++) sweep(ci, (c) => c < ci);
    else for (let ci = order.length - 2; ci >= 0; ci--) sweep(ci, (c) => c > ci);
    const n = total(order);
    if (n < bestN) {
      bestN = n;
      best = order.map((c) => c.slice());
    }
  }
  return best;
}

/** A run of cards that moves as one: a whole category block (with its heading) in focus, or one card in the overview. */
interface Block {
  col: number;
  ids: string[];
  offs: number[]; // centre of each card relative to the block top
  h: number;
  head?: string;
  y: number; // block top
}

/**
 * Least-squares placement of ordered blocks at their wanted tops without overlap (pool adjacent violators).
 * Order and minimum gaps are always kept.
 */
function packColumn(blocks: Block[], want: number[], gap: number): void {
  // With s_i = the stacked offset of block i, z_i = y_i - s_i must be non-decreasing: isotonic regression on want_i - s_i.
  const s: number[] = [];
  let acc = 0;
  for (const b of blocks) {
    s.push(acc);
    acc += b.h + gap;
  }
  const pools: { first: number; last: number; sum: number; n: number }[] = [];
  blocks.forEach((_b, i) => {
    pools.push({ first: i, last: i, sum: want[i] - s[i], n: 1 });
    while (pools.length > 1 && pools[pools.length - 2].sum / pools[pools.length - 2].n > pools[pools.length - 1].sum / pools[pools.length - 1].n) {
      const q = pools.pop()!;
      const p = pools[pools.length - 1];
      p.sum += q.sum;
      p.n += q.n;
      p.last = q.last;
    }
  });
  for (const p of pools) for (let i = p.first; i <= p.last; i++) blocks[i].y = p.sum / p.n + s[i];
}

function place(columns: { label: string; nodes: OverviewNode[] }[], cardW: number, headings: boolean, colGap: number, links: Link[]): OverviewLayout {
  const out: OverviewLayout = { nodes: {}, bands: [], headings: [], bounds: { x: 0, y: 0, w: 1, h: 1 }, cardW };
  const ordered = orderColumns(
    columns.map((c) => c.nodes),
    links,
  );
  const GROUP_GAP = headings ? ROW_GAP + 14 : ROW_GAP;
  // blocks per column
  const cols: Block[][] = ordered.map((ns, ci) => {
    const bl: Block[] = [];
    if (headings) {
      for (const n of ns) {
        let b = bl[bl.length - 1];
        if (!b || b.head !== n.group) {
          b = { col: ci, ids: [], offs: [], h: HEAD_H, head: n.group, y: 0 };
          bl.push(b);
        } else b.h += ROW_GAP;
        const ch = cardHeight(n, cardW);
        b.ids.push(n.id);
        b.offs.push(b.h + ch / 2);
        b.h += ch;
      }
    } else for (const n of ns) bl.push({ col: ci, ids: [n.id], offs: [cardHeight(n, cardW) / 2], h: cardHeight(n, cardW), y: 0 });
    // A one-card category needs no heading: the card's own category line already names it.
    for (const b of bl)
      if (b.head && b.ids.length === 1) {
        b.head = undefined;
        b.h -= HEAD_H;
        b.offs[0] -= HEAD_H;
      }
    return bl;
  });
  const colH = (bl: Block[]) => bl.reduce((a, b) => a + b.h, 0) + Math.max(0, bl.length - 1) * GROUP_GAP;
  const tallest = Math.max(1, ...cols.map(colH));
  // start centred, like before
  for (const bl of cols) {
    let y = (tallest - colH(bl)) / 2;
    for (const b of bl) {
      b.y = y;
      y += b.h + GROUP_GAP;
    }
  }
  const centre = new Map<string, number>();
  const blockOf = new Map<string, { b: Block; i: number }>();
  for (const bl of cols) for (const b of bl) b.ids.forEach((id, i) => blockOf.set(id, { b, i }));
  const refresh = () => {
    for (const bl of cols) for (const b of bl) b.ids.forEach((id, i) => centre.set(id, b.y + b.offs[i]));
  };
  const nbr = new Map<string, string[]>();
  for (const l of links) {
    if (l.source === l.target || !blockOf.has(l.source) || !blockOf.has(l.target)) continue;
    if (blockOf.get(l.source)!.b.col === blockOf.get(l.target)!.b.col) continue;
    (nbr.get(l.source) || (nbr.set(l.source, []), nbr.get(l.source)!)).push(l.target);
    (nbr.get(l.target) || (nbr.set(l.target, []), nbr.get(l.target)!)).push(l.source);
  }
  // Pull each block towards the mean height of its cards' neighbours, so edges run as flat as order allows.
  const relax = (ci: number) => {
    refresh();
    const bl = cols[ci];
    const want = bl.map((b) => {
      let sum = 0;
      let n = 0;
      b.ids.forEach((id, i) => {
        for (const o of nbr.get(id) || []) {
          sum += centre.get(o)! - b.offs[i];
          n++;
        }
      });
      return n ? sum / n : b.y;
    });
    packColumn(bl, want, GROUP_GAP);
  };
  // the widest column anchors the picture; others settle around it, then everyone settles together
  let anchor = 0;
  cols.forEach((bl, i) => {
    if (colH(bl) > colH(cols[anchor])) anchor = i;
  });
  for (let it = 0; it < 4; it++) {
    for (let ci = anchor + 1; ci < cols.length; ci++) relax(ci);
    for (let ci = anchor - 1; ci >= 0; ci--) relax(ci);
    for (let ci = 0; ci < cols.length; ci++) if (it > 0 || ci !== anchor) relax(ci);
  }
  // normalise to a top of BAND_H and write the boxes
  let minY = Infinity;
  let maxY = -Infinity;
  for (const bl of cols) for (const b of bl) {
    minY = Math.min(minY, b.y);
    maxY = Math.max(maxY, b.y + b.h);
  }
  if (!isFinite(minY)) {
    minY = 0;
    maxY = 1;
  }
  const byId = new Map<string, OverviewNode>();
  for (const ns of ordered) for (const n of ns) byId.set(n.id, n);
  cols.forEach((bl, ci) => {
    const x = ci * (cardW + colGap);
    for (const b of bl) {
      const top = BAND_H + b.y - minY;
      if (b.head) out.headings.push({ x, y: top + 14, w: cardW, text: b.head + " " + b.ids.length });
      b.ids.forEach((id, i) => {
        const n = byId.get(id)!;
        const ch = cardHeight(n, cardW);
        out.nodes[id] = { x, y: top + b.offs[i] - ch / 2, w: cardW, h: ch };
      });
    }
    out.bands.push({ column: ci, label: columns[ci].label, x, w: cardW });
  });
  const W = Math.max(1, columns.length * cardW + Math.max(0, columns.length - 1) * colGap);
  out.bounds = { x: 0, y: 0, w: W, h: BAND_H + maxY - minY };
  return out;
}

export function layoutOverview(ov: OverviewGraph): OverviewLayout {
  const byCol: OverviewNode[][] = [];
  for (const n of ov.nodes) (byCol[n.column] ??= []).push(n);
  const cols = byCol.map((ns, i) => ({ label: bandLabel(ns || [], i), nodes: ns || [] }));
  return place(cols, cardWidth(ov.nodes), false, COL_GAP, ov.edges);
}

/** callmap-style ego layout: callers left (farthest first), the focus in the middle, callees right; grouped by category. */
export function layoutFocus(sf: ServiceFocus): OverviewLayout {
  const hops = Array.from(new Set(sf.nodes.map((n) => sf.hop[n.id]))).sort((a, b) => a - b);
  const cols = hops.map((h) => ({
    label: h === 0 ? "Focus" : h < 0 ? (h === -1 ? "Callers" : "Callers \u00b7 hop " + -h) : h === 1 ? "Callees" : "Callees \u00b7 hop " + h,
    nodes: sf.nodes.filter((n) => sf.hop[n.id] === h),
  }));
  // Edge chips read `first-op +N`; widen the gap so the longest original name fits between two cards.
  let longest = 0;
  for (const e of sf.edges) longest = Math.max(longest, e.ops.length ? e.ops[0].length + (e.ops.length > 1 ? 4 : 0) : e.label.length);
  return place(cols, cardWidth(sf.nodes), true, Math.min(460, Math.max(COL_GAP, Math.ceil(longest * LABEL_PX + 48))), sf.edges);
}
