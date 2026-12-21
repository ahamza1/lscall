import type { CallEdge, CallNode } from "../../core/types.js";
import type { ExtractContext, ExtractResult, Unresolved } from "../types.js";

/**
 * Post-extraction reconciliation of gRPC server ownership.
 *
 * A `.proto` file is a contract, not proof of who serves it: services commonly vendor copies of a
 * shared proto (to generate stubs), and monorepos keep protos in a code-less `protos/` folder. The
 * proto extractor still emits one `grpc:X --rpc_call--> service:<dir of the .proto>` claim per copy;
 * this pass decides, per rpc X, which claims survive:
 *
 * 1. Code-backed claims (a server edge with a non-`.proto` location: Go/Java/Python/C#/Node server
 *    registrations) win: every proto-only claim for X is dropped, and X's node takes the code owner.
 * 2. Without code, proto claims are dropped for services whose code CALLS X (client-side copies)
 *    and, when several claims remain, for services with no source code at all (shared `protos/`).
 * 3. Exactly one claim left -> kept (Phase 2 behaviour). Several left -> none kept: X's node becomes
 *    `service: "unknown"`, `dynamic`, keeping every proto location, plus an unresolved entry naming
 *    the copies. None left -> X's proto node is dropped when some service calls X (the call edges
 *    keep it), else kept as an unknown-owner dynamic node.
 *
 * Proto-only service nodes (all locations in `.proto` files) whose claims were all dropped are
 * removed. Pure and deterministic; results are returned unchanged when nothing applies.
 */
const SOURCE_EXT = /\.(?:[cm]?[jt]sx?|py|go|java|kts?|cs)$/;
const isProtoLoc = (l: { file: string }) => l.file.endsWith(".proto");
const protoOnly = (x: { locations: { file: string }[] }) => x.locations.length > 0 && x.locations.every(isProtoLoc);

export function reconcileProtoOwnership(ctx: ExtractContext, names: string[], results: ExtractResult[]): ExtractResult[] {
  const pi = names.indexOf("proto");
  if (pi < 0) return results;

  const withCode = new Set<string>();
  for (const f of ctx.files) if (SOURCE_EXT.test(f) && !f.endsWith(".d.ts")) withCode.add(ctx.serviceOf(f));

  const codeOwners = new Map<string, Set<string>>(); // rpc id -> services with a code-backed server
  const callers = new Map<string, Set<string>>(); // rpc id -> calling services
  const add = (m: Map<string, Set<string>>, k: string, v: string) => (m.get(k) ?? m.set(k, new Set()).get(k)!).add(v);
  for (const r of results) {
    for (const e of r.edges) {
      if (e.kind !== "rpc_call") continue;
      if (e.source.startsWith("grpc:") && e.target.startsWith("service:") && !protoOnly(e)) add(codeOwners, e.source, e.target.slice(8));
      if (e.source.startsWith("service:") && e.target.startsWith("grpc:")) add(callers, e.target, e.source.slice(8));
    }
  }

  const proto = results[pi];
  const claims = new Map<string, CallEdge[]>(); // rpc id -> proto-only server claims
  for (const e of proto.edges) {
    if (e.kind === "rpc_call" && e.source.startsWith("grpc:") && e.target.startsWith("service:") && protoOnly(e)) {
      (claims.get(e.source) ?? claims.set(e.source, []).get(e.source)!).push(e);
    }
  }
  if (claims.size === 0) return results;

  const keepEdge = new Set<string>();
  const owner = new Map<string, string | null>(); // rpc id -> final owner (null = unknown), only for decided ids
  const dropNode = new Set<string>();
  const unresolved: Unresolved[] = [];
  for (const [id, list] of [...claims].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    const code = codeOwners.get(id);
    if (code?.size) {
      for (const e of list) if (code.has(e.target.slice(8))) keepEdge.add(e.id);
      owner.set(id, [...code].sort()[0]);
      continue;
    }
    let left = list.filter((e) => !callers.get(id)?.has(e.target.slice(8)));
    // several copies: a code-less folder (shared `protos/`) is not a server; a lone proto still is
    if (left.length > 1) left = left.filter((e) => withCode.has(e.target.slice(8)));
    if (left.length === 1) {
      keepEdge.add(left[0].id);
      owner.set(id, left[0].target.slice(8));
      continue;
    }
    owner.set(id, null);
    if (left.length === 0 && callers.get(id)?.size) {
      dropNode.add(id);
      continue;
    }
    const copies = [...new Set(list.flatMap((e) => e.locations.map((l) => l.file)))].sort();
    const at = list[0].locations[0];
    unresolved.push({
      file: at.file,
      line: at.line,
      reason:
        left.length > 1
          ? `gRPC ${id.slice(5)}: declared in ${copies.length} .proto copies (${copies.join(", ")}) and no server implementation found; owner unknown`
          : `gRPC ${id.slice(5)}: no server implementation found; declared only in ${copies.join(", ")}`,
    });
  }

  const keptOwners = new Set<string>();
  const edges = proto.edges.filter((e) => {
    if (!claims.has(e.source) || !protoOnly(e) || e.kind !== "rpc_call" || !e.target.startsWith("service:")) return true;
    if (!keepEdge.has(e.id)) return false;
    keptOwners.add(e.target);
    return true;
  });
  for (const r of results) for (const e of r === proto ? edges : r.edges) {
    keptOwners.add(e.source);
    keptOwners.add(e.target);
  }
  const nodes: CallNode[] = [];
  for (const n of proto.nodes) {
    if (n.kind === "service" && protoOnly(n) && !keptOwners.has(n.id)) continue;
    if (n.kind === "rpc" && owner.has(n.id)) {
      if (dropNode.has(n.id)) continue;
      const o = owner.get(n.id)!;
      nodes.push(o === null ? { ...n, service: "unknown", confidence: "dynamic" } : { ...n, service: o });
      continue;
    }
    nodes.push(n);
  }
  const out = [...results];
  out[pi] = { ...proto, nodes, edges, unresolved: [...proto.unresolved, ...unresolved].sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : a.line - b.line)) };
  return out;
}

