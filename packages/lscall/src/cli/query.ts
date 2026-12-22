/**
 * `lscall focus` and `lscall endpoints`: read-only queries over an existing graph.json (no rescan, no network).
 * They are the text/JSON counterparts of the viewer's Focus and Endpoints views and reuse the same pure
 * projections (core/overview.ts), so the CLI and the viewer cannot disagree.
 *
 * Output is deterministic (sorted, no timestamps) and JSON carries a versioned `schema`.
 */
import { resolve } from "node:path";
import type { Command } from "commander";
import { layerOfId, rpcProtocol } from "../core/canonical.js";
import {
  GROUP_ORDER,
  defaultFocusId,
  displayName,
  groupIdOf,
  groupLabel,
  impactOf,
  projectOverview,
  projectServiceFocus,
  type OverviewEdge,
  type OverviewNode,
} from "../core/overview.js";
import { CONFIDENCE_RANK, DEFAULT_HIDDEN_LAYERS, LAYERS, type CallGraph, type CallNode, type Confidence, type Layer, type NodeKind } from "../core/types.js";
import { closeMatches, loadGraph, parseLayerList } from "./commands-extra.js";

export type OutputFormat = "text" | "json";

export const FOCUS_SCHEMA = "lscall.focus/1";
export const ENDPOINTS_SCHEMA = "lscall.endpoints/1";

/** Cap on operation names listed per edge; the full count is always reported. */
const MAX_OPS = 12;

function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

// ------------------------------------------------------------------ shared helpers

export interface GraphInfo {
  contentDigest: string;
  commitSha?: string;
  toolVersion: string;
  schemaVersion: number;
}

function graphInfo(graph: CallGraph): GraphInfo {
  const m = graph.meta;
  const info: GraphInfo = { contentDigest: m.contentDigest, toolVersion: m.toolVersion, schemaVersion: m.schemaVersion };
  if (m.commitSha) info.commitSha = m.commitSha;
  return info;
}

function hiddenLayersOf(raw: string | undefined): Layer[] {
  return raw === undefined ? DEFAULT_HIDDEN_LAYERS.slice().sort(cmp) : parseLayerList(raw, "--hide-layers");
}

function positiveInt(raw: string | number | undefined, flag: string, def: number, max = Number.MAX_SAFE_INTEGER): number {
  if (raw === undefined) return def;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > max) throw new Error(`${flag} must be an integer from 1 to ${max === Number.MAX_SAFE_INTEGER ? "a large number" : max} (got "${raw}").`);
  return n;
}

function parseFormat(raw: string | undefined): OutputFormat {
  const f = raw ?? "text";
  if (f !== "text" && f !== "json") throw new Error(`--format must be "text" or "json" (got "${raw}").`);
  return f;
}

export interface Evidence {
  repo?: string;
  file: string;
  line: number;
}

function evidenceOf(graph: CallGraph, edgeIds: string[], max: number): { items: Evidence[]; more: number } {
  const seen = new Map<string, Evidence>();
  for (const eid of edgeIds) {
    for (const l of graph.edgesById[eid]?.locations ?? []) {
      const key = `${l.repo}\u0000${l.file}\u0000${l.line}`;
      if (!seen.has(key)) seen.set(key, l.repo ? { repo: l.repo, file: l.file, line: l.line } : { file: l.file, line: l.line });
    }
  }
  const all = [...seen.values()].sort((a, b) => cmp(a.file, b.file) || a.line - b.line || cmp(a.repo ?? "", b.repo ?? ""));
  return { items: all.slice(0, max), more: Math.max(0, all.length - max) };
}

function evidenceText(ev: Evidence, federated: boolean): string {
  return `${federated && ev.repo ? `${ev.repo}:` : ""}${ev.file}:${ev.line}`;
}

// ------------------------------------------------------------------ focus

export interface FocusOptions {
  /** Service name, node id or unique substring; absent => list the overview. */
  target?: string;
  depth?: number;
  hideLayers?: string;
  limit?: number;
  evidence?: number;
  impact?: boolean;
}

export interface NodeSummary {
  id: string;
  label: string;
  kind: NodeKind;
  group: string;
  layer: Layer;
  confidence: Confidence;
  warnings: number;
  diffStatus?: string;
}

export interface FocusSubject extends NodeSummary {
  members: number;
  selfCalls: number;
  ports: OverviewNode["ports"];
  callers: number;
  callees: number;
}

