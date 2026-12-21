/**
 * Mind-map state reducer. PURE and dependency-free: it is bundled into the browser client unchanged.
 * No node: imports, no Date/Math.random, no reliance on object/Set iteration order.
 */
import type {
  Confidence,
  DimMode,
  Layer,
  LayoutMode,
  MindMapEvent,
  MindMapFilters,
  MindMapState,
  MindMapView,
  NodeKind,
  ViewMode,
} from "./types.js";
import { DEFAULT_HIDDEN_LAYERS, LAYERS } from "./types.js";

const HISTORY_CAP = 100;
const DEFAULT_BUDGET = 6;
const DEFAULT_RADIUS = 2;
const MAX_BUDGET = 100;

const NODE_KINDS: readonly string[] = [
  "client",
  "route",
  "handler",
  "service",
  "queue",
  "datastore",
  "external_api",
  "table",
  "cloud_resource",
  "telemetry",
  "graphql_op",
  "rpc",
];
const CONFIDENCES: readonly string[] = ["exact", "inferred", "dynamic"];

function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function sortedUnique(xs: readonly string[]): string[] {
  const out = Array.from(new Set(xs));
  out.sort(cmp);
  return out;
}

function isLayer(x: unknown): x is Layer {
  return typeof x === "string" && (LAYERS as readonly string[]).indexOf(x) >= 0;
}

/** Sorted, valid, de-duplicated hidden/dimmed lists; a layer in both stays hidden. */
function normalizeLayers(hidden: readonly string[], dimmed: readonly string[]): { hiddenLayers: Layer[]; dimmedLayers: Layer[] } {
  const h = sortedUnique(hidden.filter(isLayer)) as Layer[];
  const d = (sortedUnique(dimmed.filter(isLayer)) as Layer[]).filter((l) => h.indexOf(l) < 0);
  return { hiddenLayers: h, dimmedLayers: d };
}

const DEFAULT_HIDDEN_KEY = sortedUnique(DEFAULT_HIDDEN_LAYERS).join(",");

export function initialMindMapState(rootId: string, overrides: Partial<MindMapView> & { breadcrumbs?: string[] } = {}): MindMapState {
  const view: MindMapView = {
    rootId,
    selectedNodeId: null,
    expandedDownstream: [rootId],
    expandedUpstream: [],
    unpackedBuckets: [],
    branchBudget: DEFAULT_BUDGET,
    focus: null,
    pathFocus: null,
    layout: "tree",
    filters: {},
    viewMode: "graph",
    ...overrides,
    ...normalizeLayers(overrides.hiddenLayers ?? DEFAULT_HIDDEN_LAYERS, overrides.dimmedLayers ?? []),
  };
  view.rootId = overrides.rootId ?? rootId;
  const given = (overrides as { breadcrumbs?: string[] }).breadcrumbs;
  delete (view as unknown as { breadcrumbs?: string[] }).breadcrumbs;
  const crumbs = view.focus ? (given && given.length && given[given.length - 1] === view.focus.nodeId ? given.slice() : [view.focus.nodeId]) : [];
  return {
    ...view,
    hoveredNodeId: null,
    breadcrumbs: crumbs,
    ...(homeOf(view) ? { homeMode: homeOf(view) } : {}),
    history: { past: [], future: [] },
  };
}

export function viewOf(s: MindMapView): MindMapView {
  return {
    rootId: s.rootId,
    selectedNodeId: s.selectedNodeId,
    expandedDownstream: s.expandedDownstream,
    expandedUpstream: s.expandedUpstream,
    unpackedBuckets: s.unpackedBuckets,
    branchBudget: s.branchBudget,
    focus: s.focus,
    pathFocus: s.pathFocus,
    layout: s.layout,
    filters: s.filters,
    viewMode: s.viewMode,
    hiddenLayers: s.hiddenLayers,
    dimmedLayers: s.dimmedLayers,
  };
}

function viewKey(v: MindMapView): string {
  return JSON.stringify(viewOf(v));
}

function clampRadius(r: number): 1 | 2 | 3 {
  const n = Math.round(Number.isFinite(r) ? r : DEFAULT_RADIUS);
  return (n < 1 ? 1 : n > 3 ? 3 : n) as 1 | 2 | 3;
}