/** The standard gRPC health-checking protocol: operational boilerplate, not architecture. */
const isHealthRpc = (id: string) => id.startsWith("grpc:grpc.health.v1.");

/**
 * Post-ownership classification of gRPC boilerplate (run after reconcileProtoOwnership):
 * - self-calls: `service:S --rpc_call--> grpc:X` where S itself serves X (code-backed) are, in
 *   practice, test or demo clients shipped beside the server. They stay in the graph but are demoted
 *   to `inferred` with an ambiguityReason, so they no longer read as real dependencies.
 * - `grpc.health.v1.*` rpcs, and every edge touching them, get layer `telemetry` (hidden by default
 *   in the viewer, droppable with `--exclude-layers telemetry`), like other operational plumbing.
 * Pure and deterministic; results are returned unchanged when nothing applies.
 */
export function classifyGrpcBoilerplate(results: ExtractResult[]): ExtractResult[] {
  const served = new Set<string>(); // `${rpc}\0${service}` with a code-backed server
  for (const r of results) {
    for (const e of r.edges) {
      if (e.kind === "rpc_call" && e.source.startsWith("grpc:") && e.target.startsWith("service:") && !protoOnly(e)) served.add(`${e.source}\u0000${e.target}`);
    }
  }
  return results.map((r) => {
    let changed = false;
    const edges = r.edges.map((e) => {
      if (e.kind !== "rpc_call") return e;
      let out = e;
      if (isHealthRpc(e.source) || isHealthRpc(e.target)) out = { ...out, layer: "telemetry" };
      if (e.source.startsWith("service:") && served.has(`${e.target}\u0000${e.source}`)) {
        out = {
          ...out,
          confidence: e.confidence === "exact" ? "inferred" : e.confidence,
          ambiguityReason: `${e.source.slice(8)} calls an rpc it serves itself (likely a test or demo client)`,
        };
      }
      if (out !== e) changed = true;
      return out;
    });
    const nodes = r.nodes.map((n) => {
      if (n.kind !== "rpc" || !isHealthRpc(n.id) || n.layer === "telemetry") return n;
      changed = true;
      return { ...n, layer: "telemetry" as const };
    });
    return changed ? { ...r, nodes, edges } : r;
  });
}