export interface FocusLink {
  fromId: string;
  from: string;
  toId: string;
  to: string;
  ops: string[];
  opsMore: number;
  kinds: Record<string, number>;
  count: number;
  confidence: Confidence;
  ambiguity: string[];
  evidence: Evidence[];
  evidenceMore: number;
  diffStatus?: string;
}

export interface FocusEntry extends NodeSummary {
  hop: number;
  /** Edges that connect this node towards the focus (a caller's edges point at the next hop in). */
  links: FocusLink[];
}

export interface FocusReport {
  schema: typeof FOCUS_SCHEMA;
  mode: "focus";
  graph: GraphInfo;
  depth: number;
  hiddenLayers: Layer[];
  focus: FocusSubject;
  callers: FocusEntry[];
  callees: FocusEntry[];
  truncated: { callers: number; callees: number };
  impact?: { direct: string[]; indirect: { service: string; via: string[] }[] };
}

export interface OverviewReport {
  schema: typeof FOCUS_SCHEMA;
  mode: "overview";
  graph: GraphInfo;
  hiddenLayers: Layer[];
  defaultFocus: string | null;
  nodes: (NodeSummary & { callers: number; callees: number; ports: OverviewNode["ports"]; selfCalls: number })[];
  truncated: number;
}

export interface QueryError {
  schema: typeof FOCUS_SCHEMA | typeof ENDPOINTS_SCHEMA;
  error: { code: "not_found" | "ambiguous"; message: string; candidates: { id: string; label: string }[] };
}

export type FocusResult =
  | { ok: true; report: FocusReport | OverviewReport; text: string }
  | { ok: false; error: QueryError; text: string };

function summary(n: OverviewNode): NodeSummary {
  const s: NodeSummary = { id: n.id, label: n.label, kind: n.kind, group: n.group, layer: n.layer, confidence: n.confidence, warnings: n.warnings };
  if (n.diffStatus) s.diffStatus = n.diffStatus;
  return s;
}

type Resolved = { kind: "ok"; id: string } | { kind: "ambiguous"; ids: string[] } | { kind: "none"; ids: string[] };

/** Resolve a user-supplied name to an overview card: exact id, service name, member node id, label, then substring. */
export function resolveFocusTarget(graph: CallGraph, nodes: OverviewNode[], wanted: string): Resolved {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  if (byId.has(wanted)) return { kind: "ok", id: wanted };
  if (byId.has(`service:${wanted}`)) return { kind: "ok", id: `service:${wanted}` };
  if (Object.prototype.hasOwnProperty.call(graph.nodesById, wanted)) {
    const g = groupIdOf(graph, wanted);
    if (byId.has(g)) return { kind: "ok", id: g };
  }
  const w = wanted.toLowerCase();
  const pick = (pred: (n: OverviewNode) => boolean): Resolved | null => {
    const hits = nodes.filter(pred).map((n) => n.id).sort(cmp);
    if (hits.length === 1) return { kind: "ok", id: hits[0] };
    if (hits.length > 1) return { kind: "ambiguous", ids: hits };
    return null;
  };
  const exactLabel = pick((n) => n.label.toLowerCase() === w);
  if (exactLabel) return exactLabel;
  const partial = pick((n) => n.label.toLowerCase().includes(w) || n.id.toLowerCase().includes(w) || n.members.some((m) => m.toLowerCase().includes(w)));
  if (partial) return partial;
  const close = closeMatches(graph, wanted, 5)
    .map((id) => groupIdOf(graph, id))
    .filter((id) => byId.has(id));
  return { kind: "none", ids: [...new Set(close)].sort(cmp) };
}

function linkOf(graph: CallGraph, e: OverviewEdge, evMax: number): FocusLink {
  const ev = evidenceOf(graph, e.edgeIds, evMax);
  const link: FocusLink = {
    fromId: e.source,
    from: groupLabel(graph, e.source),
    toId: e.target,
    to: groupLabel(graph, e.target),
    ops: e.ops.slice(0, MAX_OPS),
    opsMore: Math.max(0, e.ops.length - MAX_OPS),
    kinds: e.kinds,
    count: e.count,
    confidence: e.confidence,
    ambiguity: e.ambiguity,
    evidence: ev.items,
    evidenceMore: ev.more,
  };
  if (e.diffStatus) link.diffStatus = e.diffStatus;
  return link;
}