function clampBudget(b: number): number {
  const n = Math.round(Number.isFinite(b) ? b : DEFAULT_BUDGET);
  return n < 1 ? 1 : n > MAX_BUDGET ? MAX_BUDGET : n;
}

function normalizeFilters(f: MindMapFilters): MindMapFilters {
  const out: MindMapFilters = {};
  if (f.kinds && f.kinds.length) out.kinds = sortedUnique(f.kinds) as NodeKind[];
  if (f.confidence && f.confidence.length) out.confidence = sortedUnique(f.confidence) as Confidence[];
  if (f.services && f.services.length) out.services = sortedUnique(f.services);
  if (f.search && f.search.length) out.search = f.search;
  return out;
}

function toggle(list: string[], id: string): string[] {
  return list.indexOf(id) >= 0 ? list.filter((x) => x !== id) : sortedUnique(list.concat(id));
}

function withHistory(state: MindMapState, next: MindMapView, breadcrumbs: string[], hovered = state.hoveredNodeId): MindMapState {
  if (viewKey(next) === viewKey(state) && breadcrumbs.join("\u0000") === state.breadcrumbs.join("\u0000")) return state;
  let past = state.history.past.concat(viewOf(state));
  if (past.length > HISTORY_CAP) past = past.slice(past.length - HISTORY_CAP);
  return { ...next, hoveredNodeId: hovered, breadcrumbs, history: { past, future: [] } };
}

function breadcrumbsFor(view: MindMapView, current: string[]): string[] {
  if (!view.focus) return [];
  const top = current.length ? current[current.length - 1] : undefined;
  return top === view.focus.nodeId ? current : [view.focus.nodeId];
}

/** The top-level view a state is at (Mindmap, or Flow with no focus), else undefined. */
function homeOf(s: Pick<MindMapView, "viewMode" | "focus">): "mindmap" | "flow" | undefined {
  return s.viewMode === "mindmap" ? "mindmap" : s.viewMode === "flow" && !s.focus ? "flow" : undefined;
}

/** Remembers which home view (Mindmap or whole-estate Flow) a Focus was entered from, so leaving Focus returns there. */
export function mindMapReducer(state: MindMapState, event: MindMapEvent): MindMapState {
  const next = reduce(state, event);
  if (next === state) return state;
  const home = homeOf(state) ?? state.homeMode;
  return home && next.homeMode !== home ? { ...next, homeMode: home } : next;
}

