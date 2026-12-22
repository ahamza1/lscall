import { createHash } from "node:crypto";
import { edgeLayer, layerOfId } from "../core/canonical.js";
import {
  CONFIDENCE_RANK,
  SCHEMA_VERSION,
  type CallEdge,
  type CallGraph,
  type CallNode,
  type Confidence,
  type FederationConflict,
  type FederationMeta,
  type SnapshotMeta,
} from "../core/types.js";
import { mergeLocations, stableStringify } from "../stitcher/stitch.js";
import { federationReport } from "./report.js";

/**
 * Cross-repo graph federation (Phase 3, M4).
 *
 * Stitching is purely by canonical id equality. Every input artifact gets a repo label (majority
 * `SourceLocation.repo`, ties -> lexicographically smallest; fallback: file name / parent dir).
 * Contributions are processed in (repo, path) order so the output is byte-identical regardless of
 * the order the artifacts were passed in.
 *
 * Conflict semantics (never a silent overwrite):
 * - node `kind` mismatch (placeholders ignored)                 -> field "kind"
 * - node `meta.method` / `meta.auth` set to different values    -> field "method" / "auth"
 * - grpc:/graphql:/kafka: id owned by services in >1 repo        -> field "owner"
 * In every case the winner's value is kept (highest confidence contributor with a concrete service,
 * ties -> (repo, path) order) and all values are recorded as sorted unique `repo=value` strings.
 */

export interface MergeInput {
  path: string;
  graph: CallGraph;
}

export interface MergeOptions {
  /** Informational for callers (CLI exit code); merging itself never fails on conflicts. */
  strictConflicts?: boolean;
  /** Override meta.generatedAt; default = max generatedAt of the inputs. */
  generatedAt?: string;
}

export interface MergeResult {
  graph: CallGraph;
  conflicts: FederationConflict[];
  warnings: string[];
}

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const sortedUnique = (xs: Iterable<string>) => [...new Set(xs)].sort(cmp);
const toPosix = (p: string) => p.replace(/\\/g, "/");

/** Fallback repo label from an artifact path: file name without extension, or the owning dir for `graph.json`. */
export function repoLabelFromPath(p: string): string {
  const parts = toPosix(p).split("/").filter((x) => x.length > 0 && x !== "." && x !== "..");
  const file = parts[parts.length - 1] ?? p;
  const stem = file.replace(/\.[^.]+$/, "") || file;
  if (stem !== "graph" && stem !== "federated") return stem;
  // `<repo>/.lscall/graph.json` -> `<repo>`
  const dirs = parts.slice(0, -1).filter((d) => d !== ".lscall");
  return dirs[dirs.length - 1] ?? stem;
}

/** Majority `SourceLocation.repo` across the artifact (ties -> smallest), else derived from the path. */
export function repoLabelOf(input: MergeInput): string {
  const counts = new Map<string, number>();
  const add = (locs: { repo: string }[] | undefined) => {
    for (const l of locs ?? []) if (l && typeof l.repo === "string" && l.repo) counts.set(l.repo, (counts.get(l.repo) ?? 0) + 1);
  };
  for (const n of Object.values(input.graph.nodesById ?? {})) add(n?.locations);
  for (const e of Object.values(input.graph.edgesById ?? {})) add(e?.locations);
  let best: string | undefined;
  let bestCount = 0;
  for (const repo of [...counts.keys()].sort(cmp)) {
    const c = counts.get(repo)!;
    if (c > bestCount) {
      best = repo;
      bestCount = c;
    }
  }
  return best ?? repoLabelFromPath(input.path);
}

interface Contribution<T> {
  repo: string;
  path: string;
  item: T;
}

const isPlaceholder = (n: CallNode) => n.kind === "service" && n.service === "unknown" && n.confidence === "dynamic" && n.label === n.id && !n.locations?.length;

/** Winner = highest-confidence contributor with a concrete service; otherwise highest-confidence overall. */
function pickWinner(cs: Contribution<CallNode>[]): Contribution<CallNode> {
  const best = (xs: Contribution<CallNode>[]) => xs.reduce((a, b) => (CONFIDENCE_RANK[b.item.confidence] > CONFIDENCE_RANK[a.item.confidence] ? b : a));
  const concrete = cs.filter((c) => c.item.service && c.item.service !== "unknown" && !isPlaceholder(c.item));
  if (concrete.length) return best(concrete);
  const real = cs.filter((c) => !isPlaceholder(c.item));
  return best(real.length ? real : cs);
}

function maxConfidence(xs: Confidence[]): Confidence {
  return xs.reduce((a, b) => (CONFIDENCE_RANK[b] > CONFIDENCE_RANK[a] ? b : a));
}