function errorResult(schema: QueryError["schema"], code: QueryError["error"]["code"], message: string, candidates: { id: string; label: string }[]): FocusResult & { ok: false } {
  const lines = [`lscall: ${message}`];
  for (const c of candidates) lines.push(`  ${c.label}  (${c.id})`);
  return { ok: false, error: { schema, error: { code, message, candidates } }, text: lines.join("\n") };
}

export function runFocus(graph: CallGraph, opts: FocusOptions): FocusResult {
  const depth = opts.depth ?? 2;
  const limit = opts.limit ?? 25;
  const evMax = opts.evidence ?? 3;
  const hiddenLayers = hiddenLayersOf(opts.hideLayers);
  const info = graphInfo(graph);
  const federated = !!graph.meta.federation;
  const ov = projectOverview(graph, { hiddenLayers, dimmedLayers: [], filters: {} });

  if (opts.target === undefined) {
    const sorted = ov.nodes.slice().sort((a, b) => GROUP_ORDER.indexOf(a.group) - GROUP_ORDER.indexOf(b.group) || cmp(a.label.toLowerCase(), b.label.toLowerCase()) || cmp(a.id, b.id));
    const shown = sorted.slice(0, limit);
    const report: OverviewReport = {
      schema: FOCUS_SCHEMA,
      mode: "overview",
      graph: info,
      hiddenLayers,
      defaultFocus: defaultFocusId(ov),
      nodes: shown.map((n) => ({ ...summary(n), callers: n.callers, callees: n.callees, ports: n.ports, selfCalls: n.selfCalls })),
      truncated: Math.max(0, sorted.length - shown.length),
    };
    return { ok: true, report, text: overviewText(report) };
  }

  const r = resolveFocusTarget(graph, ov.nodes, opts.target);
  const label = (id: string) => ({ id, label: groupLabel(graph, id) });
  if (r.kind === "none") {
    return errorResult(FOCUS_SCHEMA, "not_found", `no service or node matches "${opts.target}". Run \`lscall focus\` with no argument to list them.${r.ids.length ? " Did you mean:" : ""}`, r.ids.map(label));
  }
  if (r.kind === "ambiguous") {
    return errorResult(FOCUS_SCHEMA, "ambiguous", `"${opts.target}" matches ${r.ids.length} nodes; use one of these ids or a longer name:`, r.ids.map(label));
  }

  const sf = projectServiceFocus(ov, r.id, depth);
  if (!sf) return errorResult(FOCUS_SCHEMA, "not_found", `"${opts.target}" is not visible with the current layer filter (hidden: ${hiddenLayers.join(", ") || "none"}). Try --hide-layers none.`, []);
  const byId = new Map(ov.nodes.map((n) => [n.id, n]));
  const subject = byId.get(r.id)!;
  const entryOf = (n: OverviewNode): FocusEntry => {
    const hop = sf.hop[n.id];
    // Links point towards the focus: a callee is the target of its link, a caller the source.
    const towards = sf.edges.filter((e) => (hop > 0 ? e.target === n.id : e.source === n.id)).sort((a, b) => cmp(a.id, b.id));
    return { ...summary(n), hop, links: towards.map((e) => linkOf(graph, e, evMax)) };
  };
  const callersAll = sf.nodes.filter((n) => sf.hop[n.id] < 0).sort((a, b) => sf.hop[b.id] - sf.hop[a.id]); // nearest first
  const calleesAll = sf.nodes.filter((n) => sf.hop[n.id] > 0);
  const report: FocusReport = {
    schema: FOCUS_SCHEMA,
    mode: "focus",
    graph: info,
    depth,
    hiddenLayers,
    focus: { ...summary(subject), members: subject.members.length, selfCalls: subject.selfCalls, ports: subject.ports, callers: subject.callers, callees: subject.callees },
    callers: callersAll.slice(0, limit).map(entryOf),
    callees: calleesAll.slice(0, limit).map(entryOf),
    truncated: { callers: Math.max(0, callersAll.length - limit), callees: Math.max(0, calleesAll.length - limit) },
  };
  if (opts.impact) {
    const imp = impactOf(graph, subject.members);
    report.impact = {
      direct: imp.direct.map((g) => groupLabel(graph, g)),
      indirect: imp.indirect.map((x) => ({ service: groupLabel(graph, x.id), via: x.via.map((g) => groupLabel(graph, g)) })),
    };
  }
  return { ok: true, report, text: focusText(report, federated) };
}