function reduce(state: MindMapState, event: MindMapEvent): MindMapState {
  const v = viewOf(state);
  switch (event.type) {
    case "HOVER_NODE":
      return state.hoveredNodeId === event.nodeId ? state : { ...state, hoveredNodeId: event.nodeId };
    case "SELECT_NODE":
      return state.selectedNodeId === event.nodeId ? state : { ...state, selectedNodeId: event.nodeId };
    case "SET_ROOT": {
      if (event.nodeId === state.rootId && !state.focus && !state.pathFocus && state.viewMode === "graph") return state;
      const next: MindMapView = {
        ...v,
        viewMode: "graph",
        rootId: event.nodeId,
        expandedDownstream: [event.nodeId],
        expandedUpstream: [],
        unpackedBuckets: [],
        focus: null,
        pathFocus: null,
      };
      return withHistory(state, next, []);
    }
    case "TOGGLE_EXPAND": {
      const next =
        event.direction === "downstream"
          ? { ...v, expandedDownstream: toggle(v.expandedDownstream, event.nodeId) }
          : { ...v, expandedUpstream: toggle(v.expandedUpstream, event.nodeId) };
      return withHistory(state, next, state.breadcrumbs);
    }
    case "UNPACK_BUCKET": {
      if (v.unpackedBuckets.indexOf(event.bucketId) >= 0) return state;
      return withHistory(state, { ...v, unpackedBuckets: sortedUnique(v.unpackedBuckets.concat(event.bucketId)) }, state.breadcrumbs);
    }
    case "SET_BRANCH_BUDGET":
      return withHistory(state, { ...v, branchBudget: clampBudget(event.budget) }, state.breadcrumbs);
    case "ENTER_FOCUS": {
      const radius = clampRadius(event.radius ?? DEFAULT_RADIUS);
      const dim: DimMode = event.dim ?? "semantic";
      // Revisiting a node on the trail cuts back to it instead of growing the trail.
      const at = state.breadcrumbs.indexOf(event.nodeId);
      const crumbs = event.trail === "reset" ? [event.nodeId] : at >= 0 ? state.breadcrumbs.slice(0, at + 1) : state.breadcrumbs.concat(event.nodeId);
      const viewMode: ViewMode = v.viewMode === "graph" ? "graph" : "flow";
      return withHistory(state, { ...v, viewMode, focus: { nodeId: event.nodeId, radius, dim } }, crumbs);
    }
    case "SET_FOCUS_RADIUS": {
      if (!v.focus) return state;
      return withHistory(state, { ...v, focus: { ...v.focus, radius: clampRadius(event.radius) } }, state.breadcrumbs);
    }
    case "EXIT_FOCUS": {
      if (!v.focus) return state;
      const crumbs = state.breadcrumbs.slice(0, -1);
      const prev = crumbs.length ? crumbs[crumbs.length - 1] : undefined;
      const focus = prev === undefined ? null : { ...v.focus, nodeId: prev };
      // Leaving the last service-level focus returns to where Focus was entered from (default: the mindmap, the landing view).
      const back = focus === null && v.viewMode === "flow";
      return withHistory(state, { ...v, focus, viewMode: back ? state.homeMode ?? "mindmap" : v.viewMode }, crumbs);
    }
    case "GOTO_CRUMB": {
      if (!v.focus || event.index < 0 || event.index >= state.breadcrumbs.length - 1) return state;
      const crumbs = state.breadcrumbs.slice(0, event.index + 1);
      return withHistory(state, { ...v, focus: { ...v.focus, nodeId: crumbs[crumbs.length - 1] } }, crumbs);
    }
    case "SET_PATH_FOCUS":
      return withHistory(state, { ...v, pathFocus: event.pathFocus, viewMode: event.pathFocus ? "graph" : v.viewMode }, state.breadcrumbs);
    case "SET_VIEW_MODE": {
      if (event.mode !== "mindmap" && event.mode !== "flow" && event.mode !== "graph") return state;
      if (event.mode === "flow") {
        // Flow from Endpoints keeps the focus (the caller converts node ids to card ids first); from anywhere else
        // Flow means the whole estate, so asking for it while focused widens the scope.
        if (v.viewMode === "graph") return withHistory(state, { ...v, viewMode: "flow" }, state.breadcrumbs);
        if (v.viewMode === "flow" && !v.focus) return state;
        return withHistory(state, { ...v, viewMode: "flow", focus: null }, []);
      }
      if (event.mode === v.viewMode) return state;
      return withHistory(state, { ...v, viewMode: event.mode }, state.breadcrumbs);
    }
    case "SET_LAYOUT":
      return withHistory(state, { ...v, layout: event.layout as LayoutMode }, state.breadcrumbs);
    case "UPDATE_FILTERS": {
      const merged: MindMapFilters = { ...v.filters };
      const patch = event.filters as Record<string, unknown>;
      for (const k of Object.keys(patch)) {
        if (patch[k] === undefined) delete (merged as Record<string, unknown>)[k];
        else (merged as Record<string, unknown>)[k] = patch[k];
      }
      return withHistory(state, { ...v, filters: normalizeFilters(merged) }, state.breadcrumbs);
    }
    case "SET_LAYER_MODE": {
      if (!isLayer(event.layer)) return state;
      const l = event.layer;
      const hidden = (v.hiddenLayers ?? []).filter((x) => x !== l);
      const dimmed = (v.dimmedLayers ?? []).filter((x) => x !== l);
      if (event.mode === "hide") hidden.push(l);
      else if (event.mode === "dim") dimmed.push(l);
      return withHistory(state, { ...v, ...normalizeLayers(hidden, dimmed) }, state.breadcrumbs);
    }
    case "UNDO": {
      const past = state.history.past;
      if (!past.length) return state;
      const prev = past[past.length - 1];
      const future = [viewOf(state)].concat(state.history.future);
      return {
        ...prev,
        hoveredNodeId: state.hoveredNodeId,
        breadcrumbs: breadcrumbsFor(prev, state.breadcrumbs),
        history: { past: past.slice(0, -1), future: future.slice(0, HISTORY_CAP) },
      };
    }
    case "REDO": {
      const future = state.history.future;
      if (!future.length) return state;
      const nxt = future[0];
      const past = state.history.past.concat(viewOf(state));
      return {
        ...nxt,
        hoveredNodeId: state.hoveredNodeId,
        breadcrumbs: breadcrumbsFor(nxt, state.breadcrumbs),
        history: { past: past.length > HISTORY_CAP ? past.slice(past.length - HISTORY_CAP) : past, future: future.slice(1) },
      };
    }
    default:
      return state;
  }
}

