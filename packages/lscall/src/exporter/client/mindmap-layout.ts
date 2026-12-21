/**
 * Deterministic radial-tree layout for the project mindmap (callmap-style): the project in the middle,
 * category pills as trunks, one leaf card per service or target as branches. Pure; no DOM access.
 *
 * The right side carries what the project is made of (Clients, Apps, Telemetry); the left side carries what it
 * depends on (services & APIs, data, messaging, SaaS, cloud, unresolved). Order inside a group is the projection's
 * own (column, then id), so the same graph always lays out the same way.
 */
import type { OverviewNode } from "../../core/overview.js";
import { GROUP_ORDER } from "../../core/overview.js";
import type { Box } from "./layout.js";

export const MM_CENTER_W = 240;
export const MM_CENTER_H = 68;
export const MM_LEAF_H = 58;
export const MM_GROUP_H = 34;
const LEAF_GAP = 8;
const GROUP_GAP = 30;
const TRUNK_GAP = 46;
const BRANCH_GAP = 64;
const MIN_LEAF_W = 240;
const MAX_LEAF_W = 460;

export const RIGHT_GROUPS: readonly string[] = ["Clients", "Apps", "Telemetry"];

export interface MindmapGroup {
  key: string;
  label: string;
  side: "left" | "right";
  box: Box;
  count: number;
  collapsed: boolean;
  leaves: string[]; // card ids, in drawing order (empty when collapsed)
  /** Layer of the first member: drives the accent colour of the trunk and pill. */
  layer: OverviewNode["layer"];
}

export interface MindmapLink {
  /** "trunk" runs centre -> group pill, "branch" runs pill -> leaf. */
  kind: "trunk" | "branch";
  group: string;
  target: string; // group key (trunk) or card id (branch)
  d: string;
  layer: OverviewNode["layer"];
}

export interface MindmapLayout {
  center: Box;
  groups: MindmapGroup[];
  leaves: Record<string, Box>;
  links: MindmapLink[];
  bounds: Box;
  leafW: number;
}

/** Leaf width that fits the longest ORIGINAL name (never truncated) plus the in/out counters. */
export function mindmapLeafWidth(nodes: readonly OverviewNode[]): number {
  let longest = 0;
  for (const n of nodes) if (n.label.length > longest) longest = n.label.length;
  return Math.max(MIN_LEAF_W, Math.min(MAX_LEAF_W, Math.ceil(30 + longest * 7.8 + 96)));
}

/** Pill width for a group heading (uppercase label + count). */
export const mindmapGroupWidth = (label: string, count: number) => Math.round(Math.max(150, 34 + label.length * 7.6 + String(count).length * 8 + 14));

const curve = (x1: number, y1: number, x2: number, y2: number) => {
  const mx = (x1 + x2) / 2;
  const f = (v: number) => String(Math.round(v * 10) / 10);
  return "M" + f(x1) + " " + f(y1) + "C" + f(mx) + " " + f(y1) + " " + f(mx) + " " + f(y2) + " " + f(x2) + " " + f(y2);
};

export function layoutMindmap(nodes: readonly OverviewNode[], collapsed: ReadonlySet<string> = new Set()): MindmapLayout {
  const leafW = mindmapLeafWidth(nodes);
  const byGroup = new Map<string, OverviewNode[]>();
  for (const n of nodes) (byGroup.get(n.group) || (byGroup.set(n.group, []), byGroup.get(n.group)!)).push(n);
  const keys = Array.from(byGroup.keys()).sort((a, b) => {
    const ia = GROUP_ORDER.indexOf(a);
    const ib = GROUP_ORDER.indexOf(b);
    return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib) || (a < b ? -1 : a > b ? 1 : 0);
  });
  const center: Box = { x: -MM_CENTER_W / 2, y: -MM_CENTER_H / 2, w: MM_CENTER_W, h: MM_CENTER_H };
  const groups: MindmapGroup[] = [];
  const leaves: Record<string, Box> = {};
  const links: MindmapLink[] = [];

  for (const side of ["right", "left"] as const) {
    const mine = keys.filter((k) => (RIGHT_GROUPS.indexOf(k) >= 0) === (side === "right"));
    const sign = side === "right" ? 1 : -1;
    // vertical extent of every group, then centre the whole side on the project
    const heights = mine.map((k) => (collapsed.has(k) ? MM_GROUP_H : byGroup.get(k)!.length * MM_LEAF_H + (byGroup.get(k)!.length - 1) * LEAF_GAP));
    const total = heights.reduce((a, b) => a + b, 0) + Math.max(0, mine.length - 1) * GROUP_GAP;
    let y = -total / 2;
    const trunkX = sign * (MM_CENTER_W / 2);
    mine.forEach((k, gi) => {
      const members = byGroup.get(k)!;
      const isCollapsed = collapsed.has(k);
      const h = heights[gi];
      const gw = mindmapGroupWidth(k, members.length);
      const gx0 = sign * (MM_CENTER_W / 2 + TRUNK_GAP);
      const gBox: Box = { x: side === "right" ? gx0 : gx0 - gw, y: y + h / 2 - MM_GROUP_H / 2, w: gw, h: MM_GROUP_H };
      const layer = members[0].layer;
      groups.push({ key: k, label: k, side, box: gBox, count: members.length, collapsed: isCollapsed, leaves: isCollapsed ? [] : members.map((m) => m.id), layer });
      links.push({
        kind: "trunk",
        group: k,
        target: k,
        d: curve(trunkX, 0, side === "right" ? gBox.x : gBox.x + gBox.w, gBox.y + gBox.h / 2),
        layer,
      });
      if (!isCollapsed) {
        const lx = side === "right" ? gBox.x + gBox.w + BRANCH_GAP : gBox.x - BRANCH_GAP - leafW;
        members.forEach((m, i) => {
          const box: Box = { x: lx, y: y + i * (MM_LEAF_H + LEAF_GAP), w: leafW, h: MM_LEAF_H };
          leaves[m.id] = box;
          links.push({
            kind: "branch",
            group: k,
            target: m.id,
            d: curve(side === "right" ? gBox.x + gBox.w : gBox.x, gBox.y + gBox.h / 2, side === "right" ? box.x : box.x + box.w, box.y + box.h / 2),
            layer: m.layer,
          });
        });
      }
      y += h + GROUP_GAP;
    });
  }

  let x0 = center.x;
  let y0 = center.y;
  let x1 = center.x + center.w;
  let y1 = center.y + center.h;
  const grow = (b: Box) => {
    x0 = Math.min(x0, b.x);
    y0 = Math.min(y0, b.y);
    x1 = Math.max(x1, b.x + b.w);
    y1 = Math.max(y1, b.y + b.h);
  };
  for (const g of groups) grow(g.box);
  for (const id of Object.keys(leaves)) grow(leaves[id]);
  return { center, groups, leaves, links, bounds: { x: x0, y: y0, w: x1 - x0, h: y1 - y0 }, leafW };
}