function portsText(p: OverviewNode["ports"]): string {
  const parts: string[] = [];
  if (p.http) parts.push(`http ${p.http}`);
  if (p.grpc) parts.push(`grpc ${p.grpc}`);
  if (p.graphql) parts.push(`graphql ${p.graphql}`);
  if (p.trpc) parts.push(`trpc ${p.trpc}`);
  if (p.mcp) parts.push(`mcp ${p.mcp}`);
  if (p.handlers) parts.push(`handlers ${p.handlers}`);
  if (p.db) parts.push(`db ${p.db}`);
  return parts.join(", ");
}

function overviewText(r: OverviewReport): string {
  const out: string[] = [`${plural(r.nodes.length + r.truncated, "node")} (hidden layers: ${r.hiddenLayers.join(", ") || "none"})`];
  let group = "";
  for (const n of r.nodes) {
    if (n.group !== group) {
      group = n.group;
      out.push("", `${group}:`);
    }
    const bits = [`${n.callers} in`, `${n.callees} out`];
    const ports = portsText(n.ports);
    if (ports) bits.push(ports);
    if (n.warnings) bits.push(plural(n.warnings, "warning"));
    out.push(`  ${n.label}  [${n.id}]  ${n.confidence}  ${bits.join(" · ")}`);
  }
  if (r.truncated) out.push("", `... ${r.truncated} more (raise --limit)`);
  if (r.defaultFocus) out.push("", `Try: lscall focus ${groupLabelOf(r, r.defaultFocus)}`);
  return out.join("\n");
}

function groupLabelOf(r: OverviewReport, id: string): string {
  return r.nodes.find((n) => n.id === id)?.label ?? id;
}

function linkText(l: FocusLink, federated: boolean): string[] {
  const kinds = Object.keys(l.kinds).sort(cmp).map((k) => `${k} x${l.kinds[k]}`).join(", ");
  const ops = l.ops.length ? `${l.ops.join(", ")}${l.opsMore ? ` (+${l.opsMore} more)` : ""}` : "(no named operation)";
  const lines = [`    ${l.from} -> ${l.to}: ${ops}`, `      ${kinds} · ${l.confidence}${l.diffStatus && l.diffStatus !== "unchanged" ? ` · ${l.diffStatus}` : ""}`];
  for (const a of l.ambiguity) lines.push(`      ! ${a}`);
  if (l.evidence.length) lines.push(`      at ${l.evidence.map((e) => evidenceText(e, federated)).join(", ")}${l.evidenceMore ? ` (+${l.evidenceMore} more)` : ""}`);
  return lines;
}

function focusText(r: FocusReport, federated: boolean): string {
  const f = r.focus;
  const head = [`${f.label}  [${f.kind} · ${f.group} · ${f.confidence}]`];
  const ports = portsText(f.ports);
  const facts = [`${f.callers} in`, `${f.callees} out`];
  if (ports) facts.push(ports);
  if (f.selfCalls) facts.push(plural(f.selfCalls, "self-call"));
  if (f.warnings) facts.push(plural(f.warnings, "warning"));
  const out: string[] = [...head, `  ${facts.join(" · ")}`, `  id ${f.id} · depth ${r.depth} · hidden layers: ${r.hiddenLayers.join(", ") || "none"}`];
  const section = (title: string, entries: FocusEntry[], more: number) => {
    out.push("", `${title} (${entries.length + more})`);
    if (!entries.length) out.push("  none");
    for (const e of entries) {
      out.push(`  ${e.label}  [${e.kind} · ${e.group} · hop ${e.hop > 0 ? "+" : ""}${e.hop}]${e.warnings ? `  ${plural(e.warnings, "warning")}` : ""}`);
      for (const l of e.links) out.push(...linkText(l, federated));
    }
    if (more) out.push(`  ... ${more} more (raise --limit)`);
  };
  section("Callers", r.callers, r.truncated.callers);
  section("Callees", r.callees, r.truncated.callees);
  if (r.impact) {
    out.push("", "Impact (services that break if this fails)");
    out.push(`  direct: ${r.impact.direct.join(", ") || "none"}`);
    for (const x of r.impact.indirect) out.push(`  indirect: ${x.service} (via ${x.via.join(" <- ") || "?"})`);
    if (!r.impact.indirect.length) out.push("  indirect: none");
  }
  return out.join("\n");
}