/* ---------------------------- URL-hash serialization ---------------------------- */

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

function utf8Bytes(s: string): number[] {
  const enc = encodeURIComponent(s);
  const out: number[] = [];
  for (let i = 0; i < enc.length; i++) {
    if (enc[i] === "%") {
      out.push(parseInt(enc.substr(i + 1, 2), 16));
      i += 2;
    } else out.push(enc.charCodeAt(i));
  }
  return out;
}

function bytesToString(bytes: number[]): string | null {
  let pct = "";
  for (const b of bytes) pct += "%" + (b < 16 ? "0" : "") + b.toString(16);
  try {
    return decodeURIComponent(pct);
  } catch {
    return null;
  }
}

function b64urlEncode(bytes: number[]): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const n = (bytes[i] << 16) | ((bytes[i + 1] ?? 0) << 8) | (bytes[i + 2] ?? 0);
    out += B64[(n >> 18) & 63] + B64[(n >> 12) & 63];
    if (i + 1 < bytes.length) out += B64[(n >> 6) & 63];
    if (i + 2 < bytes.length) out += B64[n & 63];
  }
  return out;
}

function b64urlDecode(s: string): number[] | null {
  if (s.length % 4 === 1) return null;
  const out: number[] = [];
  let acc = 0;
  let bits = 0;
  for (let i = 0; i < s.length; i++) {
    const c = B64.indexOf(s[i]);
    if (c < 0) return null;
    acc = (acc << 6) | c;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out.push((acc >> bits) & 255);
      acc &= (1 << bits) - 1;
    }
  }
  return out;
}

/** Compact payload: defaults/empties omitted. Excludes hover, breadcrumbs and history. */
export function serializeView(state: MindMapView): string {
  const p: Record<string, unknown> = { v: 1, r: state.rootId };
  if (state.selectedNodeId) p.s = state.selectedNodeId;
  if (state.expandedDownstream.length) p.d = state.expandedDownstream;
  if (state.expandedUpstream.length) p.u = state.expandedUpstream;
  if (state.unpackedBuckets.length) p.b = state.unpackedBuckets;
  if (state.branchBudget !== DEFAULT_BUDGET) p.n = state.branchBudget;
  if (state.focus) p.f = [state.focus.nodeId, state.focus.radius, state.focus.dim];
  if (state.pathFocus) p.p = [state.pathFocus.from, state.pathFocus.to, state.pathFocus.mode];
  if (state.layout !== "tree") p.l = state.layout;
  // o: 1 = flow (whole estate), 2 = flow around a focus, 3 = mindmap; omitted = node-level graph.
  if (state.viewMode === "mindmap") p.o = 3;
  else if (state.viewMode === "flow") p.o = state.focus ? 2 : 1;
  const crumbs = (state as Partial<MindMapState>).breadcrumbs;
  if (crumbs && crumbs.length > 1) p.c = crumbs;
  const f = normalizeFilters(state.filters);
  if (Object.keys(f).length) p.q = f;
  const layers = normalizeLayers(state.hiddenLayers ?? DEFAULT_HIDDEN_LAYERS, state.dimmedLayers ?? []);
  if (layers.hiddenLayers.join(",") !== DEFAULT_HIDDEN_KEY) p.h = layers.hiddenLayers;
  if (layers.dimmedLayers.length) p.m = layers.dimmedLayers;
  return b64urlEncode(utf8Bytes(JSON.stringify(p)));
}

function strArr(x: unknown): string[] | null {
  if (x === undefined) return [];
  if (!Array.isArray(x)) return null;
  for (const e of x) if (typeof e !== "string") return null;
  return sortedUnique(x as string[]);
}

