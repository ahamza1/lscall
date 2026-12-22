/**
 * Browser client for the single-file report. Bundled by scripts/build-client.mjs together with
 * core/project.ts and core/reducer.ts (same code the unit tests exercise).
 * Rules: all data reaches the DOM through textContent / setAttribute / createElementNS only.
 */
import { edgeLayer, layerOfId, rpcProtocol } from "../../core/canonical.js";
import { projectGraph } from "../../core/project.js";
import { callStrip, defaultFocusId, displayName, groupIdOf, groupLabel, impactOf, opLabel, projectOverview, projectServiceFocus } from "../../core/overview.js";
import type { OverviewEdge, OverviewGraph, OverviewNode, ServiceFocus } from "../../core/overview.js";
import { deserializeView, initialMindMapState, mindMapReducer, serializeView, viewOf } from "../../core/reducer.js";
import type {
  CallEdge,
  CallGraph,
  CallNode,
  Confidence,
  Layer,
  MindMapEvent,
  MindMapState,
  NodeKind,
  ProjectedGraph,
  SourceLocation,
} from "../../core/types.js";
import { LAYERS } from "../../core/types.js";
import { layoutGraph } from "./layout.js";
import { diffNeighbourhood, inDiffNeighbourhood, isChanged, projectDiffFocus } from "./diff.js";
import type { LayoutResult } from "./layout.js";
import { layoutMindmap, MM_CENTER_H, MM_CENTER_W } from "./mindmap-layout.js";
import { cardChips, chipLimit, chipRows, chipWidth, layoutFocus, layoutOverview, warnText, warnWidth } from "./overview-layout.js";
import { createTransition, edgePath, motionAllowed } from "./transition.js";
import type { EdgeGeo, Scene } from "./transition.js";