// ------------------------------------------------------------------ endpoints

export type EndpointType = "http" | "grpc" | "graphql" | "trpc" | "mcp" | "topic";
const TYPE_ORDER: EndpointType[] = ["http", "grpc", "graphql", "trpc", "mcp", "topic"];
const TYPE_OF_KIND: Partial<Record<NodeKind, EndpointType>> = { route: "http", graphql_op: "graphql", queue: "topic" };

export interface EndpointsOptions {
  /** Only operations owned by this service (topics: ones it publishes to or consumes). */
  service?: string;
  kind?: string;
  calledBy?: string;
  orphans?: boolean;
  unowned?: boolean;
  minConfidence?: string;
  hideLayers?: string;
  limit?: number;
  evidence?: number;
}

export interface EndpointRow {
  id: string;
  type: EndpointType;
  label: string;
  owner: string | null;
  layer: Layer;
  confidence: Confidence;
  /** Services that call this operation (http/grpc/graphql). */
  callers?: string[];
  /** Services that publish to / consume from this topic. */
  producers?: string[];
  consumers?: string[];
  /** `unowned`, `uncalled`, `no-producer`, `no-consumer`. */
  flags: string[];
  diffStatus?: string;
  evidence: Evidence[];
  evidenceMore: number;
}

export interface EndpointsReport {
  schema: typeof ENDPOINTS_SCHEMA;
  graph: GraphInfo;
  filters: { service?: string; kind?: string; calledBy?: string; orphans: boolean; unowned: boolean; minConfidence?: Confidence; hiddenLayers: Layer[] };
  /** Rows matching the filters before `limit` was applied. */
  total: number;
  /** `trpc` and `mcp` are present only when there are any. */
  counts: Record<"http" | "grpc" | "graphql" | "topic", number> & Partial<Record<EndpointType, number>>;
  rows: EndpointRow[];
  truncated: number;
}

function serviceSet(names: Iterable<string>): string[] {
  return [...new Set(names)].sort(cmp);
}