export function deserializeView(str: string): (MindMapView & { breadcrumbs?: string[] }) | null {
  try {
    if (typeof str !== "string" || !str) return null;
    const bytes = b64urlDecode(str);
    if (!bytes) return null;
    const json = bytesToString(bytes);
    if (json === null) return null;
    const p = JSON.parse(json) as Record<string, unknown> | null;
    if (!p || typeof p !== "object" || Array.isArray(p) || p.v !== 1) return null;
    if (typeof p.r !== "string" || !p.r) return null;
    const d = strArr(p.d);
    const u = strArr(p.u);
    const b = strArr(p.b);
    if (!d || !u || !b) return null;
    if (p.s !== undefined && typeof p.s !== "string") return null;
    let budget = DEFAULT_BUDGET;
    if (p.n !== undefined) {
      if (typeof p.n !== "number" || !Number.isFinite(p.n)) return null;
      budget = clampBudget(p.n);
    }
    let focus: MindMapView["focus"] = null;
    if (p.f !== undefined) {
      const f = p.f as unknown[];
      if (!Array.isArray(f) || typeof f[0] !== "string" || typeof f[1] !== "number") return null;
      if (f[2] !== "semantic" && f[2] !== "isolate") return null;
      focus = { nodeId: f[0], radius: clampRadius(f[1]), dim: f[2] };
    }
    let pathFocus: MindMapView["pathFocus"] = null;
    if (p.p !== undefined) {
      const q = p.p as unknown[];
      if (!Array.isArray(q) || typeof q[0] !== "string" || typeof q[1] !== "string") return null;
      if (q[2] !== "shortest" && q[2] !== "all") return null;
      pathFocus = { from: q[0], to: q[1], mode: q[2] };
    }
    let layout: LayoutMode = "tree";
    if (p.l !== undefined) {
      if (p.l !== "tree" && p.l !== "compact") return null;
      layout = p.l;
    }
    let viewMode: ViewMode = "graph";
    if (p.o !== undefined) {
      if (p.o !== 1 && p.o !== 2 && p.o !== 3) return null;
      viewMode = p.o === 3 ? "mindmap" : "flow";
      if (p.o === 2 && !focus) return null;
      if (p.o === 1) focus = null;
    }
    let breadcrumbs: string[] | undefined;
    if (p.c !== undefined) {
      if (!Array.isArray(p.c) || p.c.some((x) => typeof x !== "string")) return null;
      breadcrumbs = p.c as string[];
      if (p.o === 1) breadcrumbs = undefined;
    }
    const filters: MindMapFilters = {};
    if (p.q !== undefined) {
      const q = p.q as Record<string, unknown> | null;
      if (!q || typeof q !== "object" || Array.isArray(q)) return null;
      const kinds = strArr(q.kinds);
      const conf = strArr(q.confidence);
      const services = strArr(q.services);
      if (!kinds || !conf || !services) return null;
      if (kinds.some((k) => NODE_KINDS.indexOf(k) < 0) || conf.some((c) => CONFIDENCES.indexOf(c) < 0)) return null;
      if (q.search !== undefined && typeof q.search !== "string") return null;
      if (kinds.length) filters.kinds = kinds as NodeKind[];
      if (conf.length) filters.confidence = conf as Confidence[];
      if (services.length) filters.services = services;
      if (q.search) filters.search = q.search as string;
    }
    // Layer keys are optional (pre-M5 hashes omit them -> defaults). Unknown names reject the payload.
    const hl = p.h === undefined ? DEFAULT_HIDDEN_LAYERS.slice() : strArr(p.h);
    const ml = strArr(p.m);
    if (!hl || !ml || hl.some((x) => !isLayer(x)) || ml.some((x) => !isLayer(x))) return null;
    return {
      rootId: p.r,
      selectedNodeId: (p.s as string | undefined) ?? null,
      expandedDownstream: d,
      expandedUpstream: u,
      unpackedBuckets: b,
      branchBudget: budget,
      focus,
      pathFocus,
      layout,
      filters,
      viewMode,
      ...(breadcrumbs ? { breadcrumbs } : {}),
      ...normalizeLayers(hl, ml),
    };
  } catch {
    return null;
  }
}