const SVGNS = "http://www.w3.org/2000/svg";
const KINDS: NodeKind[] = [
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
const CONFS: Confidence[] = ["exact", "inferred", "dynamic"];
const GLYPH: Record<string, string> = {
  client: "C",
  route: "R",
  handler: "H",
  service: "S",
  queue: "Q",
  datastore: "D",
  external_api: "X",
  table: "T",
  cloud_resource: "K",
  telemetry: "M",
  graphql_op: "G",
  rpc: "P",
};
type LayerMode = "show" | "dim" | "hide";
const NEXT_MODE: Record<LayerMode, LayerMode> = { show: "dim", dim: "hide", hide: "show" };
const MODE_WORD: Record<LayerMode, string> = { show: "shown", dim: "dimmed", hide: "hidden" };
const HASH_PREFIX = "#lscall=";
const DIFF_PARAM = "&diff=";
const DIFF_WORD: Record<string, string> = { added: "added", removed: "removed", modified: "modified", unchanged: "unchanged" };

type Attrs = Record<string, string | number>;

function svg(tag: string, attrs: Attrs, parent?: Element, text?: string): SVGElement {
  const e = document.createElementNS(SVGNS, tag);
  for (const k of Object.keys(attrs)) e.setAttribute(k, String(attrs[k]));
  if (text !== undefined) e.textContent = text;
  if (parent) parent.appendChild(e);
  return e as SVGElement;
}

function h(tag: string, attrs: Attrs = {}, parent?: Element, text?: string): HTMLElement {
  const e = document.createElement(tag);
  for (const k of Object.keys(attrs)) e.setAttribute(k, String(attrs[k]));
  if (text !== undefined) e.textContent = text;
  if (parent) parent.appendChild(e);
  return e;
}

function $(id: string): HTMLElement {
  const e = document.getElementById(id);
  if (!e) throw new Error("lscall: missing element #" + id);
  return e;
}

function fmtLoc(l: SourceLocation): string {
  return (l.repo ? l.repo + ": " : "") + l.file + ":" + l.line + ":" + l.column;
}

function boot(): void {
  const dataEl = $("lscall-data");
  const payload = JSON.parse(dataEl.textContent || "{}") as { graph: CallGraph; state: MindMapState; diffFocus?: boolean; projectName?: string };
  const graph = payload.graph;
  const nodes = graph.nodesById;
  const edges = graph.edgesById;
  const has = (id: string) => Object.prototype.hasOwnProperty.call(nodes, id);
  // Graphs written before layers existed (schemaVersion 1) carry no layer fields: derive them.
  const nodeLayer = (id: string): Layer => (has(id) && nodes[id].layer) || layerOfId(id);
  const layerOfEdge = (e: CallEdge): Layer => e.layer || edgeLayer(nodeLayer(e.source), nodeLayer(e.target));

  let state: MindMapState = payload.state;
  // Diff mode (graph produced by `lscall diff`): client-only Diff Focus toggle, persisted in the URL hash.
  const isDiff = !!(graph.meta && graph.meta.diff);
  const diffNb = isDiff ? diffNeighbourhood(graph) : { nodeIds: [], edgeIds: [] };
  let diffFocus = isDiff && payload.diffFocus === true && diffNb.nodeIds.length > 0;
  let lastDim: "semantic" | "isolate" = state.focus ? state.focus.dim : "semantic";
  let selEdge: string | null = null;
  let selCard: string | null = null;
  let traceFrom: string | null = null;
  /** Mindmap groups the reader folded away (client-only, like zoom: not part of the shareable hash). */
  const mmCollapsed = new Set<string>();
  let ov: OverviewGraph = { nodes: [], edges: [], dimmedIds: [], columns: 0, warnings: 0 };
  const serviceMode = () => state.viewMode !== "graph";
  /** Edges currently drawn (id, endpoints) in either view: the adjacency used by hover highlighting. */
  let drawn: { id: string; s: string; t: string }[] = [];
  let proj: ProjectedGraph;
  let lay: LayoutResult = { nodes: {}, buckets: {}, bounds: { x: 0, y: 0, w: 1, h: 1 } };
  let lastKey = "";
  let tx = 0;
  let ty = 0;
  let k = 1;

  const canvas = $("canvas") as unknown as SVGSVGElement;
  const vp = svg("g", { id: "viewport" }, canvas) as SVGGElement;
  const gEdges = svg("g", { class: "edges" }, vp) as SVGGElement;
  const gNodes = svg("g", { class: "nodes" }, vp) as SVGGElement;
  const nodeEls = new Map<string, SVGElement>();
  const edgeEls = new Map<string, SVGElement[]>();
  /** geometry of every drawn edge, so a transition can re-draw it between two layouts */
  const edgeGeo = new Map<string, EdgeGeo>();
  const tr = createTransition({
    vp,
    layers: [gEdges, gNodes],
    size: () => viewSize(),
    setView: (v) => {
      tx = v.tx;
      ty = v.ty;
      k = v.k;
      applyTransform();
    },
  });
  const scene = (): Scene => ({ boxes: lay.nodes, edges: edgeGeo, view: { tx, ty, k }, focal: state.focus ? state.focus.nodeId : null });
  /** Re-render with the focus transition: unrelated elements fade, kept ones glide to the new layout. */
  function animated(redraw: () => void): void {
    const anim = motionAllowed() && lastKey !== "" && nodeEls.size > 0;
    if (anim) tr.capture(scene());
    redraw();
    if (anim) tr.play(scene());
  }
  const inspector = $("inspector");
  const status = $("status");

  /* ------------------------------ state plumbing ------------------------------ */
  function structKey(s: MindMapState): string {
    const v = viewOf(s);
    return JSON.stringify({ ...v, selectedNodeId: null, diffFocus });
  }

  function validState(s: MindMapState): boolean {
    return has(s.rootId) && (!s.focus || s.viewMode === "flow" || has(s.focus.nodeId));
  }

  function dispatch(ev: MindMapEvent): void {
    const prev = state;
    state = mindMapReducer(state, ev);
    if (state === prev) return;
    // Explicit navigation leaves Diff Focus so the requested view is actually shown.
    if (diffFocus && (ev.type === "ENTER_FOCUS" || ev.type === "SET_ROOT" || ev.type === "SET_PATH_FOCUS")) diffFocus = false;
    if (ev.type === "SELECT_NODE" && ev.nodeId !== null) selEdge = null;
    if (state.focus) lastDim = state.focus.dim;
    const key = structKey(state);
    if (key !== lastKey) {
      const prevFocus = prev.focus ? prev.focus.nodeId : null;
      const newFocus = state.focus ? state.focus.nodeId : null;
      animated(() => {
        render();
        if (state.viewMode !== prev.viewMode || (serviceMode() && newFocus !== prevFocus)) fit();
        else if (state.viewMode === "graph" && (newFocus !== prevFocus || state.rootId !== prev.rootId)) centerOn(newFocus ?? state.rootId);
      });
    }
    applySelection();
    updateChrome();
    syncHash();
  }

  function syncHash(): void {
    const h = HASH_PREFIX + serializeView(state) + (isDiff ? DIFF_PARAM + (diffFocus ? "1" : "0") : "");
    if (location.hash === h) return;
    try {
      history.replaceState(null, "", h);
    } catch (_e) {
      // Some engines refuse replaceState on file:// URLs; assigning the hash is harmless
      // (the resulting hashchange is a no-op because the state already matches).
      try {
        location.hash = h;
      } catch (_e2) {
        /* ignore */
      }
    }
  }

  function applyHash(): boolean {
    const hash = location.hash || "";
    if (hash.indexOf(HASH_PREFIX) !== 0) return false;
    let body = hash.slice(HASH_PREFIX.length);
    let nextDiff = diffFocus;
    const di = body.indexOf(DIFF_PARAM);
    if (di >= 0) {
      nextDiff = isDiff && body.slice(di + DIFF_PARAM.length) === "1" && diffNb.nodeIds.length > 0;
      body = body.slice(0, di);
    }
    const v = deserializeView(body);
    if (!v) return false;
    const next = initialMindMapState(v.rootId, v);
    if (!validState(next)) return false;
    if (serializeView(next) === serializeView(state) && nextDiff === diffFocus) return true;
    state = next;
    diffFocus = nextDiff;
    selEdge = null;
    if (state.focus) lastDim = state.focus.dim;
    animated(() => {
      lastKey = "";
      render();
    });
    applySelection();
    updateChrome();
    return true;
  }

  /* ------------------------------ rendering ------------------------------ */
  function render(): void {
    lastKey = structKey(state);
    if (state.viewMode === "mindmap") {
      renderMindmap();
      return;
    }
    if (serviceMode()) {
      renderOverview();
      return;
    }
    canvas.setAttribute("data-view", "graph");
    proj = diffFocus ? projectDiffFocus(graph, state) : projectGraph(graph, state);
    drawn = proj.visibleEdgeIds.concat(proj.secondaryEdgeIds).map((id) => ({ id, s: edges[id].source, t: edges[id].target }));
    const hl = new Set(proj.highlightedNodeIds);
    const hle = new Set(proj.highlightedEdgeIds);
    const ldimN = new Set(proj.dimmedNodeIds);
    const ldimE = new Set(proj.dimmedEdgeIds);
    const dimmable = hl.size > 0;
    const dimMode = state.focus ? state.focus.dim : lastDim;
    const isolate = dimmable && dimMode === "isolate";
    const hidden = new Set<string>();
    if (isolate) for (const id of proj.visibleNodeIds) if (!hl.has(id)) hidden.add(id);
    // what is on screen (or one "Show N more" away): a badge "+" must reveal something beyond this
    const visSet = new Set(proj.visibleNodeIds.filter((id) => !hidden.has(id)));
    for (const b of proj.collapsedBuckets) for (const x of b.hiddenNodeIds) visSet.add(x);
    // Full original names: size nodes to the longest visible label/sub-line instead of truncating.
    let needW = 0;
    for (const id of proj.visibleNodeIds) {
      const nn = nodes[id];
      needW = Math.max(needW, state.layout === "compact" ? 24 + displayName(nn).length * 7.8 + 16 : 16 + displayName(nn).length * 7.8 + 104, state.layout === "compact" ? 0 : 28 + (nn.kind.length + nn.service.length + 6) * 6.6 + 80);
    }
    lay = layoutGraph(graph, proj, { compact: state.layout === "compact", hidden, minWidth: Math.min(560, Math.ceil(needW)) });

    while (gEdges.firstChild) gEdges.removeChild(gEdges.firstChild);
    while (gNodes.firstChild) gNodes.removeChild(gNodes.firstChild);
    nodeEls.clear();
    edgeEls.clear();
    edgeGeo.clear();
    const compact = state.layout === "compact";
        // Diff classes: status + blast radius; outside Diff Focus, elements outside the neighbourhood are dimmed.
    const diffCls = (x: CallNode | CallEdge): string => {
      if (!isDiff) return "";
      const st = x.diffStatus || "unchanged";
      return " diff-" + st + (x.blastRadius ? " blast" : "") + (!diffFocus && !inDiffNeighbourhood(x) ? " diff-dim" : "");
    };
    const diffAria = (x: CallNode | CallEdge): string => (isDiff ? ", " + DIFF_WORD[x.diffStatus || "unchanged"] + (x.blastRadius ? ", blast radius" : "") : "");

    const hopOf = new Map<string, number>();
    if (state.pathFocus && proj.highlightedEdgeIds.length) for (const hp of callStrip(graph, state.pathFocus.from, proj.highlightedEdgeIds)) hopOf.set(hp.edgeId, hp.hop);
    const drawEdge = (eid: string, secondary: boolean) => {
      const e: CallEdge = edges[eid];
      const a = lay.nodes[e.source];
      const b = lay.nodes[e.target];
      if (!a || !b || e.source === e.target) return;
      const x1 = a.x + a.w;
      const y1 = a.y + a.h / 2;
      const x2 = b.x;
      const y2 = b.y + b.h / 2;
      const d = edgePath(x1, y1, x2, y2, true, 40);
      edgeGeo.set(eid, { s: e.source, t: e.target, x1, y1, x2, y2, fwd: true, minDx: 40 });
      const dim = dimmable && !hle.has(eid);
      const g = svg(
        "g",
        {
          class: "edge conf-" + e.confidence + (secondary ? " secondary" : " tree") + (dim ? " dim" : "") + (ldimE.has(eid) ? " ldim" : "") + diffCls(e),
          "data-edge": eid,
          tabindex: 0,
          role: "button",
          "aria-label": e.kind + " " + e.source + " to " + e.target + ", " + e.confidence + diffAria(e),
        },
        gEdges,
      );
      svg("path", { class: "hit", d }, g);
      svg("path", { class: "line", d, "marker-end": "url(#arrow)" }, g);
      const label = opLabel(e, nodes[e.source], nodes[e.target]) + (e.count && e.count > 1 ? " \u00d7" + e.count : "");
      svg("text", { class: "elabel", x: (x1 + x2) / 2, y: (y1 + y2) / 2 - 4, "text-anchor": "middle" }, g, label);
      const hop = hopOf.get(eid);
      if (hop !== undefined) {
        const hb = svg("g", { class: "hop", transform: "translate(" + (x1 + x2) / 2 + "," + (y1 + y2) / 2 + ")" }, g);
        svg("circle", { r: 10 }, hb);
        svg("text", { y: 4, "text-anchor": "middle" }, hb, String(hop));
      }
      svg("title", {}, g, e.kind + " (" + e.confidence + ")" + (secondary ? " - secondary link" : "") + (isDiff ? " - " + DIFF_WORD[e.diffStatus || "unchanged"] + (e.blastRadius ? ", blast radius" : "") : ""));
      edgeEls.set(eid, [g]);
    };
    for (const eid of proj.visibleEdgeIds) drawEdge(eid, false);
    for (const eid of proj.secondaryEdgeIds) drawEdge(eid, true);

    for (const id of proj.visibleNodeIds) {
      const box = lay.nodes[id];
      if (!box) continue;
      const n: CallNode = nodes[id];
      const dim = dimmable && !hl.has(id);
      const g = svg(
        "g",
        {
          class: "node kind-" + n.kind + " conf-" + n.confidence + " layer-" + nodeLayer(id) + (dim ? " dim" : "") + (ldimN.has(id) ? " ldim" : "") + (id === proj.rootId ? " root" : "") + (id === proj.focusNodeId ? " focal" : "") + diffCls(n),
          transform: "translate(" + box.x + "," + box.y + ")",
          "data-node": id,
          tabindex: 0,
          role: "button",
          "aria-label": displayName(n) + ", " + n.kind + ", " + n.service + ", " + n.confidence + ", " + nodeLayer(id) + " layer" + (ldimN.has(id) ? " (dimmed)" : "") + diffAria(n),
        },
        gNodes,
      );
      svg("title", {}, g, n.label + "\n" + id);
      svg("rect", { class: "card", width: box.w, height: box.h, rx: 8, ry: 8 }, g);
      if (compact) svg("circle", { class: "ldot layer-" + nodeLayer(id), cx: 14, cy: box.h / 2, r: 3.5 }, g);
      svg("text", { class: "label", x: compact ? 24 : 16, y: compact ? box.h / 2 + 4.5 : 39 }, g, displayName(n));
      if (!compact) {
        const ins = (graph.incomingById[id] || []).length;
        const outs = (graph.outgoingById[id] || []).length;
        ioCounts(g, box.w - 16, 39, ins, outs, "Called by " + plural(ins, "edge"), "Calls " + plural(outs, "edge"));
        const owner = n.service && n.service !== "unknown" && n.service.toLowerCase() !== displayName(n).toLowerCase() ? n.service : n.kind === "service" ? nodeLayer(id) : "";
        catLine(g, 16, 20, nodeLayer(id), ((n.kind === "rpc" ? RPC_PROTO[rpcProtocol(id)] : NODE_PROTO[n.kind] || kindWord(n.kind)) + (owner ? " \u00b7 " + owner : "")).toUpperCase());
        if (n.confidence !== "exact") svg("text", { class: "conftag conf-" + n.confidence, x: box.w - 16, y: 20, "text-anchor": "end" }, g, n.confidence);
      }
      if (isDiff && (isChanged(n) || n.blastRadius)) {
        const word = isChanged(n) ? (n.diffStatus === "added" ? "+ added" : n.diffStatus === "removed" ? "\u2212 removed" : "~ modified") : "blast";
        svg("text", { class: "dbadge", x: box.w - 8, y: compact ? 11 : 14, "text-anchor": "end" }, g, word);
      }
      if (!diffFocus) {
        for (const dir of ["downstream", "upstream"] as const) {
          const list = (dir === "downstream" ? graph.outgoingById[id] : graph.incomingById[id]) || [];
          if (!list.length) continue;
          const open = (dir === "downstream" ? state.expandedDownstream : state.expandedUpstream).indexOf(id) >= 0;
          // Around a focus a badge only appears when it does something: "+" if neighbours on that side are
          // hidden (and not in a hidden layer), "-" if the user grew that side.
          if (state.focus && !open) {
            const hidden = list.some((x) => {
              const o = dir === "downstream" ? edges[x].target : edges[x].source;
              return o !== id && !visSet.has(o) && layerMode(nodeLayer(o)) !== "hide";
            });
            if (!hidden) continue;
          }
          badge(g, id, dir, dir === "downstream" ? box.w + 1 : -1, box.h / 2, open);
        }
      }
      nodeEls.set(id, g);
    }

    for (const b of proj.collapsedBuckets) {
      const box = lay.buckets[b.id];
      if (!box) continue;
      const dim = dimmable && !hl.has(b.parentId);
      const g = svg(
        "g",
        {
          class: "bucket" + (dim ? " dim" : ""),
          transform: "translate(" + box.x + "," + box.y + ")",
          "data-bucket": b.id,
          tabindex: 0,
          role: "button",
          "aria-label": "Show " + b.count + " more " + b.direction,
        },
        gNodes,
      );
      svg("rect", { width: box.w, height: box.h, rx: 6, ry: 6 }, g);
      svg("text", { x: box.w / 2, y: box.h / 2 + 4, "text-anchor": "middle" }, g, "Show " + b.count + " more");
      const pn = lay.nodes[b.parentId];
      if (pn) {
        const down = b.direction === "downstream";
        const x1 = down ? pn.x + pn.w : pn.x;
        const x2 = down ? box.x : box.x + box.w;
        const y1 = pn.y + pn.h / 2;
        const y2 = box.y + box.h / 2;
        const mx = (x1 + x2) / 2;
        svg("path", { class: "bucketEdge", d: "M" + x1 + " " + y1 + " C" + mx + " " + y1 + " " + mx + " " + y2 + " " + x2 + " " + y2 }, gEdges);
      }
    }

    renderStrip(hopOf);
    const visCount = Object.keys(lay.nodes).length;
    status.textContent =
      (diffFocus ? "Diff Focus: " : "") +
      visCount + " nodes, " + (proj.visibleEdgeIds.length + proj.secondaryEdgeIds.length) + " edges visible" +
      (proj.collapsedBuckets.length ? ", " + proj.collapsedBuckets.length + " collapsed" : "") +
      " of " + Object.keys(nodes).length + " nodes";
    canvas.setAttribute("data-visible-nodes", String(visCount));
    if (isDiff) canvas.setAttribute("data-diff-focus", diffFocus ? "on" : "off");
    clearHover();
    applySearch();
  }


  /* ------------------------------ overview (service-collapsed) ------------------------------ */
  /** Edge chip text in focus: the first original operation name plus "+N" (operations are never nodes). */
  function opsLabel(e: OverviewEdge): string {
    if (!e.ops.length) return e.label;
    return e.ops[0] + (e.ops.length > 1 ? " +" + (e.ops.length - 1) : "");
  }

  function renderOverview(): void {
    ov = projectOverview(graph, viewOf(state));
    const sf: ServiceFocus | null = state.viewMode === "flow" && state.focus ? projectServiceFocus(ov, state.focus.nodeId, state.focus.radius) : null;
    const L = sf ? layoutFocus(sf) : layoutOverview(ov);
    const shownNodes = sf ? sf.nodes : ov.nodes;
    const shownEdges = sf ? sf.edges : ov.edges;
    lay = { nodes: L.nodes, buckets: {}, bounds: L.bounds };
    while (gEdges.firstChild) gEdges.removeChild(gEdges.firstChild);
    while (gNodes.firstChild) gNodes.removeChild(gNodes.firstChild);
    nodeEls.clear();
    edgeEls.clear();
    edgeGeo.clear();
    canvas.setAttribute("data-view", sf ? "focus" : "overview");
    // Hover adjacency uses every call between visible cards, including ones the ego ladder doesn't draw (e.g. a same-hop caller).
    const shownIds = new Set(shownNodes.map((n) => n.id));
    drawn = ov.edges.filter((e) => shownIds.has(e.source) && shownIds.has(e.target)).map((e) => ({ id: e.id, s: e.source, t: e.target }));
    const ldim = new Set(ov.dimmedIds);
    const byId = new Map<string, OverviewNode>();
    for (const n of shownNodes) byId.set(n.id, n);
    const dword = (st?: string) => (st && st !== "unchanged" ? " diff-" + st : "");
    const cw = L.cardW;

    // Column titles (ENTRY / SERVICES · HOP N / CALLERS / CALLEES …) are intentionally not drawn: the layout carries the meaning.
    for (const hd of L.headings) svg("text", { class: "grouphead", x: hd.x + 2, y: hd.y }, gNodes, hd.text);
    // Edges leave a card's right side and enter the next column's left side; an edge back to an earlier column leaves
    // the left side and enters the right one. Anchors on each side are spread and ordered by the far end's height,
    // so edges never share a point and do not cross at the card.
    type Dir = true | "back" | false;
    const dirOf = (e: OverviewEdge): Dir => {
      const a = L.nodes[e.source];
      const b = L.nodes[e.target];
      return b.x > a.x ? true : b.x < a.x ? "back" : false;
    };
    const sides = new Map<string, { e: OverviewEdge; far: string }[]>();
    const sideKey = (id: string, right: boolean) => id + (right ? "\u0000R" : "\u0000L");
    const addSide = (id: string, right: boolean, e: OverviewEdge, far: string) => {
      const k = sideKey(id, right);
      (sides.get(k) || (sides.set(k, []), sides.get(k)!)).push({ e, far });
    };
    for (const e of shownEdges) {
      if (!L.nodes[e.source] || !L.nodes[e.target]) continue;
      const d = dirOf(e);
      addSide(e.source, d !== "back", e, e.target);
      addSide(e.target, d === "back" || d === false, e, e.source);
    }
    const mid = (id: string) => L.nodes[id].y + L.nodes[id].h / 2;
    for (const l of sides.values()) l.sort((p, q) => mid(p.far) - mid(q.far) || (p.e.id < q.e.id ? -1 : p.e.id > q.e.id ? 1 : 0) || (p.far < q.far ? -1 : 1));
    const anchor = (id: string, right: boolean, e: OverviewEdge, far: string) => {
      const box = L.nodes[id];
      const list = sides.get(sideKey(id, right))!;
      const i = list.findIndex((x) => x.e === e && x.far === far);
      const span = Math.min(box.h - 20, 14 * (list.length - 1));
      return box.y + box.h / 2 - span / 2 + (list.length > 1 ? (span * i) / (list.length - 1) : 0);
    };
    const labels: { el: SVGElement; x: number; y: number; w: number; anchor: "start" | "end" }[] = [];
    for (const e of shownEdges) {
      const a = L.nodes[e.source];
      const b = L.nodes[e.target];
      if (!a || !b) continue;
      const fwd = dirOf(e);
      const x1 = fwd === "back" ? a.x : a.x + a.w;
      const y1 = anchor(e.source, fwd !== "back", e, e.target);
      const x2 = fwd === true ? b.x : b.x + b.w;
      const y2 = anchor(e.target, fwd !== true, e, e.source);
      const dx = Math.max(50, Math.abs(x2 - x1) / 2);
      const d = edgePath(x1, y1, x2, y2, fwd, 50);
      edgeGeo.set(e.id, { s: e.source, t: e.target, x1, y1, x2, y2, fwd, minDx: 50 });
      const w = 1.25 + Math.min(2.25, (Math.log(e.count) / Math.LN2) * 0.55);
      const text = opsLabel(e);
      const g = svg(
        "g",
        {
          class: "edge ovedge conf-" + e.confidence + (fwd === "back" ? " back" : "") + dword(e.diffStatus) + (ldim.has(e.source) || ldim.has(e.target) ? " ldim" : ""),
          "data-edge": e.id,
          tabindex: 0,
          role: "button",
          "aria-label": byId.get(e.source)!.label + " to " + byId.get(e.target)!.label + ": " + e.label + ", " + e.confidence + (e.ambiguity.length ? ", ambiguous" : ""),
        },
        gEdges,
      );
      svg("path", { class: "hit", d }, g);
      svg("path", { class: "line", d, "marker-end": "url(#arrow)", "stroke-width": w }, g);
      const lw = text.length * 5.6 + 8;
      if (fwd === true) {
        // Label at the less crowded end: fan-in (many callers into one card) labels sit by the callers, fan-out by the callees.
        const nearSource = (sides.get(sideKey(e.target, false)) || []).length > (sides.get(sideKey(e.source, true)) || []).length;
        if (nearSource) labels.push({ el: svg("text", { class: "elabel", x: x1 + 12, y: y1 - 6, "text-anchor": "start" }, g, text), x: x1 + 12, y: y1 - 6, w: lw, anchor: "start" });
        else labels.push({ el: svg("text", { class: "elabel", x: x2 - 12, y: y2 - 6, "text-anchor": "end" }, g, text), x: x2 - 12, y: y2 - 6, w: lw, anchor: "end" });
      } else if (fwd === "back") labels.push({ el: svg("text", { class: "elabel", x: x2 + 12, y: y2 - 6, "text-anchor": "start" }, g, text), x: x2 + 12, y: y2 - 6, w: lw, anchor: "start" });
      else labels.push({ el: svg("text", { class: "elabel", x: Math.max(x1, x2) + dx * 0.75 + 6, y: (y1 + y2) / 2 + 3, "text-anchor": "start" }, g, text), x: Math.max(x1, x2) + dx * 0.75 + 6, y: (y1 + y2) / 2 + 3, w: lw, anchor: "start" });
      svg("title", {}, g, e.label + " (" + e.confidence + ", " + e.count + " call site" + (e.count === 1 ? "" : "s") + ")" + (e.ops.length ? "\n" + e.ops.slice(0, 12).join("\n") + (e.ops.length > 12 ? "\n+" + (e.ops.length - 12) + " more" : "") : "") + (e.ambiguity.length ? "\n" + e.ambiguity.join("\n") : ""));
      edgeEls.set(e.id, [g]);
    }
    // Labels that would overlap are stepped apart vertically (top to bottom, deterministic).
    const LH = 12;
    const spanX = (l: (typeof labels)[number]) => (l.anchor === "start" ? [l.x, l.x + l.w] : [l.x - l.w, l.x]);
    labels.sort((p, q) => p.y - q.y || p.x - q.x);
    for (let i = 0; i < labels.length; i++) {
      const [a0, a1] = spanX(labels[i]);
      for (let moved = true, guard = 0; moved && guard < labels.length; guard++) {
        moved = false;
        for (let j = 0; j < i; j++) {
          const [b0, b1] = spanX(labels[j]);
          if (a0 < b1 && b0 < a1 && Math.abs(labels[i].y - labels[j].y) < LH) {
            labels[i].y = labels[j].y + LH;
            moved = true;
          }
        }
      }
      labels[i].el.setAttribute("y", String(labels[i].y));
    }
    const callsIn = new Map<string, number>();
    const callsOut = new Map<string, number>();
    for (const e of ov.edges) {
      callsOut.set(e.source, (callsOut.get(e.source) || 0) + e.count);
      callsIn.set(e.target, (callsIn.get(e.target) || 0) + e.count);
    }
    for (const n of shownNodes) {
      const box = L.nodes[n.id];
      const focal = !!sf && n.id === sf.focusId;
      const g = svg(
        "g",
        {
          class: "node ovnode kind-" + n.kind + " conf-" + n.confidence + " layer-" + n.layer + (n.unresolved ? " unresolved" : "") + (focal ? " focal" : "") + (ldim.has(n.id) ? " ldim" : "") + dword(n.diffStatus),
          transform: "translate(" + box.x + "," + box.y + ")",
          "data-node": n.id,
          tabindex: 0,
          role: "button",
          "aria-label": n.label + ", " + n.group + ", called by " + n.callers + ", calls " + n.callees + (n.warnings ? ", " + n.warnings + " warnings" : "") + ". Enter to select, F to focus.",
        },
        gNodes,
      );
      svg("title", {}, g, n.label + "\n" + n.id + "\n" + plural(n.members.length, "element"));
      const card = svg("g", { class: "lift" }, g);
      if (focal) svg("rect", { class: "halo", x: -4, y: -4, width: box.w + 8, height: box.h + 8, rx: 14, ry: 14 }, card);
      svg("rect", { class: "card", width: box.w, height: box.h, rx: 11, ry: 11 }, card);
      svg("text", { class: "label", x: 16, y: 40 }, card, n.label);
      const cin = callsIn.get(n.id) || 0;
      const cout = callsOut.get(n.id) || 0;
      const ioLeft = ioCounts(card, box.w - 16, 20, n.callers, n.callees, "Called by " + plural(n.callers, "service") + " (" + plural(cin, "call") + ")", "Calls " + plural(n.callees, "service") + " (" + plural(cout, "call") + ")");
      const tech = n.kind !== "service" && nodes[n.focusId] && nodes[n.focusId].service !== "unknown" && nodes[n.focusId].service.toLowerCase() !== n.label.toLowerCase() ? nodes[n.focusId].service : "";
      const cat = n.unresolved ? "Unresolved \u00b7 " + plural(n.members.length, "target") : n.kind === "service" ? n.group : kindWord(n.kind) + (tech ? " \u00b7 " + tech : "");
      // the category shares its row with the counters: shorten it rather than run into them (~6.9px per caps char)
      const room = Math.floor((ioLeft - 12 - 28) / 6.9);
      const catText = cat.toUpperCase();
      catLine(card, 16, 20, n.layer, catText.length > room ? catText.slice(0, Math.max(1, room - 1)) + "\u2026" : catText);
      if (n.warnings) {
        // bottom-right: on the last chip row, or on the name row when the card has no chips
        const ww = warnWidth(n);
        const rows = chipRows(n, box.w);
        const wy = rows ? 54 + (rows - 1) * 22 : 26;
        const wg = svg("g", { class: "warn", transform: "translate(" + (box.w - 16 - ww) + "," + wy + ")", "data-warn": n.id }, card);
        svg("rect", { class: "warnpill", width: ww, height: 18, rx: 9 }, wg);
        svg("text", { class: "warntext", x: ww / 2, y: 12.5, "text-anchor": "middle" }, wg, warnText(n));
        svg("title", {}, wg, "");
      }
      // port chips: click re-centres Focus on this card (history stack keeps where you came from)
      let cx = 16;
      let cy = 54;
      for (const [text, word] of cardChips(n)) {
        const chw = chipWidth(text);
        if (cx + chw > chipLimit(n, box.w) && cx > 16) {
          cx = 16;
          cy += 22;
        }
        if (word === "self") {
          const sc = svg("g", { class: "selfpill", transform: "translate(" + cx + "," + cy + ")" }, card);
          svg("rect", { width: chw, height: 18, rx: 9 }, sc);
          svg("text", { x: chw / 2, y: 12.5, "text-anchor": "middle" }, sc, text);
          svg("title", {}, sc, plural(n.selfCalls, "call") + " inside " + n.label);
        } else {
          const ch = svg("g", { class: "chip", transform: "translate(" + cx + "," + cy + ")", "data-chip": n.id, tabindex: 0, role: "button", "aria-label": text + ": focus on " + n.label }, card);
          svg("rect", { width: chw, height: 18, rx: 9 }, ch);
          svg("text", { x: chw / 2, y: 12.5, "text-anchor": "middle" }, ch, text);
          svg("title", {}, ch, "Focus " + n.label + " (" + word + ")");
        }
        cx += chw + 5;
      }
      nodeEls.set(n.id, g);
    }
    renderStrip(new Map());
    void cw;
    status.textContent = sf
      ? "Focus: " + (byId.get(sf.focusId)?.label ?? sf.focusId) + " \u00b7 " + shownNodes.length + " cards, " + shownEdges.length + " edges within " + (state.focus ? state.focus.radius : 1) + " hop" + (state.focus && state.focus.radius === 1 ? "" : "s") + ". Click a card to inspect; double-click or F to re-centre."
      : "Overview: " + ov.nodes.length + " services & targets, " + ov.edges.length + " aggregated edges (" + ov.edges.reduce((a, e) => a + e.count, 0) + " calls)" + (ov.warnings ? ", \u26a0 " + ov.warnings + " dynamic or ambiguous" : "") + ". Enter Focus: double-click, F, or a port chip.";
    canvas.setAttribute("data-visible-nodes", String(shownNodes.length));
    clearHover();
    applySearch();
  }

  /* ------------------------------ mindmap (project in the centre, callmap-style) ------------------------------ */
    function renderMindmap(): void {
    ov = projectOverview(graph, viewOf(state));
    const L = layoutMindmap(ov.nodes, mmCollapsed);
    lay = { nodes: L.leaves, buckets: {}, bounds: L.bounds };
    while (gEdges.firstChild) gEdges.removeChild(gEdges.firstChild);
    while (gNodes.firstChild) gNodes.removeChild(gNodes.firstChild);
    nodeEls.clear();
    edgeEls.clear();
    edgeGeo.clear();
    canvas.setAttribute("data-view", "mindmap");
    // Hover lights up the transitive callers and callees of a card, exactly like the Overview, although no call edge is drawn here.
    drawn = ov.edges.map((e) => ({ id: e.id, s: e.source, t: e.target }));
    const ldim = new Set(ov.dimmedIds);
    const byId = new Map<string, OverviewNode>();
    for (const n of ov.nodes) byId.set(n.id, n);
    const dword = (st?: string) => (st && st !== "unchanged" ? " diff-" + st : "");
    const callersOf = new Map<string, Set<string>>();
    const callsIn = new Map<string, number>();
    const callsOut = new Map<string, number>();
    for (const e of ov.edges) {
      (callersOf.get(e.target) || (callersOf.set(e.target, new Set()), callersOf.get(e.target)!)).add(e.source);
      callsOut.set(e.source, (callsOut.get(e.source) || 0) + e.count);
      callsIn.set(e.target, (callsIn.get(e.target) || 0) + e.count);
    }
    const layerOfGroup = new Map<string, string>();
    for (const g of L.groups) layerOfGroup.set(g.key, g.layer);

    // links first, so the pills and cards sit on top of them
    for (const l of L.links) {
      svg("path", { class: "mmlink mm" + l.kind + " layer-" + l.layer + (l.kind === "branch" && ldim.has(l.target) ? " ldim" : ""), d: l.d, "data-mmgroup": l.group }, gEdges);
    }

    // the project in the middle
    const apps = ov.nodes.filter((n) => n.group === "Apps" || n.group === "Clients").length;
    const deps = ov.nodes.length - apps;
    const c = svg("g", { class: "mmcenter" }, gNodes);
    svg("rect", { class: "mmcenter-box", x: L.center.x, y: L.center.y, width: MM_CENTER_W, height: MM_CENTER_H, rx: MM_CENTER_H / 2 }, c);
    svg("text", { class: "mmcenter-t", x: 0, y: -3, "text-anchor": "middle" }, c, payload.projectName || "Project");
    svg("text", { class: "mmcenter-s", x: 0, y: 16, "text-anchor": "middle" }, c, plural(apps, "app") + " \u00b7 " + plural(deps, "downstream"));

    // category pills: click folds or unfolds a group
    for (const g of L.groups) {
      const pg = svg(
        "g",
        {
          class: "mmgroup layer-" + g.layer + (g.collapsed ? " collapsed" : ""),
          transform: "translate(" + g.box.x + "," + g.box.y + ")",
          "data-mmtoggle": g.key,
          tabindex: 0,
          role: "button",
          "aria-expanded": g.collapsed ? "false" : "true",
          "aria-label": g.label + ", " + plural(g.count, "item") + (g.collapsed ? ", collapsed. Enter to expand." : ". Enter to collapse."),
        },
        gNodes,
      );
      svg("title", {}, pg, (g.collapsed ? "Expand " : "Collapse ") + g.label);
      svg("rect", { class: "mmgroup-box", width: g.box.w, height: g.box.h, rx: g.box.h / 2 }, pg);
      svg("circle", { class: "ldot layer-" + g.layer, cx: 16, cy: g.box.h / 2, r: 4 }, pg);
      svg("text", { class: "mmgroup-t", x: 28, y: g.box.h / 2 + 4 }, pg, g.label.toUpperCase());
      svg("text", { class: "mmcount", x: g.box.w - 14, y: g.box.h / 2 + 4, "text-anchor": "end" }, pg, (g.collapsed ? "+" : "") + g.count);
    }

    // leaves: one card per service or target, same click, hover, search and inspector behaviour as the Overview cards
    for (const g of L.groups) {
      for (const id of g.leaves) {
        const n = byId.get(id)!;
        const box = L.leaves[id];
        const gEl = svg(
          "g",
          {
            class: "node ovnode mmleaf kind-" + n.kind + " conf-" + n.confidence + " layer-" + n.layer + (n.unresolved ? " unresolved" : "") + (ldim.has(n.id) ? " ldim" : "") + dword(n.diffStatus),
            transform: "translate(" + box.x + "," + box.y + ")",
            "data-node": n.id,
            tabindex: 0,
            role: "button",
            "aria-label": n.label + ", " + n.group + ", called by " + n.callers + ", calls " + n.callees + (n.warnings ? ", " + n.warnings + " warnings" : "") + ". Enter to select, F to focus.",
          },
          gNodes,
        );
        svg("title", {}, gEl, n.label + "\n" + n.id + "\n" + plural(n.members.length, "element") + (callersOf.get(n.id) ? "\nUsed by " + Array.from(callersOf.get(n.id)!).map((x) => (byId.get(x) ? byId.get(x)!.label : x)).sort().join(", ") : ""));
        const card = svg("g", { class: "lift" }, gEl);
        svg("rect", { class: "card", width: box.w, height: box.h, rx: 10, ry: 10 }, card);
        svg("circle", { class: "ldot layer-" + n.layer, cx: 16, cy: 19, r: 4 }, card);
        svg("text", { class: "label", x: 28, y: 23 }, card, n.label);
        const cin = callsIn.get(n.id) || 0;
        const cout = callsOut.get(n.id) || 0;
        ioCounts(card, box.w - 14, 20, n.callers, n.callees, "Called by " + plural(n.callers, "service") + " (" + plural(cin, "call") + ")", "Calls " + plural(n.callees, "service") + " (" + plural(cout, "call") + ")");
        // second line: what it exposes (ports), else what it is
        const ports = cardChips(n).map((x) => x[0]).join(" \u00b7 ");
        const tech = n.kind !== "service" && nodes[n.focusId] && nodes[n.focusId].service !== "unknown" && nodes[n.focusId].service.toLowerCase() !== n.label.toLowerCase() ? nodes[n.focusId].service : "";
        const what = n.unresolved ? "Unresolved \u00b7 " + plural(n.members.length, "target") : ports || kindWord(n.kind) + (tech ? " \u00b7 " + tech : "");
        svg("text", { class: "sub", x: 28, y: 39 }, card, what);
        // third line: who uses it
        const names = Array.from(callersOf.get(n.id) || []).map((x) => (byId.get(x) ? byId.get(x)!.label : x)).sort();
        // as many caller names as fit on the card (~5.6px per char at 10.5px), the rest folded into "+N"; the full list is in the tooltip
        const usedRoom = Math.floor((box.w - 28 - 14 - (n.warnings ? warnWidth(n) + 8 : 0)) / 5.6);
        const usedText = (k: number) => "used by " + names.slice(0, k).join(", ") + (k < names.length ? " +" + (names.length - k) : "");
        let shown = names.length;
        while (shown > 1 && usedText(shown).length > usedRoom) shown--;
        const used = names.length ? usedText(shown) : n.group === "Apps" || n.group === "Clients" ? "entry point" : "";
        if (used) svg("text", { class: "mmused", x: 28, y: 52 }, card, used);
        if (n.warnings) {
          const ww = warnWidth(n);
          const wg = svg("g", { class: "warn", transform: "translate(" + (box.w - 14 - ww) + "," + (box.h - 24) + ")", "data-warn": n.id }, card);
          svg("rect", { class: "warnpill", width: ww, height: 18, rx: 9 }, wg);
          svg("text", { class: "warntext", x: ww / 2, y: 12.5, "text-anchor": "middle" }, wg, warnText(n));
          svg("title", {}, wg, "");
        }
        nodeEls.set(n.id, gEl);
      }
    }
    renderStrip(new Map());
    status.textContent =
      "Mindmap: " + plural(apps, "app") + ", " + plural(deps, "downstream target") + (ov.warnings ? ", \u26a0 " + ov.warnings + " dynamic or ambiguous" : "") + ". Click a group to fold it; double-click a card or press F to focus it; O for the other views.";
    canvas.setAttribute("data-visible-nodes", String(Object.keys(L.leaves).length));
    clearHover();
    applySearch();
  }

  /** Call strip: numbered hop list for an active path focus (read a flow linearly despite fan-out). */
  const strip = $("call-strip");
  function renderStrip(hops: Map<string, number>): void {
    while (strip.firstChild) strip.removeChild(strip.firstChild);
    if (!hops.size) {
      strip.hidden = true;
      return;
    }
    strip.hidden = false;
    h("span", { class: "stitle" }, strip, "Call strip");
    const list = h("ol", {}, strip);
    const ordered = Array.from(hops.keys()).sort((a, b) => hops.get(a)! - hops.get(b)! || (a < b ? -1 : 1));
    for (const eid of ordered) {
      const e = edges[eid];
      const li = h("li", {}, list);
      const b = h("button", { type: "button", class: "step conf-" + e.confidence }, li);
      h("span", { class: "hopn" }, b, String(hops.get(eid)));
      h("span", { class: "sk" }, b, e.kind);
      h("span", {}, b, (nodes[e.source] ? displayName(nodes[e.source]) : e.source) + " \u2192 " + (nodes[e.target] ? displayName(nodes[e.target]) : e.target));
      b.addEventListener("click", () => {
        dispatch({ type: "SELECT_NODE", nodeId: null });
        selEdge = eid;
        applySelection();
      });
    }
  }

  /**
   * callmap-style in/out counters (arrow into a circle = called by, circle out to an arrow = calls), right-aligned so
   * the pair ends at xEnd on baseline y. Zero counts stay but fade. Returns the left edge of the pair.
   */
  function ioCounts(parent: SVGElement, xEnd: number, y: number, ins: number, outs: number, tipIn: string, tipOut: string): number {
    let x = xEnd;
    for (const [out, n, tip] of [[true, outs, tipOut], [false, ins, tipIn]] as const) {
      const txt = String(n);
      const w = 21 + txt.length * 6.6;
      const g = svg("g", { class: "io " + (out ? "io-out" : "io-in") + (n ? "" : " io-zero"), transform: "translate(" + (x - w) + "," + y + ")" }, parent);
      svg("title", {}, g, tip);
      const ic = svg("g", { class: "ioic", transform: "translate(0,-9) scale(0.7)" }, g);
      if (out) {
        svg("circle", { class: "st", cx: 4.5, cy: 7, r: 3.4 }, ic);
        svg("path", { class: "ln", d: "M8.5 7H20" }, ic);
        svg("path", { class: "hd", d: "M19 3.4L24.5 7L19 10.6z" }, ic);
      } else {
        svg("path", { class: "ln", d: "M1.5 7H14" }, ic);
        svg("path", { class: "hd", d: "M12.5 3.4L17.5 7L12.5 10.6z" }, ic);
        svg("circle", { class: "st", cx: 21.5, cy: 7, r: 3.4 }, ic);
      }
      svg("text", { class: "iocnt", x: 21, y: 0 }, g, txt);
      x -= w + 10;
    }
    return x + 10;
  }
  const plural = (n: number, w: string) => n + " " + w + (n === 1 ? "" : "s");
  /** Second card line: a dot in the layer's colour, then a short caps category/protocol line. */
  function catLine(parent: SVGElement, x: number, y: number, layer: string, text: string): void {
    svg("circle", { class: "ldot layer-" + layer, cx: x + 3.5, cy: y - 3.5, r: 3.5 }, parent);
    svg("text", { class: "cat", x: x + 12, y }, parent, text);
  }
  const RPC_PROTO: Record<string, string> = { grpc: "gRPC", trpc: "tRPC", mcp: "MCP" };
  const NODE_PROTO: Record<string, string> = { route: "HTTP", rpc: "gRPC", graphql_op: "GraphQL", queue: "Topic", handler: "Handler", external_api: "External API", cloud_resource: "Cloud", datastore: "Datastore", table: "Table", telemetry: "Telemetry", client: "Client", service: "Service" };

  function badge(parent: SVGElement, id: string, dir: "downstream" | "upstream", cx: number, cy: number, open: boolean): void {
    const g = svg(
      "g",
      {
        class: "badge " + dir,
        transform: "translate(" + cx + "," + cy + ")",
        "data-toggle": dir,
        tabindex: 0,
        role: "button",
        "aria-label": (open ? "Collapse " : "Expand ") + dir + " of " + displayName(nodes[id]),
        "aria-pressed": open ? "true" : "false",
      },
      parent,
    );
    svg("circle", { r: 9 }, g);
    svg("text", { y: 4, "text-anchor": "middle" }, g, open ? "\u2212" : "+");
  }

  /* ------------------------------ theme (system default, manual override remembered) ------------------------------ */
  const btnTheme = $("btn-theme");
  const rootEl = document.documentElement;
  const systemDark = (): boolean => {
    try {
      return !!window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches;
    } catch (_e) {
      return false;
    }
  };
  const isDark = (): boolean => (rootEl.getAttribute("data-theme") ? rootEl.getAttribute("data-theme") === "dark" : systemDark());
  function paintThemeButton(): void {
    const dark = isDark();
    while (btnTheme.firstChild) btnTheme.removeChild(btnTheme.firstChild);
    const ic = svg("svg", { viewBox: "0 0 16 16", width: 15, height: 15, "aria-hidden": "true", fill: "none", stroke: "currentColor", "stroke-width": 1.6, "stroke-linecap": "round", "stroke-linejoin": "round" }, btnTheme);
    if (dark) {
      svg("circle", { cx: 8, cy: 8, r: 3 }, ic);
      svg("path", { d: "M8 1.5v1.5M8 13v1.5M1.5 8H3M13 8h1.5M3.4 3.4l1.1 1.1M11.5 11.5l1.1 1.1M3.4 12.6l1.1-1.1M11.5 4.5l1.1-1.1" }, ic);
    } else svg("path", { d: "M13.5 9.5A5.5 5.5 0 0 1 6.5 2.5a5.5 5.5 0 1 0 7 7z" }, ic);
    btnTheme.setAttribute("aria-label", dark ? "Switch to light mode" : "Switch to dark mode");
    btnTheme.setAttribute("aria-pressed", String(dark));
  }
  btnTheme.addEventListener("click", () => {
    const next = isDark() ? "light" : "dark";
    rootEl.setAttribute("data-theme", next);
    try {
      localStorage.setItem("lscall-theme", next);
    } catch (_e) {
      /* file:// storage may be blocked: the choice just won't persist */
    }
    paintThemeButton();
  });
  paintThemeButton();

  /* ------------------------------ hover highlight (callmap-style) ------------------------------ */
  let hoverKey = "";
  function clearHover(): void {
    if (!hoverKey) return;
    hoverKey = "";
    canvas.classList.remove("hovering");
    for (const g of nodeEls.values()) g.classList.remove("hl-self", "hl-nbr");
    for (const gs of edgeEls.values()) for (const g of gs) g.classList.remove("hl-edge");
  }
  /** Light up `target` (a node or an edge) with its direct callers and callees; everything else recedes. */
  function hoverOn(nodeId: string | null, edgeId: string | null): void {
    const key = (nodeId || "") + "|" + (edgeId || "");
    if (key === hoverKey) return;
    clearHover();
    if (!nodeId && !edgeId) return;
    hoverKey = key;
    const self = new Set<string>();
    const nbr = new Set<string>();
    const hot = new Set<string>();
    if (nodeId) {
      // Transitive closure, traced per direction: every upstream caller and every downstream callee (not siblings).
      for (const dir of [0, 1]) {
        const seen = new Set<string>([nodeId]);
        const queue = [nodeId];
        while (queue.length) {
          const cur = queue.shift()!;
          for (const e of drawn) {
            const from = dir === 0 ? e.t : e.s; // dir 0: walk callers (edge points at cur); dir 1: walk callees
            const next = dir === 0 ? e.s : e.t;
            if (from !== cur) continue;
            hot.add(e.id);
            if (!seen.has(next)) {
              seen.add(next);
              nbr.add(next);
              queue.push(next);
            }
          }
        }
      }
    } else {
      for (const e of drawn) {
        if (edgeId && e.id === edgeId) {
          hot.add(e.id);
          nbr.add(e.s);
          nbr.add(e.t);
        }
      }
    }
    if (nodeId) self.add(nodeId);
    canvas.classList.add("hovering");
    for (const [id, g] of nodeEls) {
      g.classList.toggle("hl-self", self.has(id));
      g.classList.toggle("hl-nbr", !self.has(id) && nbr.has(id));
    }
    for (const [id, gs] of edgeEls) for (const g of gs) g.classList.toggle("hl-edge", hot.has(id));
  }
  canvas.addEventListener("pointerover", (ev: PointerEvent) => {
    if (drag && drag.moved) return;
    const n = closestWith(ev.target, "data-node");
    const e = n ? null : closestWith(ev.target, "data-edge");
    hoverOn(n ? n.getAttribute("data-node") : null, e ? e.getAttribute("data-edge") : null);
  });
  canvas.addEventListener("pointerleave", () => {
    clearHover();
    hideWarnTip();
  });
  /* warning pill tooltip: which calls are dynamic or ambiguous, and why */
  const warnTip = h("div", { id: "warntip", role: "tooltip", hidden: "" }, document.body);
  let warnTipFor = "";
  function hideWarnTip(): void {
    warnTip.hidden = true;
    warnTipFor = "";
  }
  function showWarnTip(id: string, x: number, y: number): void {
    if (warnTipFor !== id) {
      const n = ov ? ov.nodes.find((m) => m.id === id) : undefined;
      if (!n || !n.warningEdgeIds.length) return hideWarnTip();
      warnTipFor = id;
      while (warnTip.firstChild) warnTip.removeChild(warnTip.firstChild);
      h("div", { class: "wt-head" }, warnTip, plural(n.warnings, "dynamic or ambiguous call"));
      const ul = h("ul", {}, warnTip);
      const card = (nid: string) => groupLabel(graph, groupIdOf(graph, nid));
      for (const eid of n.warningEdgeIds.slice(0, 6)) {
        const e = edges[eid];
        const li = h("li", {}, ul);
        const row = h("div", { class: "wt-call" }, li);
        h("span", { class: "wt-conf conf-" + e.confidence }, row, e.confidence);
        h("span", {}, row, card(e.source) + " \u2192 " + card(e.target) + " \u00b7 " + opLabel(e, nodes[e.source], nodes[e.target]));
        h("div", { class: "wt-why" }, li, e.ambiguityReason || (e.confidence === "dynamic" ? "Target is computed at runtime, so it was not resolved statically." : "Ambiguous target."));
      }
      if (n.warningEdgeIds.length > 6) h("div", { class: "wt-more" }, warnTip, "+" + (n.warningEdgeIds.length - 6) + " more in the inspector");
      warnTip.hidden = false;
    }
    const r = warnTip.getBoundingClientRect();
    const left = Math.min(x + 14, window.innerWidth - r.width - 8);
    const top = y + 18 + r.height > window.innerHeight - 8 ? y - r.height - 12 : y + 18;
    warnTip.style.left = Math.max(8, left) + "px";
    warnTip.style.top = Math.max(8, top) + "px";
  }
  canvas.addEventListener("pointermove", (ev: PointerEvent) => {
    const w = drag && drag.moved ? null : closestWith(ev.target, "data-warn");
    if (w) showWarnTip(w.getAttribute("data-warn")!, ev.clientX, ev.clientY);
    else if (warnTipFor) hideWarnTip();
  });
  canvas.addEventListener("pointerdown", () => hideWarnTip());
  canvas.addEventListener("wheel", () => hideWarnTip(), { passive: true });
  canvas.addEventListener("focusin", (ev: FocusEvent) => {
    const n = closestWith(ev.target, "data-node");
    const e = n ? null : closestWith(ev.target, "data-edge");
    hoverOn(n ? n.getAttribute("data-node") : null, e ? e.getAttribute("data-edge") : null);
  });
  canvas.addEventListener("focusout", () => clearHover());

  /* ------------------------------ search (highlights, never filters) ------------------------------ */
  const inpSearch = $("inp-search") as HTMLInputElement;
  const searchCount = $("search-count");
  let matches: string[] = [];
  let matchIdx = -1;
  function labelOfDrawn(id: string): string {
    const c = serviceMode() ? ov.nodes.find((n) => n.id === id) : undefined;
    if (c) return c.label + " " + c.id + " " + c.members.map((m) => nodes[m].label).join(" ");
    return has(id) ? nodes[id].label + " " + id : id;
  }
  function applySearch(): void {
    const term = inpSearch.value.trim().toLowerCase();
    matches = [];
    if (term) for (const id of nodeEls.keys()) if (labelOfDrawn(id).toLowerCase().indexOf(term) >= 0) matches.push(id);
    matches.sort();
    if (matchIdx >= matches.length) matchIdx = matches.length - 1;
    canvas.classList.toggle("searching", !!term && matches.length > 0);
    for (const [id, g] of nodeEls) {
      g.classList.toggle("match", matches.indexOf(id) >= 0);
      g.classList.toggle("current", matchIdx >= 0 && matches[matchIdx] === id);
    }
    searchCount.textContent = !term ? "" : matches.length === 0 ? "no matches" : matchIdx >= 0 ? matchIdx + 1 + " of " + matches.length : matches.length + (matches.length === 1 ? " match" : " matches");
  }
  function stepSearch(dir: number): void {
    if (!matches.length) return;
    matchIdx = (matchIdx + dir + matches.length) % matches.length;
    const id = matches[matchIdx];
    applySearch();
    centerOn(id);
    if (serviceMode()) selCard = id;
    else dispatch({ type: "SELECT_NODE", nodeId: id });
    selEdge = null;
    applySelection();
  }
  inpSearch.addEventListener("input", () => {
    matchIdx = -1;
    applySearch();
  });
  inpSearch.addEventListener("keydown", (ev: KeyboardEvent) => {
    if (ev.key === "Enter") {
      ev.preventDefault();
      stepSearch(ev.shiftKey ? -1 : 1);
    } else if (ev.key === "Escape") {
      inpSearch.value = "";
      matchIdx = -1;
      applySearch();
      inpSearch.blur();
      ev.stopPropagation();
    }
  });

  /* ------------------------------ viewport ------------------------------ */
  const ZOOM_MIN = 10;
  const ZOOM_MAX = 300;
  function applyTransform(): void {
    vp.setAttribute("transform", "translate(" + tx + " " + ty + ") scale(" + k + ")");
    updateZoomUi();
  }
  function viewSize(): { w: number; h: number } {
    return { w: canvas.clientWidth || 1000, h: canvas.clientHeight || 600 };
  }
  function fit(): void {
    tr.finish();
    const s = viewSize();
    const b = lay.bounds;
    const pad = 40;
    const top = state.viewMode === "mindmap" ? 64 : 0; // the Mindmap reaches the top edge, where the layer pills float
    k = Math.max(0.1, Math.min(1.5, Math.min((s.w - pad * 2) / b.w, (s.h - pad * 2 - top) / b.h)));
    tx = (s.w - b.w * k) / 2 - b.x * k;
    ty = (s.h - b.h * k + top) / 2 - b.y * k;
    applyTransform();
  }
  function centerOn(id: string): void {
    tr.finish();
    const b = lay.nodes[id];
    if (!b) return;
    const s = viewSize();
    tx = s.w / 2 - (b.x + b.w / 2) * k;
    ty = s.h / 2 - (b.y + b.h / 2) * k;
    applyTransform();
  }
  function zoomAt(factor: number, px: number, py: number): void {
    tr.finish();
    const nk = Math.max(0.1, Math.min(3, k * factor)); // = ZOOM_MIN..ZOOM_MAX %
    const f = nk / k;
    tx = px - (px - tx) * f;
    ty = py - (py - ty) * f;
    k = nk;
    applyTransform();
  }
  function zoomCenter(factor: number): void {
    const s = viewSize();
    zoomAt(factor, s.w / 2, s.h / 2);
  }
  /** Zoom to an exact percentage about the viewport centre. */
  function setZoomPct(pct: number): void {
    const target = Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, pct)) / 100;
    zoomCenter(target / k);
  }
  /** Step to the next/previous multiple of 10 (the drop-up levels). */
  function stepZoom(dir: 1 | -1): void {
    const pct = k * 100;
    const next = dir > 0 ? Math.floor(pct / 10 + 1e-6) * 10 + 10 : Math.ceil(pct / 10 - 1e-6) * 10 - 10;
    setZoomPct(next);
  }

  const zoomBtn = $("btn-zoom-level");
  const zoomMenu = $("zoommenu");
  function updateZoomUi(): void {
    const pct = Math.round(k * 100);
    zoomBtn.textContent = pct + "%";
    for (const b of Array.from(zoomMenu.querySelectorAll("button[data-pct]"))) b.setAttribute("aria-selected", String(Math.round(k * 10) * 10 === Number(b.getAttribute("data-pct"))));
  }
  function closeZoomMenu(refocus: boolean): void {
    if (zoomMenu.hidden) return;
    zoomMenu.hidden = true;
    zoomBtn.setAttribute("aria-expanded", "false");
    if (refocus) zoomBtn.focus();
  }
  function openZoomMenu(): void {
    zoomMenu.hidden = false;
    zoomBtn.setAttribute("aria-expanded", "true");
    updateZoomUi();
    const cur = zoomMenu.querySelector('button[aria-selected="true"]') as HTMLElement | null;
    if (cur) {
      // centre the current level in the list without scrolling anything else
      zoomMenu.scrollTop = cur.offsetTop - (zoomMenu.clientHeight - cur.offsetHeight) / 2;
      cur.focus({ preventScroll: true });
    }
  }
  {
    for (let pct = ZOOM_MAX; pct >= ZOOM_MIN; pct -= 10) {
      const b = h("button", { type: "button", role: "option", tabindex: -1, "data-pct": pct, "aria-selected": "false" }, zoomMenu, pct + "%");
      b.addEventListener("click", () => {
        setZoomPct(pct);
        closeZoomMenu(true);
      });
    }
  }
  zoomBtn.addEventListener("click", () => (zoomMenu.hidden ? openZoomMenu() : closeZoomMenu(false)));
  zoomMenu.addEventListener("keydown", (ev: KeyboardEvent) => {
    const items = Array.from(zoomMenu.querySelectorAll("button")) as HTMLElement[];
    const i = items.indexOf(document.activeElement as HTMLElement);
    if (ev.key === "Escape") {
      ev.preventDefault();
      ev.stopPropagation();
      closeZoomMenu(true);
    } else if (ev.key === "ArrowDown" || ev.key === "ArrowUp" || ev.key === "Home" || ev.key === "End" || ev.key === "PageDown" || ev.key === "PageUp") {
      ev.preventDefault();
      const step: Record<string, number> = { ArrowDown: 1, ArrowUp: -1, PageDown: 8, PageUp: -8, Home: -items.length, End: items.length };
      const j = Math.max(0, Math.min(items.length - 1, i + step[ev.key]));
      items[j].focus({ preventScroll: true });
      items[j].scrollIntoView({ block: "nearest" });
    } else if (ev.key === "Tab") closeZoomMenu(false);
  });
  zoomMenu.addEventListener("mousemove", (ev) => {
    const b = ev.target instanceof Element ? ev.target.closest("button") : null;
    if (b && b !== document.activeElement) (b as HTMLElement).focus({ preventScroll: true });
  });
  document.addEventListener("pointerdown", (ev) => {
    if (!zoomMenu.hidden && ev.target instanceof Node && !zoomMenu.contains(ev.target) && !zoomBtn.contains(ev.target)) closeZoomMenu(false);
  });

  let drag: { x: number; y: number; tx: number; ty: number; moved: boolean; id: number } | null = null;
  let suppressClick = false;
  canvas.addEventListener("pointerdown", (ev: PointerEvent) => {
    if (ev.button !== 0) return;
    tr.finish();
    drag = { x: ev.clientX, y: ev.clientY, tx, ty, moved: false, id: ev.pointerId };
  });
  canvas.addEventListener("pointermove", (ev: PointerEvent) => {
    if (!drag) return;
    const dx = ev.clientX - drag.x;
    const dy = ev.clientY - drag.y;
    if (!drag.moved && Math.abs(dx) + Math.abs(dy) < 5) return;
    if (!drag.moved) {
      drag.moved = true;
      canvas.classList.add("panning");
      try {
        canvas.setPointerCapture(drag.id);
      } catch (_e) {
        /* ignore */
      }
    }
    tx = drag.tx + dx;
    ty = drag.ty + dy;
    applyTransform();
  });
  const endDrag = () => {
    if (drag && drag.moved) {
      suppressClick = true;
      setTimeout(() => (suppressClick = false), 0);
    }
    drag = null;
    canvas.classList.remove("panning");
  };
  canvas.addEventListener("pointerup", endDrag);
  canvas.addEventListener("pointercancel", endDrag);
  canvas.addEventListener(
    "wheel",
    (ev: WheelEvent) => {
      ev.preventDefault();
      const r = canvas.getBoundingClientRect();
      zoomAt(Math.exp(-ev.deltaY * 0.0015), ev.clientX - r.left, ev.clientY - r.top);
    },
    { passive: false },
  );

  /* ------------------------------ interaction ------------------------------ */
  function closestWith(t: EventTarget | null, attr: string): Element | null {
    return t instanceof Element ? t.closest("[" + attr + "]") : null;
  }

  function activate(target: EventTarget | null, ev?: Event): boolean {
    if (suppressClick) return true;
    const chip = closestWith(target, "data-chip");
    if (chip) {
      enterFocusCard(chip.getAttribute("data-chip")!);
      return true;
    }
    const mmg = closestWith(target, "data-mmtoggle");
    if (mmg) {
      const key = mmg.getAttribute("data-mmtoggle")!;
      if (mmCollapsed.has(key)) mmCollapsed.delete(key);
      else mmCollapsed.add(key);
      animated(() => {
        render();
        fit();
      });
      applySelection();
      return true;
    }
    const tog = closestWith(target, "data-toggle");
    const nodeG = closestWith(target, "data-node");
    if (nodeG && serviceMode()) {
      selEdge = null;
      selCard = nodeG.getAttribute("data-node");
      applySelection();
      return true;
    }
    if (tog && nodeG) {
      dispatch({ type: "TOGGLE_EXPAND", nodeId: nodeG.getAttribute("data-node")!, direction: tog.getAttribute("data-toggle") as "downstream" | "upstream" });
      return true;
    }
    const bk = closestWith(target, "data-bucket");
    if (bk) {
      dispatch({ type: "UNPACK_BUCKET", bucketId: bk.getAttribute("data-bucket")! });
      return true;
    }
    if (nodeG) {
      selEdge = null;
      dispatch({ type: "SELECT_NODE", nodeId: nodeG.getAttribute("data-node")! });
      applySelection();
      return true;
    }
    const eg = closestWith(target, "data-edge");
    if (eg) {
      selCard = null;
      dispatch({ type: "SELECT_NODE", nodeId: null });
      selEdge = eg.getAttribute("data-edge");
      applySelection();
      return true;
    }
    if (ev && target === canvas) {
      selEdge = null;
      selCard = null;
      dispatch({ type: "SELECT_NODE", nodeId: null });
      applySelection();
    }
    return false;
  }

  function enterFocusCard(cardId: string): void {
    // service-level focus keeps the current hop count (callmap default: 1 hop)
    // The trail is a walk along real calls: stepping to a service that calls or is called by the current one extends it
    // (and going back to one already on it cuts the trail back, so it never loops); anywhere else starts a new walk.
    const cur = state.focus ? state.focus.nodeId : null;
    const adjacent = cur !== null && ov.edges.some((e) => (e.source === cur && e.target === cardId) || (e.target === cur && e.source === cardId));
    const fresh = !state.focus || state.viewMode === "mindmap" || (cur !== null && cur !== cardId && !adjacent && state.breadcrumbs.indexOf(cardId) < 0);
    dispatch({ type: "ENTER_FOCUS", nodeId: cardId, radius: state.focus ? state.focus.radius : 1, dim: lastDim, ...(fresh ? { trail: "reset" as const } : {}) });
  }

  /**
   * Switch view. Flow is the whole estate unless a card is in play: coming from Endpoints it keeps the focus (as a card),
   * and asking for Flow while focused widens back to the whole estate. Endpoints needs a centre (selected card, current
   * focus, else the most connected service).
   */
  function setMode(mode: "mindmap" | "flow" | "graph"): void {
    if (mode === state.viewMode && !(mode === "flow" && state.focus)) return;
    if (mode === "mindmap" || (mode === "flow" && state.viewMode !== "graph")) {
      dispatch({ type: "SET_VIEW_MODE", mode });
      return;
    }
    const cards = projectOverview(graph, viewOf(state));
    const cardOf = (id: string) => cards.nodes.find((n) => n.id === groupIdOf(graph, id) || n.id === id);
    const cur = state.focus ? cardOf(state.focus.nodeId) : undefined;
    const sel = selCard ? cards.nodes.find((n) => n.id === selCard) : undefined;
    if (mode === "flow" && !cur && !sel) {
      dispatch({ type: "SET_VIEW_MODE", mode });
      return;
    }
    const pick = sel || cur || cards.nodes.find((n) => n.id === defaultFocusId(cards));
    if (!pick) return;
    const target = mode === "graph" ? pick.focusId : pick.id;
    // A view switch changes the level (service card vs node id): start a fresh trail rather than mixing both.
    if (!state.focus || state.focus.nodeId !== target || state.viewMode === "mindmap") dispatch({ type: "ENTER_FOCUS", nodeId: target, radius: state.focus ? state.focus.radius : mode === "flow" ? 1 : 2, dim: lastDim, trail: "reset" });
    dispatch({ type: "SET_VIEW_MODE", mode });
  }

  /** Endpoints for a service card: the node-level view needs the card selected to know its centre. */
  function showEndpoints(cardId: string): void {
    selCard = cardId;
    setMode("graph");
  }

  /** The card the F and E shortcuts act on: the selected one in the service views. */
  function shortcutCard(): OverviewNode | undefined {
    return serviceMode() && selCard ? ov.nodes.find((n) => n.id === selCard) : undefined;
  }

  /** What the arrow keys move: the selected card (service views and mindmap) or the selected node (Endpoints). */
  function currentSelection(): string | null {
    const id = serviceMode() ? selCard : state.selectedNodeId;
    return id && nodeEls.has(id) && lay.nodes[id] ? id : null;
  }

  function selectById(id: string): void {
    selEdge = null;
    if (serviceMode()) {
      selCard = id;
      applySelection();
    } else {
      dispatch({ type: "SELECT_NODE", nodeId: id });
      applySelection();
    }
    reveal(id);
  }

  /** Pan the least amount that brings a node fully on screen (nothing moves when it already is). */
  function reveal(id: string): void {
    const b = lay.nodes[id];
    if (!b) return;
    tr.finish();
    const s = viewSize();
    const m = 48;
    const left = b.x * k + tx;
    const right = (b.x + b.w) * k + tx;
    const top = b.y * k + ty;
    const bottom = (b.y + b.h) * k + ty;
    const topInset = state.viewMode === "mindmap" ? 64 : 0;
    let moved = false;
    if (left < m) (tx += m - left), (moved = true);
    else if (right > s.w - m) (tx -= right - (s.w - m)), (moved = true);
    if (top < m + topInset) (ty += m + topInset - top), (moved = true);
    else if (bottom > s.h - m) (ty -= bottom - (s.h - m)), (moved = true);
    if (moved) applyTransform();
  }

  /**
   * Arrow-key navigation: the nearest visible node in that direction, preferring ones lined up with the current
   * node (cross-axis offset counts double). With nothing selected, start from the focal card, else the one nearest the
   * middle of the screen.
   */
  function arrowSelect(dir: "left" | "right" | "up" | "down"): void {
    const ids = Array.from(nodeEls.keys()).filter((id) => lay.nodes[id]);
    if (!ids.length) return;
    const cur = currentSelection();
    if (!cur) {
      const s = viewSize();
      const mx = (s.w / 2 - tx) / k;
      const my = (s.h / 2 - ty) / k;
      const focal = state.focus ? ids.find((id) => id === state.focus!.nodeId) : undefined;
      const dist = (id: string) => {
        const b = lay.nodes[id];
        return Math.hypot(b.x + b.w / 2 - mx, b.y + b.h / 2 - my);
      };
      selectById(focal ?? ids.slice().sort((a, b) => dist(a) - dist(b) || (a < b ? -1 : 1))[0]);
      return;
    }
    const c = lay.nodes[cur];
    const cx = c.x + c.w / 2;
    const cy = c.y + c.h / 2;
    let best: string | null = null;
    let bestScore = Infinity;
    for (const id of ids) {
      if (id === cur) continue;
      const b = lay.nodes[id];
      const dx = b.x + b.w / 2 - cx;
      const dy = b.y + b.h / 2 - cy;
      const along = dir === "right" ? dx : dir === "left" ? -dx : dir === "down" ? dy : -dy;
      const across = dir === "left" || dir === "right" ? dy : dx;
      if (along <= 1) continue;
      const score = along + 2 * Math.abs(across);
      if (score < bestScore || (score === bestScore && best !== null && id < best)) {
        best = id;
        bestScore = score;
      }
    }
    if (best) selectById(best);
  }

  function focusNode(id: string): void {
    dispatch({ type: "ENTER_FOCUS", nodeId: id, radius: state.focus ? state.focus.radius : 2, dim: lastDim });
  }

  canvas.addEventListener("click", (ev) => {
    activate(ev.target, ev);
  });
  canvas.addEventListener("dblclick", (ev) => {
    const nodeG = closestWith(ev.target, "data-node");
    if (nodeG && !closestWith(ev.target, "data-toggle")) {
      const id = nodeG.getAttribute("data-node")!;
      if (serviceMode()) enterFocusCard(id);
      else focusNode(id);
    }
  });
  canvas.addEventListener("keydown", (ev: KeyboardEvent) => {
    const t = ev.target;
    if (ev.key === "Enter" || ev.key === " ") {
      if (closestWith(t, "data-chip") || closestWith(t, "data-mmtoggle") || closestWith(t, "data-node") || closestWith(t, "data-bucket") || closestWith(t, "data-edge")) {
        ev.preventDefault();
        activate(t);
      }
    } else if ((ev.key === "f" || ev.key === "F") && closestWith(t, "data-node")) {
      const id = closestWith(t, "data-node")!.getAttribute("data-node")!;
      if (serviceMode()) enterFocusCard(id);
      else focusNode(id);
    }
  });

  window.addEventListener("keydown", (ev: KeyboardEvent) => {
    const tag = (ev.target as HTMLElement | null)?.tagName;
    const typing = tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
    const inMenu = !!(ev.target as Element | null)?.closest?.("#zoommenu,#inspector,select");
    if ((ev.ctrlKey || ev.metaKey) && (ev.key === "z" || ev.key === "Z")) {
      if (typing && (ev.target as HTMLInputElement).type === "search") return;
      ev.preventDefault();
      dispatch({ type: ev.shiftKey ? "REDO" : "UNDO" });
    } else if ((ev.ctrlKey || ev.metaKey) && (ev.key === "y" || ev.key === "Y")) {
      ev.preventDefault();
      dispatch({ type: "REDO" });
    } else if (!typing && !ev.ctrlKey && !ev.metaKey) {
      if (ev.key === "+" || ev.key === "=") stepZoom(1);
      else if (ev.key === "-") stepZoom(-1);
      else if (ev.key === "0") fit();
      else if ((ev.key === "d" || ev.key === "D") && isDiff) setDiffFocus(!diffFocus);
      else if (ev.key === "/") {
        ev.preventDefault();
        inpSearch.focus();
        inpSearch.select();
      } else if (ev.key === "Escape") goBack(true);
      else if ((ev.key === "Backspace" || ev.key === "z" || ev.key === "Z") && !ev.altKey && !inMenu) {
        // History without modifiers: Backspace or Z steps back, Shift+Backspace or Shift+Z steps forward.
        ev.preventDefault();
        dispatch({ type: ev.shiftKey ? "REDO" : "UNDO" });
      } else if (ev.key === "Enter" && (tag === "BODY" || tag === "svg" || (ev.target as Element | null) === canvas) && shortcutCard()) {
        enterFocusCard(shortcutCard()!.id);
      } else if ((ev.key === "ArrowLeft" || ev.key === "ArrowRight" || ev.key === "ArrowUp" || ev.key === "ArrowDown") && !ev.shiftKey && !ev.altKey && !inMenu) {
        ev.preventDefault();
        arrowSelect(ev.key === "ArrowLeft" ? "left" : ev.key === "ArrowRight" ? "right" : ev.key === "ArrowUp" ? "up" : "down");
      } else if ((ev.key === "f" || ev.key === "F") && !ev.altKey && !closestWith(ev.target, "data-node")) {
        // The canvas handler owns F on a focused card; this is F with the card only selected (inspector open).
        const card = shortcutCard();
        if (card) enterFocusCard(card.id);
        else if (!serviceMode() && state.selectedNodeId) focusNode(state.selectedNodeId);
      } else if ((ev.key === "e" || ev.key === "E") && !ev.altKey) {
        const card = shortcutCard();
        if (card && nodes[card.focusId]) showEndpoints(card.id);
      } else if ((ev.key === "o" || ev.key === "O") && !ev.altKey) setMode(state.viewMode === "mindmap" ? "flow" : state.viewMode === "flow" ? "graph" : "mindmap");
      else if (ev.shiftKey && !inMenu && (tag === "svg" || tag === "BODY" || (ev.target as Element | null) === canvas)) {
        const step = 60;
        if (ev.key === "ArrowLeft") (tx += step), applyTransform();
        else if (ev.key === "ArrowRight") (tx -= step), applyTransform();
        else if (ev.key === "ArrowUp") (ty += step), applyTransform();
        else if (ev.key === "ArrowDown") (ty -= step), applyTransform();
      }
    }
  });

  /* ------------------------------ chrome: toolbar, breadcrumb, filters ------------------------------ */
  const btnUndo = $("btn-undo") as HTMLButtonElement;
  const btnRedo = $("btn-redo") as HTMLButtonElement;
  const selRadius = $("sel-radius") as HTMLSelectElement;
  const crumbs = $("breadcrumb");

  const btnDiff = isDiff ? (document.getElementById("btn-diff-focus") as HTMLButtonElement | null) : null;
  function setDiffFocus(on: boolean): void {
    const next = on && diffNb.nodeIds.length > 0;
    if (next === diffFocus) return;
    if (next && (state.viewMode === "mindmap" || (state.viewMode === "flow" && !state.focus))) state = mindMapReducer(state, { type: "SET_VIEW_MODE", mode: "graph" });
    diffFocus = next;
    animated(() => {
      render();
      fit();
    });
    applySelection();
    updateChrome();
    syncHash();
  }
  if (btnDiff) btnDiff.addEventListener("click", () => setDiffFocus(!diffFocus));
  /** Esc: step out one focus level (the breadcrumb shows where), else clear the selection. */
  function goBack(clearSelection: boolean): void {
    if (state.focus) dispatch({ type: "EXIT_FOCUS" });
    else if (clearSelection) {
      selEdge = null;
      selCard = null;
      dispatch({ type: "SELECT_NODE", nodeId: null });
      applySelection();
    }
  }
  const modeBtns: [HTMLButtonElement, "mindmap" | "flow" | "graph"][] = [
    [$("btn-mode-mindmap") as HTMLButtonElement, "mindmap"],
    [$("btn-mode-flow") as HTMLButtonElement, "flow"],
    [$("btn-mode-graph") as HTMLButtonElement, "graph"],
  ];
  for (const [b, m] of modeBtns) b.addEventListener("click", () => setMode(m));
  btnUndo.addEventListener("click", () => dispatch({ type: "UNDO" }));
  btnRedo.addEventListener("click", () => dispatch({ type: "REDO" }));
  $("btn-zoom-in").addEventListener("click", () => stepZoom(1));
  $("btn-zoom-out").addEventListener("click", () => stepZoom(-1));
  $("btn-fit").addEventListener("click", () => fit());
  selRadius.addEventListener("change", () => {
    const r = Number(selRadius.value) as 1 | 2 | 3;
    if (state.focus) dispatch({ type: "SET_FOCUS_RADIUS", radius: r });
  });
  /* layer pills: one per layer present in the graph, ordered per LAYERS; click cycles show -> dim -> hide */
  const layerCounts: Record<string, number> = {};
  for (const id of Object.keys(nodes).sort()) layerCounts[nodeLayer(id)] = (layerCounts[nodeLayer(id)] || 0) + 1;
  const layerPills = new Map<Layer, HTMLButtonElement>();
  const pillHost = $("layer-pills");
  for (const l of LAYERS) {
    if (!layerCounts[l]) continue;
    const b = h("button", { type: "button", class: "lpill", "data-layer": l }, pillHost) as HTMLButtonElement;
    h("span", { class: "lname" }, b, l);
    h("span", { class: "lcount" }, b, String(layerCounts[l]));
    b.addEventListener("click", () => dispatch({ type: "SET_LAYER_MODE", layer: l, mode: NEXT_MODE[layerMode(l)] }));
    layerPills.set(l, b);
  }
  function layerMode(l: Layer): LayerMode {
    if ((state.hiddenLayers || []).indexOf(l) >= 0) return "hide";
    if ((state.dimmedLayers || []).indexOf(l) >= 0) return "dim";
    return "show";
  }

  function updateChrome(): void {
    for (const [l, b] of layerPills) {
      const mode = layerMode(l);
      const n = layerCounts[l];
      const desc = l + " layer, " + n + " node" + (n === 1 ? "" : "s") + ": " + MODE_WORD[mode] + ". Click to " + NEXT_MODE[mode] + ".";
      b.className = "lpill mode-" + mode;
      b.setAttribute("data-mode", mode);
      b.setAttribute("aria-pressed", mode === "show" ? "true" : mode === "dim" ? "mixed" : "false");
      b.setAttribute("aria-label", desc);
      b.setAttribute("title", desc);
    }
    if (btnDiff) {
      btnDiff.setAttribute("aria-pressed", diffFocus ? "true" : "false");
      btnDiff.disabled = diffNb.nodeIds.length === 0;
      btnDiff.textContent = "Diff Focus: " + (diffFocus ? "on" : "off");
    }
    const topLevel = state.viewMode === "mindmap" || (state.viewMode === "flow" && !state.focus);
    for (const [b, m] of modeBtns) b.setAttribute("aria-pressed", state.viewMode === m ? "true" : "false");
    selRadius.disabled = state.viewMode === "mindmap" || !state.focus;
    $("hops-grp").hidden = selRadius.disabled; // hops only mean something around a focus
    btnUndo.disabled = state.history.past.length === 0;
    btnRedo.disabled = state.history.future.length === 0;
    if (state.focus) selRadius.value = String(state.focus.radius);
    while (crumbs.firstChild) crumbs.removeChild(crumbs.firstChild);
    const mk = (label: string, onClick?: () => void, cur?: boolean) => {
      const b = h(onClick ? "button" : "span", { class: "crumb" + (cur ? " current" : ""), type: "button" }, crumbs, label);
      if (onClick) b.addEventListener("click", onClick);
    };
    // Mindmap and the whole-estate Flow are the top level: nothing to trail, so no breadcrumb at all (the view tabs say where you are).
    crumbs.hidden = topLevel;
    if (topLevel) return;
    if (state.viewMode === "flow") {
      // The first crumb is the scope: clicking it widens Focus back to the whole estate.
      mk("All services", () => setMode("flow"));
      h("span", { class: "sep", "aria-hidden": "true" }, crumbs, "\u203a");
      // The trail is one walk along real calls (see enterFocusCard): at most the last 6 steps, older ones fold into an ellipsis.
      const trail = state.breadcrumbs;
      const from = Math.max(0, trail.length - 6);
      if (from > 0) h("span", { class: "sep", title: from + " earlier step" + (from === 1 ? "" : "s") }, crumbs, "\u2026");
      for (let i = from; i < trail.length; i++) {
        const id = trail[i];
        const card = ov.nodes.find((n) => n.id === id);
        if (i > from || from > 0) h("span", { class: "sep", "aria-hidden": "true" }, crumbs, "\u203a");
        mk(card ? card.label : id, i < trail.length - 1 ? () => dispatch({ type: "GOTO_CRUMB", index: i }) : undefined, i === trail.length - 1);
      }
      return;
    }
    // Endpoints: the root, then the focus trail (a leading crumb equal to the root is not repeated; long trails fold like Focus)
    const trail = state.breadcrumbs;
    const first = trail.length && trail[0] === state.rootId ? 1 : 0;
    const onRoot = !state.focus || (trail.length === 1 && first === 1);
    mk(nodes[state.rootId] ? displayName(nodes[state.rootId]) : state.rootId, onRoot ? undefined : () => (first ? dispatch({ type: "GOTO_CRUMB", index: 0 }) : dispatch({ type: "SET_ROOT", nodeId: state.rootId })), onRoot);
    const from = Math.max(first, trail.length - 5);
    if (from > first) {
      h("span", { class: "sep", "aria-hidden": "true" }, crumbs, "\u203a");
      h("span", { class: "sep", title: from - first + " earlier step" + (from - first === 1 ? "" : "s") }, crumbs, "\u2026");
    }
    for (let i = from; i < trail.length; i++) {
      const id = trail[i];
      h("span", { class: "sep", "aria-hidden": "true" }, crumbs, "\u203a");
      mk(nodes[id] ? displayName(nodes[id]) : id, i < trail.length - 1 ? () => dispatch({ type: "GOTO_CRUMB", index: i }) : undefined, i === trail.length - 1);
    }
    if (state.pathFocus) {
      h("span", { class: "sep", "aria-hidden": "true" }, crumbs, "\u203a");
      mk("path " + state.pathFocus.mode, () => dispatch({ type: "SET_PATH_FOCUS", pathFocus: null }));
    }
  }

  /* ------------------------------ selection + inspector ------------------------------ */
  function applySelection(): void {
    const selId = serviceMode() ? selCard : state.selectedNodeId;
    for (const [id, g] of nodeEls) g.classList.toggle("selected", id === selId);
    for (const [id, gs] of edgeEls) for (const g of gs) g.classList.toggle("selected", id === selEdge);
    renderInspector();
  }

  function copyRow(parent: HTMLElement, text: string): void {
    const row = h("div", { class: "locrow" }, parent);
    const code = h("code", { class: "loc", title: text }, row);
    const cut = text.lastIndexOf("/") + 1;
    // the directory truncates from the left (rtl box, ltr text) so the end of the path stays readable
    if (cut > 0) h("span", { dir: "ltr" }, h("span", { class: "dir" }, code), text.slice(0, cut));
    h("span", { class: "file" }, code, text.slice(cut));
    const btn = h("button", { type: "button", class: "copy", "aria-label": "Copy " + text }, row, "Copy");
    btn.addEventListener("click", () => copyText(text, row, btn));
  }

  function copyText(text: string, row: HTMLElement, btn: HTMLElement): void {
    const ok = () => {
      btn.textContent = "Copied";
      setTimeout(() => (btn.textContent = "Copy"), 1200);
    };
    const fallback = () => {
      // Clipboard API is often blocked on file://. Try execCommand, else leave a selected input.
      let input = row.querySelector("input.fallback") as HTMLInputElement | null;
      if (!input) {
        input = h("input", { class: "fallback", type: "text", readonly: "readonly", "aria-label": "Path to copy" }, row) as HTMLInputElement;
        input.value = text;
      }
      input.focus();
      input.select();
      let done = false;
      try {
        done = document.execCommand("copy");
      } catch (_e) {
        done = false;
      }
      if (done) {
        input.remove();
        ok();
      } else {
        btn.textContent = "Press Ctrl/Cmd+C";
      }
    };
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
        navigator.clipboard.writeText(text).then(ok, fallback);
        return;
      }
    } catch (_e) {
      /* fall through */
    }
    fallback();
  }

  /* drawer building blocks (callmap-style) */
  const IC = {
    x: "M6 6l12 12M18 6L6 18",
    back: "M15 6l-6 6 6 6",
    go: "M9 6l6 6-6 6",
  };
  function icon(parent: Element, d: string): void {
    const s = svg("svg", { viewBox: "0 0 24 24", "aria-hidden": "true" }, parent);
    svg("path", { d }, s);
  }
  /** Direction glyph: dot then arrow (this calls it) or arrow into dot (it calls this). */
  function arrow(parent: Element, out: boolean, indirect = false): void {
    const a = h("span", { class: "ar" + (indirect ? " via" : ""), title: out ? "calls" : indirect ? "called indirectly, through other services" : "called by" }, parent);
    const s = svg("svg", { viewBox: "0 0 26 14", "aria-hidden": "true" }, a);
    if (out) {
      svg("circle", { class: "st", cx: 4.5, cy: 7, r: 3.4 }, s);
      svg("path", { class: "ln", d: "M8.5 7H20" }, s);
      svg("path", { class: "hd", d: "M19 3.4L24.5 7L19 10.6z" }, s);
    } else {
      svg("path", { class: "ln", d: "M1.5 7H14" }, s);
      svg("path", { class: "hd", d: "M12.5 3.4L17.5 7L12.5 10.6z" }, s);
      svg("circle", { class: "st", cx: 21.5, cy: 7, r: 3.4 }, s);
    }
  }
  const KIND_WORD: Record<string, string> = {
    service: "Service", client: "Client", route: "HTTP route", handler: "Handler", rpc: "gRPC method", graphql_op: "GraphQL operation",
    queue: "Topic / queue", datastore: "Datastore", table: "Table", external_api: "External API", cloud_resource: "Cloud resource", telemetry: "Telemetry",
  };
  const kindWord = (k: string) => KIND_WORD[k] || k;
  const nodeWord = (id: string, k: string) => (k !== "rpc" ? kindWord(k) : rpcProtocol(id) === "mcp" ? "MCP tool" : RPC_PROTO[rpcProtocol(id)] + " method");
  const EDGE_WORD: Record<string, string> = { http_call: "HTTP", rpc_call: "RPC", graphql_call: "GraphQL", publishes: "publishes", consumes: "consumes", queries: "queries", reads_from: "reads", writes_to: "writes", uses: "uses" };
  const edgeWord = (k: string) => EDGE_WORD[k] || k.replace(/_/g, " ");
  const cap = (s: string) => (s ? s[0].toUpperCase() + s.slice(1) : s);
  const LAYER_WORD: Record<string, string> = { saas: "SaaS" };
  const layerWord = (l: string) => LAYER_WORD[l] || cap(l);

  /** Inspector history: Back in the drawer returns to what was shown before a connection was followed. */
  type InspTarget = { mode: "card" | "node"; id: string };
  let inspHist: InspTarget[] = [];
  let navigating = false;
  function currentTarget(): InspTarget | null {
    if (serviceMode()) return selCard ? { mode: "card", id: selCard } : null;
    return state.selectedNodeId ? { mode: "node", id: state.selectedNodeId } : null;
  }
  function show(t: InspTarget, push: boolean): void {
    const cur = currentTarget();
    if (push && cur && (cur.id !== t.id || cur.mode !== t.mode)) inspHist.push(cur);
    navigating = true;
    selEdge = null;
    if (t.mode === "card") {
      if (!serviceMode()) {
        navigating = false;
        return;
      }
      selCard = t.id;
      applySelection();
    } else if (has(t.id)) {
      dispatch({ type: "SELECT_NODE", nodeId: t.id });
      applySelection();
      centerOn(t.id);
    }
    navigating = false;
  }
  /** Follow a service (group id) from either mode: a card in Overview/Focus, its service node in Endpoints. */
  function showGroup(gid: string): void {
    if (serviceMode()) {
      if (ov.nodes.some((n) => n.id === gid)) show({ mode: "card", id: gid }, true);
    } else if (has(gid)) show({ mode: "node", id: gid }, true);
  }

  /** A small key cap inside an action button, so the shortcut is visible where the action is. */
  function keyHint(btn: HTMLElement, key: string): void {
    h("kbd", { "aria-hidden": "true" }, btn, key);
  }

  function drawerHead(o: { eyebrow: string; kind: string; title: string; onClose: () => void; pills: [string, string][] }): HTMLElement {
    const head = h("div", { class: "ihead" }, inspector);
    const row = h("div", { class: "irow" }, head);
    const tt = h("div", { class: "ititle" }, row);
    const eb = h("div", { class: "eyebrow" }, tt);
    h("i", { class: "kdot kind-" + o.kind, "aria-hidden": "true" }, eb);
    h("span", {}, eb, o.eyebrow);
    h("h2", {}, tt, o.title);
    const acts = h("div", { class: "iacts" }, row);
    if (inspHist.length) {
      const b = h("button", { type: "button", class: "ibtn back", "aria-label": "Back to previous details", title: "Back" }, acts);
      icon(b, IC.back);
      b.addEventListener("click", () => {
        const p = inspHist.pop();
        if (p) show(p, false);
      });
    }
    const close = h("button", { type: "button", class: "ibtn close", "aria-label": "Close inspector", title: "Close" }, acts);
    icon(close, IC.x);
    close.addEventListener("click", () => {
      inspHist = [];
      o.onClose();
    });
    // Actions sit directly under the title, the status pills below them.
    const actions = h("div", { class: "actions" }, head);
    if (o.pills.length) {
      const ps = h("div", { class: "pills" }, head);
      for (const [cls, text] of o.pills) {
        const p = h("span", { class: "ipill " + cls }, ps);
        if (cls.indexOf("conf-") === 0) h("i", { "aria-hidden": "true" }, p);
        h("span", {}, p, text);
      }
    }
    return actions;
  }
  const confPillOf = (c: string): [string, string] => ["conf-" + c, c[0].toUpperCase() + c.slice(1) + " confidence"];

  function section(parent: HTMLElement, title: string, count?: number | string): HTMLElement {
    const s = h("section", {}, parent);
    const t = h("h3", {}, s, title);
    if (count !== undefined) h("span", { class: "n" }, t, String(count));
    return s;
  }
  function props(parent: HTMLElement, rows: [string, string, string?][]): void {
    const dl = h("dl", { class: "props" }, parent);
    for (const [k, v, cls] of rows) {
      if (!v) continue;
      h("dt", {}, dl, k);
      h("dd", cls ? { class: cls } : {}, dl, v);
    }
  }
  function locList(parent: HTMLElement, locs: SourceLocation[]): void {
    if (!locs.length) {
      h("p", { class: "inote" }, parent, "No source locations recorded.");
      return;
    }
    for (const l of locs) copyRow(parent, fmtLoc(l));
  }
  const SITE_CAP = 5;
  /** Location list capped at SITE_CAP with a "Show all N <what>" expander. */
  function siteList(parent: HTMLElement, locs: SourceLocation[], what: string): void {
    if (locs.length <= SITE_CAP) return locList(parent, locs);
    const box = h("div", {}, parent);
    const draw = (all: boolean) => {
      while (box.firstChild) box.removeChild(box.firstChild);
      for (const l of all ? locs : locs.slice(0, SITE_CAP)) copyRow(box, fmtLoc(l));
      const b = h("button", { type: "button", class: "more", "aria-expanded": all ? "true" : "false" }, box, all ? "Show fewer" : "Show all " + locs.length + " " + what);
      b.addEventListener("click", () => draw(!all));
    };
    draw(false);
  }
  /** Collapsed "N sources" list under a connection card. */
  function evidence(parent: HTMLElement, locs: SourceLocation[]): void {
    if (!locs.length) return;
    const d = h("details", { class: "ev" }, parent);
    const s = h("summary", {}, d);
    icon(s, IC.go);
    h("span", {}, s, locs.length + " source" + (locs.length === 1 ? "" : "s"));
    const box = h("div", { class: "files" }, d);
    siteList(box, locs, "sources");
  }
  /** Operation line; an HTTP method is coloured like callmap. */
  function opItem(ul: HTMLElement, op: string): void {
    const li = h("li", { title: op }, ul);
    h("span", { class: "m", "aria-hidden": "true" }, li);
    const t = h("span", {}, li);
    const m = /^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS|ANY)\s+(.*)$/.exec(op);
    if (m) {
      h("span", { class: "hm hm-" + m[1].toLowerCase() }, t, m[1]);
      t.appendChild(document.createTextNode(" " + m[2]));
    } else t.textContent = op;
  }
  /** One connection card: arrow, the other side (click to follow), optional sub line, tags, operations, sources. */
  function connCard(ul: HTMLElement, o: { out: boolean; label: string; onGo: () => void; via?: string; tags: [string, string][]; ops: string[]; locs: SourceLocation[] }): void {
    const li = h("li", { class: "conn" }, ul);
    const b = h("button", { type: "button", class: "to", title: (o.out ? "Calls " : "Called by ") + o.label + ": show details" }, li);
    arrow(b, o.out);
    h("b", {}, b, o.label);
    const go = h("span", { class: "go", "aria-hidden": "true" }, b);
    icon(go, IC.go);
    b.addEventListener("click", o.onGo);
    if (o.via) h("div", { class: "via" }, li, o.via);
    if (o.tags.length) {
      const tg = h("div", { class: "tags" }, li);
      for (const [cls, text] of o.tags) h("span", { class: "tag " + cls }, tg, text);
    }
    if (o.ops.length) {
      const ops = h("ul", { class: "ops" }, li);
      for (const op of o.ops) opItem(ops, op);
    }
    evidence(li, o.locs);
  }
  /** "If this fails": services that depend on these nodes, directly or through other services. */
  function impactSection(start: string[]): void {
    const imp = impactOf(graph, start);
    const n = imp.direct.length + imp.indirect.length;
    const s = section(body, "If this fails", n ? n + " service" + (n === 1 ? "" : "s") + " affected" : "nothing in this map calls it");
    if (!n) return;
    const item = (ul: HTMLElement, gid: string, chain?: string[]) => {
      const li = h("li", { class: "conn" }, ul);
      const b = h("button", { type: "button", class: "to", title: "Show " + groupLabel(graph, gid) }, li);
      arrow(b, false, !!chain);
      h("b", {}, b, groupLabel(graph, gid));
      const go = h("span", { class: "go", "aria-hidden": "true" }, b);
      icon(go, IC.go);
      b.addEventListener("click", () => showGroup(gid));
      if (chain && chain.length) h("div", { class: "via" }, li, "through " + chain.map((x) => groupLabel(graph, x)).join(" \u2192 "));
    };
    if (imp.direct.length) {
      h("div", { class: "lvl" }, s, "Called directly (" + imp.direct.length + ")");
      const ul = h("ul", { class: "conns" }, s);
      for (const g of imp.direct) item(ul, g);
    }
    if (imp.indirect.length) {
      h("div", { class: "lvl" }, s, "Called indirectly (" + imp.indirect.length + ")");
      const ul = h("ul", { class: "conns" }, s);
      for (const x of imp.indirect) item(ul, x.id, x.via);
    }
  }
  function ambiguity(reasons: string[]): void {
    if (!reasons.length) return;
    const a = section(body, "Ambiguity", reasons.length);
    for (const r of reasons) h("p", { class: "ambig" }, a, r);
  }
  const confTag = (c: string): [string, string][] => (c === "exact" ? [] : [["conf-" + c, c]]);

  let body: HTMLElement = inspector;
  function openDrawer(): void {
    while (inspector.firstChild) inspector.removeChild(inspector.firstChild);
    if (!navigating) inspHist = [];
    inspector.hidden = false;
  }
  function startBody(): void {
    body = h("div", { class: "ibody" }, inspector);
  }

  function renderOverviewInspector(): void {
    const card = selCard ? ov.nodes.find((n) => n.id === selCard) : undefined;
    const oe = !card && selEdge ? ov.edges.find((e) => e.id === selEdge) : undefined;
    if (!card && !oe) {
      inspHist = [];
      inspector.hidden = true;
      return;
    }
    openDrawer();
    const onClose = () => {
      selEdge = null;
      selCard = null;
      applySelection();
    };
    if (card) {
      const pills: [string, string][] = [confPillOf(card.confidence)];
      if (card.warnings) pills.push(["warn", "\u26a0 " + card.warnings + " dynamic or ambiguous"]);
      if (isDiff && card.diffStatus && card.diffStatus !== "unchanged") pills.push(["diff-" + card.diffStatus, DIFF_WORD[card.diffStatus]]);
      const acts = drawerHead({ eyebrow: kindWord(card.kind) + " \u00b7 " + card.group, kind: card.kind, title: card.label, onClose, pills });
      acts.classList.add("split");
      const f = h("button", { type: "button", "aria-keyshortcuts": "F" }, acts, state.viewMode === "flow" && state.focus ? "Re-centre" : "Focus");
      keyHint(f, "F");
      f.addEventListener("click", () => enterFocusCard(card.id));
      if (nodes[card.focusId]) {
        const eb = h("button", { type: "button", "aria-keyshortcuts": "E" }, acts, "Endpoints");
        keyHint(eb, "E");
        eb.addEventListener("click", () => showEndpoints(card.id));
      }
      startBody();
      const p = card.ports;
      const bits = [p.grpc && p.grpc + " gRPC", p.http && p.http + " HTTP", p.graphql && p.graphql + " GraphQL", p.trpc && p.trpc + " tRPC", p.mcp && p.mcp + " MCP", p.handlers && p.handlers + " handlers", p.db && p.db + " DB"].filter(Boolean) as string[];
      props(section(body, "Details"), [
        ["Kind", kindWord(card.kind)],
        ["Layer", layerWord(card.layer)],
        ["Elements", String(card.members.length)],
        ["Ports", bits.join(" \u00b7 ")],
        ["Self-calls", card.selfCalls ? String(card.selfCalls) : ""],
        ["Diff", isDiff && card.diffStatus ? DIFF_WORD[card.diffStatus] : "", "diffv diff-" + (card.diffStatus || "unchanged")],
      ]);
      impactSection(card.members);
      const outs = ov.edges.filter((e) => e.source === card.id);
      const ins = ov.edges.filter((e) => e.target === card.id);
      const connList = (title: string, list: typeof ov.edges, out: boolean) => {
        if (!list.length) return;
        const ul = h("ul", { class: "conns" }, section(body, title, list.length));
        for (const e of list) {
          const otherId = out ? e.target : e.source;
          const other = ov.nodes.find((n) => n.id === otherId);
          const locs: SourceLocation[] = [];
          for (const id of e.edgeIds) for (const l of edges[id].locations) locs.push(l);
          const tags: [string, string][] = Object.keys(e.kinds).sort().map((k) => ["", edgeWord(k) + " \u00d7" + e.kinds[k]] as [string, string]);
          tags.push(...confTag(e.confidence));
          if (e.ambiguity.length) tags.push(["warn", "ambiguous"]);
          connCard(ul, { out, label: other ? other.label : otherId, onGo: () => show({ mode: "card", id: otherId }, true), via: other && other.kind !== "service" ? kindWord(other.kind) : "", tags, ops: e.ops.filter((o) => !/^(rpc|http|pub|sub|queries|reads|writes|uses)$/.test(o)), locs });
        }
      };
      connList("Calls", outs, true);
      connList("Called by", ins, false);
      const locs: SourceLocation[] = [];
      for (const m of card.members) for (const l of nodes[m].locations) locs.push(l);
      siteList(section(body, "Source locations", locs.length), locs, "locations");
    } else if (oe) {
      const a = ov.nodes.find((n) => n.id === oe.source);
      const b = ov.nodes.find((n) => n.id === oe.target);
      const pills: [string, string][] = [confPillOf(oe.confidence), ["", oe.count + " call site" + (oe.count === 1 ? "" : "s")]];
      if (isDiff && oe.diffStatus && oe.diffStatus !== "unchanged") pills.push(["diff-" + oe.diffStatus, DIFF_WORD[oe.diffStatus]]);
      const acts = drawerHead({ eyebrow: "Connection \u00b7 " + oe.label, kind: "edge", title: (a ? a.label : oe.source) + " \u2192 " + (b ? b.label : oe.target), onClose, pills });
      for (const [lbl, c] of [["Focus source", a], ["Focus target", b]] as const) {
        if (!c) continue;
        const bt = h("button", { type: "button" }, acts, lbl);
        bt.addEventListener("click", () => enterFocusCard(c.id));
      }
      startBody();
      props(section(body, "Details"), [
        ["From", a ? a.label : oe.source],
        ["To", b ? b.label : oe.target],
        ["Calls", oe.label],
        ["Diff", isDiff && oe.diffStatus ? DIFF_WORD[oe.diffStatus] : "", "diffv diff-" + (oe.diffStatus || "unchanged")],
      ]);
      if (oe.ops.length) {
        const ul = h("ul", { class: "ops" }, section(body, "Operations", oe.ops.length));
        for (const o of oe.ops) opItem(ul, o);
      }
      ambiguity(oe.ambiguity);
      const locs: SourceLocation[] = [];
      for (const id of oe.edgeIds) for (const l of edges[id].locations) locs.push(l);
      siteList(section(body, "Call sites", locs.length), locs, "call sites");
      const mem = section(body, "Member edges", oe.edgeIds.length);
      for (const id of oe.edgeIds.slice(0, 40)) {
        const e = edges[id];
        const txt = e.kind + " " + (nodes[e.source] ? displayName(nodes[e.source]) : e.source) + " \u2192 " + (nodes[e.target] ? displayName(nodes[e.target]) : e.target);
        h("p", { class: "memb mono conf-" + e.confidence, title: txt }, mem, txt);
      }
      if (oe.edgeIds.length > 40) h("p", { class: "muted" }, mem, "+" + (oe.edgeIds.length - 40) + " more");
    }
  }

  function renderInspector(): void {
    if (serviceMode()) {
      renderOverviewInspector();
      return;
    }
    const nid = state.selectedNodeId && has(state.selectedNodeId) ? state.selectedNodeId : null;
    const eid = !nid && selEdge && edges[selEdge] ? selEdge : null;
    if (!nid && !eid) {
      while (inspector.firstChild) inspector.removeChild(inspector.firstChild);
      inspHist = [];
      inspector.hidden = true;
      return;
    }
    openDrawer();
    const onClose = () => {
      selEdge = null;
      dispatch({ type: "SELECT_NODE", nodeId: null });
      applySelection();
    };
    if (nid) {
      const n = nodes[nid];
      const lm = layerMode(nodeLayer(nid));
      const pills: [string, string][] = [confPillOf(n.confidence)];
      if (lm !== "show") pills.push(["", "layer " + MODE_WORD[lm]]);
      if (isDiff) pills.push(["diff-" + (n.diffStatus || "unchanged"), DIFF_WORD[n.diffStatus || "unchanged"] + (n.blastRadius ? " (blast radius)" : "")]);
      const acts = drawerHead({ eyebrow: nodeWord(nid, n.kind) + " \u00b7 " + layerWord(nodeLayer(nid)), kind: n.kind, title: displayName(n), onClose, pills });
      const f = h("button", { type: "button", "aria-keyshortcuts": "F" }, acts, "Focus here");
      keyHint(f, "F");
      f.addEventListener("click", () => focusNode(nid));
      const r = h("button", { type: "button" }, acts, "Set as root");
      r.addEventListener("click", () => dispatch({ type: "SET_ROOT", nodeId: nid }));
      if (traceFrom && traceFrom !== nid && has(traceFrom)) {
        const t = h("button", { type: "button" }, acts, "Trace path from " + displayName(nodes[traceFrom]));
        t.addEventListener("click", () => {
          const from = traceFrom!;
          traceFrom = null;
          dispatch({ type: "SET_PATH_FOCUS", pathFocus: { from, to: nid, mode: "shortest" } });
        });
      } else {
        const t = h("button", { type: "button", class: "ghost", "aria-pressed": traceFrom === nid ? "true" : "false" }, acts, traceFrom === nid ? "Pick a target node\u2026" : "Trace path\u2026");
        t.setAttribute("title", "Trace path from here: then pick a target node");
        t.addEventListener("click", () => {
          traceFrom = traceFrom === nid ? null : nid;
          renderInspector();
        });
      }
      startBody();
      const rows: [string, string, string?][] = [
        ["Name", n.label !== displayName(n) ? n.label : "", "mono"],
        ["Service", n.service],
        ["Kind", nodeWord(nid, n.kind)],
        ["Layer", layerWord(nodeLayer(nid))],
        ["Group", n.groupKey || ""],
        ["Diff", isDiff ? DIFF_WORD[n.diffStatus || "unchanged"] + (n.blastRadius ? " (blast radius)" : "") : "", "diffv diff-" + (n.diffStatus || "unchanged")],
      ];
      if (n.meta) for (const mk of Object.keys(n.meta).sort()) rows.push([mk[0].toUpperCase() + mk.slice(1), String((n.meta as Record<string, unknown>)[mk])]);
      rows.push(["ID", n.id, "mono"]);
      props(section(body, "Details"), rows);
      // a service's dependents call what it owns (its routes, methods), not the service node itself
      const gid = groupIdOf(graph, nid);
      impactSection(n.kind === "service" ? Object.keys(nodes).filter((x) => groupIdOf(graph, x) === gid) : [nid]);
      if (n.confidence !== "exact") {
        const reasons: string[] = [];
        for (const x of (graph.incomingById[nid] || []).concat(graph.outgoingById[nid] || [])) {
          const rr = edges[x] && edges[x].ambiguityReason;
          if (rr && reasons.indexOf(rr) < 0) reasons.push(rr);
        }
        ambiguity(reasons);
      }
      const connList = (title: string, ids: string[], out: boolean) => {
        if (!ids.length) return;
        const ul = h("ul", { class: "conns" }, section(body, title, ids.length));
        for (const x of ids) {
          const e = edges[x];
          const otherId = out ? e.target : e.source;
          const other = nodes[otherId];
          const label = other ? displayName(other) : otherId;
          const op = opLabel(e, nodes[e.source], nodes[e.target]);
          const via = other && other.kind !== "service" && other.service !== n.service && other.service !== "unknown" ? "in " + other.service : "";
          const tags: [string, string][] = [["", edgeWord(e.kind) + (e.count && e.count > 1 ? " \u00d7" + e.count : "")]];
          tags.push(...confTag(e.confidence));
          if (e.ambiguityReason) tags.push(["warn", "ambiguous"]);
          connCard(ul, { out, label, onGo: () => show({ mode: "node", id: otherId }, true), via, tags, ops: op !== label && !/^(rpc|http|pub|sub|queries|reads|writes|uses)$/.test(op) ? [op] : [], locs: e.locations });
        }
      };
      connList("Calls", graph.outgoingById[nid] || [], true);
      connList("Called by", graph.incomingById[nid] || [], false);
      locList(section(body, "Source locations", n.locations.length), n.locations);
    } else if (eid) {
      const e = edges[eid];
      const from = nodes[e.source] ? displayName(nodes[e.source]) : e.source;
      const to = nodes[e.target] ? displayName(nodes[e.target]) : e.target;
      const pills: [string, string][] = [confPillOf(e.confidence)];
      if (isDiff) pills.push(["diff-" + (e.diffStatus || "unchanged"), DIFF_WORD[e.diffStatus || "unchanged"] + (e.blastRadius ? " (blast radius)" : "")]);
      const acts = drawerHead({ eyebrow: "Connection \u00b7 " + edgeWord(e.kind), kind: "edge", title: from + " \u2192 " + to, onClose, pills });
      for (const [lbl, id] of [["Select source", e.source], ["Select target", e.target]] as const) {
        const b = h("button", { type: "button" }, acts, lbl);
        b.addEventListener("click", () => {
          if (has(id)) {
            dispatch({ type: "SELECT_NODE", nodeId: id });
            applySelection();
            centerOn(id);
          }
        });
      }
      startBody();
      props(section(body, "Details"), [
        ["From", from],
        ["To", to],
        ["Operation", opLabel(e, nodes[e.source], nodes[e.target])],
        ["Kind", edgeWord(e.kind)],
        ["Layer", layerWord(layerOfEdge(e))],
        ["Calls", e.count !== undefined ? String(e.count) : ""],
        ["Diff", isDiff ? DIFF_WORD[e.diffStatus || "unchanged"] + (e.blastRadius ? " (blast radius)" : "") : "", "diffv diff-" + (e.diffStatus || "unchanged")],
        ["ID", e.id, "mono"],
      ]);
      ambiguity(e.ambiguityReason ? [e.ambiguityReason] : []);
      locList(section(body, "Source locations", e.locations.length), e.locations);
    }
  }

  /* ------------------------------ init ------------------------------ */
  window.addEventListener("hashchange", () => {
    applyHash();
  });
  const fromHash = applyHash();
  if (!fromHash) {
    if (!validState(state) && Object.keys(nodes).length) state = initialMindMapState(Object.keys(nodes).sort()[0]);
    render();
  } else if (lastKey === "") render();
  fit();
  if (state.focus && !serviceMode()) centerOn(state.focus.nodeId);
  applySelection();
  updateChrome();
  if (!fromHash) syncHash();
  (window as unknown as { __lscall: unknown }).__lscall = { getState: () => state, dispatch, getDiffFocus: () => diffFocus, setDiffFocus };
}

// The inline script sits after all markup it needs, so it can boot synchronously.
boot();