export function runEndpoints(graph: CallGraph, opts: EndpointsOptions): { report: EndpointsReport; text: string } {
  const limit = opts.limit ?? 100;
  const evMax = opts.evidence ?? 3;
  const hiddenLayers = hiddenLayersOf(opts.hideLayers);
  const hidden = new Set<Layer>(hiddenLayers);
  let kind: EndpointType | undefined;
  if (opts.kind !== undefined) {
    if (TYPE_ORDER.indexOf(opts.kind as EndpointType) < 0) throw new Error(`--kind must be one of ${TYPE_ORDER.join(", ")} (got "${opts.kind}").`);
    kind = opts.kind as EndpointType;
  }
  let minRank = 0;
  let minConfidence: Confidence | undefined;
  if (opts.minConfidence !== undefined) {
    if (!(opts.minConfidence in CONFIDENCE_RANK)) throw new Error(`--min-confidence must be one of exact, inferred, dynamic (got "${opts.minConfidence}").`);
    minConfidence = opts.minConfidence as Confidence;
    minRank = CONFIDENCE_RANK[minConfidence];
  }
  const federated = !!graph.meta.federation;
  const svcOf = (id: string): string | undefined => graph.nodesById[id]?.service;

  const rows: EndpointRow[] = [];
  for (const id of Object.keys(graph.nodesById).sort(cmp)) {
    const n: CallNode = graph.nodesById[id];
    const type = n.kind === "rpc" ? rpcProtocol(id) : TYPE_OF_KIND[n.kind];
    if (!type || (kind && type !== kind)) continue;
    const layer = n.layer ?? layerOfId(id);
    if (hidden.has(layer)) continue;
    const incoming = (graph.incomingById[id] ?? []).map((eid) => graph.edgesById[eid]).filter(Boolean);
    const outgoing = (graph.outgoingById[id] ?? []).map((eid) => graph.edgesById[eid]).filter(Boolean);
    const row: EndpointRow = { id, type, label: displayName(n), owner: null, layer, confidence: n.confidence, flags: [], evidence: [], evidenceMore: 0 };
    const edgeIds: string[] = [];
    if (type === "topic") {
      row.producers = serviceSet(incoming.filter((e) => e.kind === "publishes").map((e) => svcOf(e.source) ?? "unknown"));
      row.consumers = serviceSet(outgoing.filter((e) => e.kind === "consumes").map((e) => svcOf(e.target) ?? "unknown"));
      if (!row.producers.length) row.flags.push("no-producer");
      if (!row.consumers.length) row.flags.push("no-consumer");
      for (const e of [...incoming, ...outgoing]) edgeIds.push(e.id);
    } else {
      row.owner = n.service && n.service !== "unknown" ? n.service : null;
      const calls = incoming.filter((e) => e.kind !== "defines");
      row.callers = serviceSet(calls.map((e) => svcOf(e.source) ?? "unknown"));
      if (row.owner === null) row.flags.push("unowned");
      else if (!row.callers.length) row.flags.push("uncalled");
      for (const e of calls) edgeIds.push(e.id);
    }
    if (n.diffStatus) row.diffStatus = n.diffStatus;
    // Definition sites first; fall back to the call sites when the node has no location of its own.
    const defs = new Map<string, Evidence>();
    for (const l of n.locations) defs.set(`${l.repo}\u0000${l.file}\u0000${l.line}`, l.repo ? { repo: l.repo, file: l.file, line: l.line } : { file: l.file, line: l.line });
    if (defs.size) {
      const all = [...defs.values()].sort((a, b) => cmp(a.file, b.file) || a.line - b.line || cmp(a.repo ?? "", b.repo ?? ""));
      row.evidence = all.slice(0, evMax);
      row.evidenceMore = Math.max(0, all.length - evMax);
    } else {
      const ev = evidenceOf(graph, edgeIds, evMax);
      row.evidence = ev.items;
      row.evidenceMore = ev.more;
    }
    rows.push(row);
  }

  const wantSvc = opts.service?.toLowerCase();
  const wantCaller = opts.calledBy?.toLowerCase();
  const has = (list: string[] | undefined, w: string) => (list ?? []).some((s) => s.toLowerCase() === w);
  const matched = rows.filter((r) => {
    if (CONFIDENCE_RANK[r.confidence] < minRank) return false;
    if (wantSvc && !(r.owner?.toLowerCase() === wantSvc || has(r.producers, wantSvc) || has(r.consumers, wantSvc))) return false;
    if (wantCaller && !(has(r.callers, wantCaller) || has(r.producers, wantCaller))) return false;
    if (opts.unowned && !r.flags.includes("unowned")) return false;
    if (opts.orphans && !r.flags.some((f) => f === "uncalled" || f === "no-producer" || f === "no-consumer")) return false;
    return true;
  });
  matched.sort((a, b) => TYPE_ORDER.indexOf(a.type) - TYPE_ORDER.indexOf(b.type) || cmp(a.id, b.id));
  const counts: EndpointsReport["counts"] = { http: 0, grpc: 0, graphql: 0, topic: 0 };
  for (const r of matched) counts[r.type] = (counts[r.type] ?? 0) + 1;
  const shown = matched.slice(0, limit);
  const filters: EndpointsReport["filters"] = { orphans: !!opts.orphans, unowned: !!opts.unowned, hiddenLayers };
  if (opts.service) filters.service = opts.service;
  if (kind) filters.kind = kind;
  if (opts.calledBy) filters.calledBy = opts.calledBy;
  if (minConfidence) filters.minConfidence = minConfidence;
  const report: EndpointsReport = { schema: ENDPOINTS_SCHEMA, graph: graphInfo(graph), filters, total: matched.length, counts, rows: shown, truncated: Math.max(0, matched.length - shown.length) };
  return { report, text: endpointsText(report, federated) };
}

function endpointsText(r: EndpointsReport, federated: boolean): string {
  const out: string[] = [`${plural(r.total, "endpoint")} (${TYPE_ORDER.filter((t) => r.counts[t]).map((t) => `${t} ${r.counts[t]}`).join(", ") || "none"})`];
  let type = "";
  for (const row of r.rows) {
    if (row.type !== type) {
      type = row.type;
      out.push("", `${type.toUpperCase()}:`);
    }
    const bits: string[] = [];
    if (row.type === "topic") {
      bits.push(`producers: ${row.producers?.join(", ") || "none"}`, `consumers: ${row.consumers?.join(", ") || "none"}`);
    } else {
      bits.push(`owner: ${row.owner ?? "unresolved"}`, `called by: ${row.callers?.join(", ") || "nobody"}`);
    }
    bits.push(row.confidence);
    if (row.diffStatus && row.diffStatus !== "unchanged") bits.push(row.diffStatus);
    out.push(`  ${row.label}  [${row.id}]`, `    ${bits.join(" · ")}`);
    if (row.flags.length) out.push(`    ! ${row.flags.join(", ")}`);
    if (row.evidence.length) out.push(`    at ${row.evidence.map((e) => evidenceText(e, federated)).join(", ")}${row.evidenceMore ? ` (+${row.evidenceMore} more)` : ""}`);
  }
  if (r.truncated) out.push("", `... ${r.truncated} more (raise --limit)`);
  return out.join("\n");
}

