import type { CallEdge, CallGraph, CallNode } from "../core/types.js";

/**
 * Cross-repo stitch statistics + orphan diagnostics for a (federated) graph.
 *
 * - stitchedIds (headline metric): canonical endpoint ids (http:/grpc:/graphql:/kafka:/queue:/db:)
 *   contributed by 2+ repos. Each cross-repo join is counted exactly once; stitchedIdPairs breaks
 *   them down per unordered repo pair (an id shared by 3 repos counts once for each of its 3 pairs).
 * - stitchedNodes: any node (including service:) contributed by 2+ repos.
 * - crossRepoEdgeEndpoints: edges whose endpoints carry a repo the edge itself did not come from, i.e. the
 *   edge only connects to the rest of the estate because another repo contributed the same canonical
 *   id. Pairs are directional: a foreign repo on the source side counts `foreign -> edgeRepo`, on the
 *   target side `edgeRepo -> foreign` (so `web --http--> http:POST:/orders --http--> service:orders`
 *   counts two `web -> orders` edges).
 * - unmatchedCalls: http:/grpc:/graphql:/kafka: targets that are called/published to but have no
 *   server (route-style edge to a service) / consumer in any repo. `<dynamic>` sinks are listed
 *   separately in dynamicSinks.
 * - uncalledEndpoints: routes/rpcs/graphql ops with a server but no caller, topics with consumers but
 *   no publisher.
 */
export interface RepoPairCount {
  from: string;
  to: string;
  edges: number;
}

export interface FederationReport {
  repos: string[];
  nodes: number;
  edges: number;
  /** Headline: sorted canonical endpoint ids contributed by 2+ repos (each join counted once). */
  stitchedIds: string[];
  /** stitchedIds per unordered repo pair (a < b), sorted by (a, b). */
  stitchedIdPairs: { a: string; b: string; ids: string[] }[];
  stitchedNodes: string[];
  /**
   * Edges touching a node that another repo also contributed. A stitch is normally seen from both
   * sides (caller edge + server edge), so this counts each join twice; use stitchedIds for joins.
   */
  crossRepoEdgeEndpoints: number;
  /** Directional per-pair counts of crossRepoEdgeEndpoints. */
  repoPairs: RepoPairCount[];
  unmatchedCalls: { id: string; callers: string[] }[];
  uncalledEndpoints: string[];
  dynamicSinks: { id: string; edges: number }[];
  conflicts: number;
  warnings: number;
}

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const sortedUnique = (xs: Iterable<string>) => [...new Set(xs)].sort(cmp);
const ENDPOINT_PREFIXES = ["http:", "grpc:", "graphql:", "kafka:", "trpc:", "mcp:"];
const STITCH_PREFIXES = ["http:", "grpc:", "graphql:", "kafka:", "queue:", "db:", "trpc:", "mcp:"];

function edgesOf(g: CallGraph, index: Record<string, string[]> | undefined, id: string, key: "source" | "target"): CallEdge[] {
  const ids = index?.[id];
  if (ids) return ids.map((eid) => g.edgesById[eid]).filter((e): e is CallEdge => !!e);
  return Object.values(g.edgesById).filter((e) => e[key] === id);
}