function conflict(id: string, scope: "node" | "edge", field: string, values: string[], kept: string, what: string): FederationConflict {
  return { id, scope, field, values: sortedUnique(values), message: `${what} differs across repos; kept "${kept}"` };
}

function mergeNodeContribs(id: string, cs: Contribution<CallNode>[], conflicts: FederationConflict[]): CallNode {
  const w = pickWinner(cs);
  const win = w.item;
  const out: CallNode = {
    id,
    kind: win.kind,
    label: win.label,
    service: win.service,
    confidence: maxConfidence(cs.map((c) => c.item.confidence)),
    locations: cs.reduce((acc, c) => mergeLocations(acc, c.item.locations ?? []), [] as CallNode["locations"]),
    repos: sortedUnique(cs.map((c) => c.repo)),
  };
  const groupKey = win.groupKey ?? cs.find((c) => c.item.groupKey)?.item.groupKey;
  if (groupKey !== undefined) out.groupKey = groupKey;
  out.layer = win.layer ?? cs.find((c) => c.item.layer)?.item.layer ?? layerOfId(id);

  // kind mismatch (placeholder nodes created for dangling edges carry no information)
  const kinds = cs.filter((c) => !isPlaceholder(c.item));
  if (new Set(kinds.map((c) => c.item.kind)).size > 1) {
    conflicts.push(conflict(id, "node", "kind", kinds.map((c) => `${c.repo}=${c.item.kind}`), win.kind, "node kind"));
  }

  // meta: keep every field; method/auth mismatches become conflicts (winner's value kept)
  const order = [w, ...cs.filter((c) => c !== w).sort((a, b) => CONFIDENCE_RANK[b.item.confidence] - CONFIDENCE_RANK[a.item.confidence])];
  const meta: NonNullable<CallNode["meta"]> = {};
  for (const c of [...order].reverse()) Object.assign(meta, c.item.meta ?? {});
  delete meta.diffStatus;
  for (const field of ["method", "auth"] as const) {
    const setters = cs.filter((c) => c.item.meta?.[field] !== undefined);
    if (!setters.length) continue;
    const kept = order.find((c) => c.item.meta?.[field] !== undefined)!.item.meta![field]!;
    meta[field] = kept;
    if (new Set(setters.map((c) => c.item.meta![field])).size > 1) {
      conflicts.push(conflict(id, "node", field, setters.map((c) => `${c.repo}=${c.item.meta![field]}`), kept, `meta.${field}`));
    }
  }
  if (Object.keys(meta).length) out.meta = meta;
  return out;
}

function mergeEdgeContribs(id: string, cs: Contribution<CallEdge>[]): CallEdge {
  const first = cs[0].item;
  const confidence = maxConfidence(cs.map((c) => c.item.confidence));
  const out: CallEdge = {
    id,
    source: first.source,
    target: first.target,
    kind: first.kind,
    confidence,
    count: cs.reduce((n, c) => n + (typeof c.item.count === "number" ? c.item.count : c.item.locations?.length || 1), 0),
    locations: cs.reduce((acc, c) => mergeLocations(acc, c.item.locations ?? []), [] as CallEdge["locations"]),
    repos: sortedUnique(cs.map((c) => c.repo)),
  };
  if (confidence !== "exact") {
    const reason = cs.find((c) => c.item.confidence === confidence && c.item.ambiguityReason)?.item.ambiguityReason ?? cs.find((c) => c.item.ambiguityReason)?.item.ambiguityReason;
    if (reason) out.ambiguityReason = reason;
  }
  const rf = cs.flatMap((c) => c.item.resolvedFrom ?? []);
  if (rf.length) out.resolvedFrom = sortedUnique(rf);
  const layer = cs.find((c) => c.item.layer)?.item.layer;
  if (layer) out.layer = layer;
  const rule = cs.find((c) => c.item.rule)?.item.rule;
  if (rule) out.rule = rule;
  return out;
}

const OWNED_PREFIXES = ["grpc:", "graphql:", "kafka:", "trpc:", "mcp:"];