// ------------------------------------------------------------------ CLI wiring

function fail(e: unknown): never {
  console.error(`lscall: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
}

const json = (v: unknown) => JSON.stringify(v, null, 2);

export function registerQuery(program: Command): void {
  program
    .command("focus [target]")
    .description("Show what a service or node calls and who calls it (text or JSON). No target lists everything.")
    .option("--graph <file>", "input graph JSON", ".lscall/graph.json")
    .option("--depth <k>", "hop radius 1-3 (default 2)")
    .option("--format <fmt>", "text | json (default text)")
    .option("--hide-layers <list>", `comma-separated layers to hide (${LAYERS.join(", ")}); "none" shows all (default ${DEFAULT_HIDDEN_LAYERS.join(",")})`)
    .option("--limit <n>", "max callers and callees listed (default 25)")
    .option("--evidence <n>", "file:line citations per edge (default 3)")
    .option("--impact", "also list services that break if the target fails")
    .action((target: string | undefined, o: { graph: string; depth?: string; format?: string; hideLayers?: string; limit?: string; evidence?: string; impact?: boolean }) => {
      let res: FocusResult;
      let format: OutputFormat;
      try {
        format = parseFormat(o.format);
        const graph = loadGraph(resolve(process.cwd(), o.graph));
        res = runFocus(graph, {
          target,
          depth: positiveInt(o.depth, "--depth", 2, 3),
          hideLayers: o.hideLayers,
          limit: positiveInt(o.limit, "--limit", 25),
          evidence: positiveInt(o.evidence, "--evidence", 3),
          impact: o.impact === true,
        });
      } catch (e) {
        fail(e);
      }
      if (res.ok) {
        console.log(format === "json" ? json(res.report) : res.text);
        return;
      }
      if (format === "json") console.log(json(res.error));
      else console.error(res.text);
      process.exitCode = 2;
    });

  program
    .command("endpoints [service]")
    .description("List HTTP routes, gRPC methods, GraphQL operations and topics with their owners and callers (text or JSON)")
    .option("--graph <file>", "input graph JSON", ".lscall/graph.json")
    .option("--format <fmt>", "text | json (default text)")
    .option("--kind <kind>", "http | grpc | graphql | topic")
    .option("--called-by <service>", "only operations this service calls (topics: publishes to)")
    .option("--orphans", "only operations nobody calls, and topics missing a producer or consumer")
    .option("--unowned", "only operations called but not served by any scanned service")
    .option("--min-confidence <tier>", "exact | inferred | dynamic: hide anything less certain")
    .option("--hide-layers <list>", `comma-separated layers to hide (${LAYERS.join(", ")}); "none" shows all (default ${DEFAULT_HIDDEN_LAYERS.join(",")})`)
    .option("--limit <n>", "max rows (default 100)")
    .option("--evidence <n>", "file:line citations per row (default 3)")
    .action(
      (
        service: string | undefined,
        o: { graph: string; format?: string; kind?: string; calledBy?: string; orphans?: boolean; unowned?: boolean; minConfidence?: string; hideLayers?: string; limit?: string; evidence?: string },
      ) => {
        try {
          const format = parseFormat(o.format);
          const graph = loadGraph(resolve(process.cwd(), o.graph));
          const { report, text } = runEndpoints(graph, {
            service,
            kind: o.kind,
            calledBy: o.calledBy,
            orphans: o.orphans === true,
            unowned: o.unowned === true,
            minConfidence: o.minConfidence,
            hideLayers: o.hideLayers,
            limit: positiveInt(o.limit, "--limit", 100),
            evidence: positiveInt(o.evidence, "--evidence", 3),
          });
          console.log(format === "json" ? json(report) : text);
        } catch (e) {
          fail(e);
        }
      },
    );
}