export function federationReport(g: CallGraph): FederationReport {
  const nodeIds = Object.keys(g.nodesById).sort(cmp);
  const edgeIds = Object.keys(g.edgesById).sort(cmp);
  const reposOf = (n: CallNode | undefined) => n?.repos ?? [];

  const stitchedNodes = nodeIds.filter((id) => reposOf(g.nodesById[id]).length > 1);

  const stitchedIds = stitchedNodes.filter((id) => STITCH_PREFIXES.some((p) => id.startsWith(p)));
  const idPairs = new Map<string, string[]>();
  for (const id of stitchedIds) {
    const rs = sortedUnique(reposOf(g.nodesById[id]));
    for (let i = 0; i < rs.length; i++)
      for (let j = i + 1; j < rs.length; j++) {
        const k = `${rs[i]}\u0000${rs[j]}`;
        idPairs.set(k, [...(idPairs.get(k) ?? []), id]);
      }
  }
  const stitchedIdPairs = [...idPairs.keys()].sort(cmp).map((k) => {
    const [a, b] = k.split("\u0000");
    return { a, b, ids: idPairs.get(k)! };
  });

  let crossRepoEdgeEndpoints = 0;
  const pairs = new Map<string, number>();
  for (const eid of edgeIds) {
    const e = g.edgesById[eid];
    const own = new Set(e.repos ?? []);
    if (!own.size) continue;
    const srcForeign = reposOf(g.nodesById[e.source]).filter((r) => !own.has(r));
    const tgtForeign = reposOf(g.nodesById[e.target]).filter((r) => !own.has(r));
    if (!srcForeign.length && !tgtForeign.length) continue;
    crossRepoEdgeEndpoints++;
    const keys = new Set<string>();
    for (const r of own) {
      for (const f of srcForeign) keys.add(`${f}\u0000${r}`);
      for (const f of tgtForeign) keys.add(`${r}\u0000${f}`);
    }
    for (const k of keys) pairs.set(k, (pairs.get(k) ?? 0) + 1);
  }
  const repoPairs = [...pairs.keys()].sort(cmp).map((k) => {
    const [from, to] = k.split("\u0000");
    return { from, to, edges: pairs.get(k)! };
  });

  const unmatchedCalls: FederationReport["unmatchedCalls"] = [];
  const uncalledEndpoints: string[] = [];
  const dynamicSinks: FederationReport["dynamicSinks"] = [];
  for (const id of nodeIds) {
    if (!ENDPOINT_PREFIXES.some((p) => id.startsWith(p))) continue;
    const incoming = edgesOf(g, g.incomingById, id, "target");
    const outgoing = edgesOf(g, g.outgoingById, id, "source");
    if (id.includes("<dynamic>")) {
      dynamicSinks.push({ id, edges: incoming.length + outgoing.length });
      continue;
    }
    const isTopic = id.startsWith("kafka:");
    const callers = isTopic ? incoming.filter((e) => e.kind === "publishes") : incoming.filter((e) => e.kind === "http_call" || e.kind === "rpc_call");
    const servers = isTopic ? outgoing.filter((e) => e.kind === "consumes") : outgoing.filter((e) => (e.kind === "http_call" || e.kind === "rpc_call") && e.target.startsWith("service:"));
    const defined = servers.length > 0 || incoming.some((e) => e.kind === "defines");
    if (callers.length && !defined) unmatchedCalls.push({ id, callers: sortedUnique(callers.map((e) => e.source)) });
    else if (defined && !callers.length) uncalledEndpoints.push(id);
  }

  return {
    repos: g.meta.federation?.repos ?? sortedUnique(nodeIds.flatMap((id) => reposOf(g.nodesById[id]))),
    nodes: nodeIds.length,
    edges: edgeIds.length,
    stitchedIds,
    stitchedIdPairs,
    stitchedNodes,
    crossRepoEdgeEndpoints,
    repoPairs,
    unmatchedCalls,
    uncalledEndpoints,
    dynamicSinks,
    conflicts: g.meta.federation?.conflicts.length ?? 0,
    warnings: g.meta.federation?.warnings.length ?? 0,
  };
}

/** Plain-text rendering of a federation report for the CLI. */
export function formatFederationReport(r: FederationReport, g?: CallGraph): string {
  const lines: string[] = [];
  lines.push(`stitched ids: ${r.stitchedIds.length}`);
  for (const p of r.stitchedIdPairs) lines.push(`  ${p.a} <-> ${p.b}: ${p.ids.length} (${p.ids.join(", ")})`);
  lines.push(`repos (${r.repos.length}): ${r.repos.join(", ") || "-"}`);
  lines.push(`nodes: ${r.nodes}  edges: ${r.edges}  stitched nodes: ${r.stitchedNodes.length}  cross-repo edge endpoints: ${r.crossRepoEdgeEndpoints} (each join counted per side)`);
  if (r.repoPairs.length) {
    lines.push("cross-repo edge endpoints by repo pair:");
    for (const p of r.repoPairs) lines.push(`  ${p.from} -> ${p.to}: ${p.edges}`);
  }
  if (r.unmatchedCalls.length) {
    lines.push(`unmatched calls (${r.unmatchedCalls.length}, no server/consumer in any repo):`);
    for (const u of r.unmatchedCalls) lines.push(`  ${u.id}  <- ${u.callers.join(", ")}`);
  }
  if (r.uncalledEndpoints.length) {
    lines.push(`uncalled endpoints/topics (${r.uncalledEndpoints.length}):`);
    for (const id of r.uncalledEndpoints) lines.push(`  ${id}`);
  }
  if (r.dynamicSinks.length) {
    lines.push("dynamic sinks (cannot be stitched):");
    for (const d of r.dynamicSinks) lines.push(`  ${d.id}: ${d.edges} edge(s)`);
  }
  const fed = g?.meta.federation;
  if (fed?.conflicts.length) {
    lines.push(`conflicts (${fed.conflicts.length}):`);
    for (const c of fed.conflicts) lines.push(`  [${c.field}] ${c.id}: ${c.values.join(", ")} - ${c.message}`);
  }
  if (fed?.warnings.length) {
    lines.push(`warnings (${fed.warnings.length}):`);
    for (const w of fed.warnings) lines.push(`  ${w}`);
  }
  return lines.join("\n");
}