/** Owner services claimed per repo for OWNED_PREFIXES ids (route-style edges + `defines` edges). */
function ownerConflicts(perInput: { repo: string; graph: CallGraph }[], conflicts: FederationConflict[]) {
  const claims = new Map<string, Set<string>>(); // id -> "repo=service:x"
  const claim = (id: string, repo: string, owner: string) => {
    if (!OWNED_PREFIXES.some((p) => id.startsWith(p)) || id.includes("<dynamic>")) return;
    if (!claims.has(id)) claims.set(id, new Set());
    claims.get(id)!.add(`${repo}=${owner}`);
  };
  for (const { repo, graph } of perInput) {
    for (const e of Object.values(graph.edgesById ?? {})) {
      if (!e) continue;
      if (e.kind === "defines" && e.source.startsWith("service:")) claim(e.target, repo, e.source);
      // route-style server definition: `<op> --rpc_call|http_call--> service:<owner>` (not kafka consumes)
      if ((e.kind === "rpc_call" || e.kind === "http_call") && e.target.startsWith("service:") && !e.source.startsWith("kafka:")) claim(e.source, repo, e.target);
    }
  }
  for (const id of [...claims.keys()].sort(cmp)) {
    const values = sortedUnique(claims.get(id)!);
    const repos = new Set(values.map((v) => v.slice(0, v.indexOf("="))));
    if (repos.size > 1) {
      conflicts.push({ id, scope: "node", field: "owner", values, message: `defined by ${repos.size} repos (${[...repos].sort(cmp).join(", ")}); schema ownership is ambiguous` });
    }
  }
}

function compareVersions(a: string, b: string): number {
  const pa = a.split(/[.-]/);
  const pb = b.split(/[.-]/);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] ?? "";
    const y = pb[i] ?? "";
    const nx = Number(x);
    const ny = Number(y);
    const c = Number.isFinite(nx) && Number.isFinite(ny) && x !== "" && y !== "" ? nx - ny : cmp(x, y);
    if (c) return c;
  }
  return 0;
}

export function federatedDigest(g: Pick<CallGraph, "nodesById" | "edgesById">, repos: string[]): string {
  return createHash("sha256").update(stableStringify({ nodes: g.nodesById, edges: g.edgesById, repos })).digest("hex");
}

