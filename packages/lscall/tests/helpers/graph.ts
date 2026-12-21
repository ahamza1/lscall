import type { CallEdge, CallGraph, CallNode, Confidence, NodeKind } from "../../src/core/types.js";

export interface MakeGraphOpts {
  /** node id -> partial overrides */
  nodes?: Record<string, Partial<Pick<CallNode, "kind" | "service" | "confidence" | "label">>>;
  /** "src>tgt" -> confidence */
  edgeConfidence?: Record<string, Confidence>;
  /** build in reverse insertion order (determinism tests) */
  reverse?: boolean;
}

export function makeGraph(pairs: [string, string][], opts: MakeGraphOpts = {}): CallGraph {
  const ids = new Set<string>();
  for (const [s, t] of pairs) {
    ids.add(s);
    ids.add(t);
  }
  for (const k of Object.keys(opts.nodes ?? {})) ids.add(k);
  let idList = Array.from(ids);
  let edgePairs = pairs.slice();
  if (opts.reverse) {
    idList = idList.reverse();
    edgePairs = edgePairs.reverse();
  }
  const nodesById: Record<string, CallNode> = {};
  for (const id of idList) {
    const o = opts.nodes?.[id] ?? {};
    nodesById[id] = {
      id,
      kind: (o.kind ?? "service") as NodeKind,
      label: o.label ?? id,
      service: o.service ?? "svc",
      confidence: o.confidence ?? "exact",
      locations: [],
    };
  }
  const edgesById: Record<string, CallEdge> = {};
  const outgoingById: Record<string, string[]> = {};
  const incomingById: Record<string, string[]> = {};
  for (const [s, t] of edgePairs) {
    const id = `${s}|http_call|${t}`;
    edgesById[id] = { id, source: s, target: t, kind: "http_call", confidence: opts.edgeConfidence?.[`${s}>${t}`] ?? "exact", locations: [] };
    (outgoingById[s] ??= []).push(id);
    (incomingById[t] ??= []).push(id);
  }
  for (const m of [outgoingById, incomingById]) for (const k of Object.keys(m)) m[k].sort();
  return {
    meta: { schemaVersion: 1, generatedAt: "", contentDigest: "", toolVersion: "t", coverage: { filesScanned: 0, unresolvedCount: 0 } },
    nodesById,
    edgesById,
    outgoingById,
    incomingById,
  };
}

export const eid = (s: string, t: string) => `${s}|http_call|${t}`;