export function mergeGraphs(inputs: MergeInput[], opts: MergeOptions = {}): MergeResult {
  if (!inputs.length) throw new Error("merge: at least one graph is required");
  const warnings: string[] = [];
  const conflicts: FederationConflict[] = [];

  const labelled = inputs
    .map((i) => ({ path: toPosix(i.path), graph: i.graph, repo: repoLabelOf(i) }))
    .sort((a, b) => cmp(a.repo, b.repo) || cmp(a.path, b.path) || cmp(a.graph.meta?.contentDigest ?? "", b.graph.meta?.contentDigest ?? ""));

  // duplicate repo labels
  const byRepo = new Map<string, string[]>();
  for (const l of labelled) byRepo.set(l.repo, [...(byRepo.get(l.repo) ?? []), l.path]);
  for (const [repo, paths] of byRepo) {
    if (paths.length > 1) warnings.push(`duplicate repo label "${repo}" for ${sortedUnique(paths).join(", ")}; merged anyway`);
  }

  // schemaVersion
  const versions = sortedUnique(labelled.map((l) => String(l.graph.meta?.schemaVersion ?? 1)));
  if (versions.length > 1) {
    warnings.push(`schemaVersion mismatch: ${sortedUnique(labelled.map((l) => `${l.path}=${l.graph.meta?.schemaVersion ?? 1}`)).join(", ")}; output uses ${SCHEMA_VERSION}`);
  }
  for (const l of labelled) {
    if ((l.graph.meta?.schemaVersion ?? 1) > SCHEMA_VERSION) warnings.push(`${l.path} has schemaVersion ${l.graph.meta.schemaVersion} (newer than ${SCHEMA_VERSION}); unknown fields kept as-is`);
  }

  // collect contributions
  const nodeContribs = new Map<string, Contribution<CallNode>[]>();
  const edgeContribs = new Map<string, Contribution<CallEdge>[]>();
  for (const l of labelled) {
    for (const id of Object.keys(l.graph.nodesById ?? {}).sort(cmp)) {
      const n = l.graph.nodesById[id];
      if (!n) continue;
      const item: CallNode = { ...n, id, layer: n.layer ?? layerOfId(id) };
      if (!nodeContribs.has(id)) nodeContribs.set(id, []);
      nodeContribs.get(id)!.push({ repo: l.repo, path: l.path, item });
    }
    for (const id of Object.keys(l.graph.edgesById ?? {}).sort(cmp)) {
      const e = l.graph.edgesById[id];
      if (!e) continue;
      const ls = l.graph.nodesById?.[e.source]?.layer ?? layerOfId(e.source);
      const lt = l.graph.nodesById?.[e.target]?.layer ?? layerOfId(e.target);
      const item: CallEdge = { ...e, id, layer: e.layer ?? edgeLayer(ls, lt) };
      if (!edgeContribs.has(id)) edgeContribs.set(id, []);
      edgeContribs.get(id)!.push({ repo: l.repo, path: l.path, item });
    }
  }

  const nodes = new Map<string, CallNode>();
  for (const id of [...nodeContribs.keys()].sort(cmp)) nodes.set(id, mergeNodeContribs(id, nodeContribs.get(id)!, conflicts));
  const edges = new Map<string, CallEdge>();
  for (const id of [...edgeContribs.keys()].sort(cmp)) edges.set(id, mergeEdgeContribs(id, edgeContribs.get(id)!));

  // never drop an edge: add placeholders for dangling endpoints
  for (const e of edges.values()) {
    for (const id of [e.source, e.target]) {
      if (!nodes.has(id)) nodes.set(id, { id, kind: "service", label: id, service: "unknown", confidence: "dynamic", locations: [], layer: layerOfId(id), repos: e.repos });
    }
  }
  for (const e of edges.values()) e.layer ??= edgeLayer(nodes.get(e.source)!.layer!, nodes.get(e.target)!.layer!);

  ownerConflicts(labelled, conflicts);

  const nodesById: Record<string, CallNode> = {};
  for (const id of [...nodes.keys()].sort(cmp)) nodesById[id] = nodes.get(id)!;
  const edgesById: Record<string, CallEdge> = {};
  for (const id of [...edges.keys()].sort(cmp)) edgesById[id] = edges.get(id)!;
  const outgoingById: Record<string, string[]> = {};
  const incomingById: Record<string, string[]> = {};
  for (const id of Object.keys(nodesById)) {
    outgoingById[id] = [];
    incomingById[id] = [];
  }
  for (const id of Object.keys(edgesById)) {
    const e = edgesById[id];
    outgoingById[e.source].push(id);
    incomingById[e.target].push(id);
  }

  const repos = sortedUnique(labelled.map((l) => l.repo));
  const sortedConflicts = conflicts.sort((a, b) => cmp(a.id, b.id) || cmp(a.field, b.field) || cmp(a.scope, b.scope) || cmp(a.values.join("\n"), b.values.join("\n")));

  const graph: CallGraph = { meta: {} as SnapshotMeta, nodesById, edgesById, outgoingById, incomingById };

  // dynamic sinks + orphan summary
  for (const sink of ["http:ANY:<dynamic>", "kafka:<dynamic>"]) {
    if (!nodesById[sink]) continue;
    const from = sortedUnique(incomingById[sink].concat(outgoingById[sink]).flatMap((eid) => edgesById[eid].repos ?? []));
    warnings.push(`dynamic sink ${sink} has ${incomingById[sink].length + outgoingById[sink].length} edge(s) from ${from.join(", ") || "unknown"}; these cannot be stitched`);
  }
  const rep = federationReport(graph);
  if (rep.unmatchedCalls.length || rep.uncalledEndpoints.length) {
    warnings.push(`orphans: ${rep.unmatchedCalls.length} unmatched call target(s) with no server/consumer in any repo, ${rep.uncalledEndpoints.length} endpoint(s)/topic(s) nobody calls`);
  }

  const sourceArtifacts: FederationMeta["sourceArtifacts"] = labelled
    .map((l) => {
      const a: FederationMeta["sourceArtifacts"][number] = { path: l.path, repo: l.repo, contentDigest: l.graph.meta?.contentDigest ?? "" };
      if (l.graph.meta?.commitSha) a.commitSha = l.graph.meta.commitSha;
      return a;
    })
    .sort((a, b) => cmp(a.path, b.path) || cmp(a.repo, b.repo) || cmp(a.contentDigest, b.contentDigest));

  const generatedAt = opts.generatedAt ?? labelled.map((l) => l.graph.meta?.generatedAt ?? "").reduce((a, b) => (b > a ? b : a), "");
  const toolVersion = labelled.map((l) => l.graph.meta?.toolVersion ?? "0.0.0").reduce((a, b) => (compareVersions(b, a) > 0 ? b : a));
  const languages = sortedUnique(labelled.flatMap((l) => l.graph.meta?.languages ?? []));

  graph.meta = {
    schemaVersion: SCHEMA_VERSION,
    generatedAt,
    contentDigest: federatedDigest(graph, repos),
    toolVersion,
    coverage: {
      filesScanned: labelled.reduce((n, l) => n + (l.graph.meta?.coverage?.filesScanned ?? 0), 0),
      unresolvedCount: labelled.reduce((n, l) => n + (l.graph.meta?.coverage?.unresolvedCount ?? 0), 0),
    },
    federation: { repos, sourceArtifacts, conflicts: sortedConflicts, warnings: sortedUnique(warnings) },
  };
  if (languages.length) graph.meta.languages = languages;

  return { graph, conflicts: sortedConflicts, warnings: graph.meta.federation!.warnings };
}
