import { parseProto } from "../proto.js";
import type { ExtractContext } from "../types.js";

/**
 * Shared per-scan index of `.proto` services by short name, for language extractors that see only a
 * generated stub's short name (Python `XServiceStub`, C# `X.XBase`, Node `proto.X.service`).
 * Vendored copies of the same proto (same `pkg.Service`) collapse to one entry, with the rpcs merged.
 */
export interface ProtoLookup {
  /** Fully-qualified `pkg.Service`, or the bare short name when no proto defines it. */
  fqn: string;
  /** rpc names declared by the proto(s); empty when no proto was found. */
  rpcs: Set<string>;
  /** Why the result is not certain: no proto, or several packages define the short name. */
  reason?: string;
}

const cache = new WeakMap<ExtractContext, Map<string, Map<string, Set<string>>>>();

function index(ctx: ExtractContext): Map<string, Map<string, Set<string>>> {
  let m = cache.get(ctx);
  if (m) return m;
  m = new Map();
  for (const abs of ctx.files.filter((f) => f.endsWith(".proto"))) {
    let src: string;
    try {
      src = ctx.readText(abs);
    } catch {
      continue;
    }
    for (const svc of parseProto(src).services) {
      const byFqn = m.get(svc.name) ?? new Map<string, Set<string>>();
      const rpcs = byFqn.get(svc.fqn) ?? new Set<string>();
      for (const r of svc.rpcs) rpcs.add(r.name);
      byFqn.set(svc.fqn, rpcs);
      m.set(svc.name, byFqn);
    }
  }
  cache.set(ctx, m);
  return m;
}

/** Proto service for a short name. Deterministic: on a package clash, picks the first fqn in sort order. */
export function lookupProtoService(ctx: ExtractContext, short: string): ProtoLookup {
  const byFqn = index(ctx).get(short);
  if (!byFqn || byFqn.size === 0) return { fqn: short, rpcs: new Set(), reason: `no .proto in the scan defines service ${short}; package unknown` };
  const fqns = [...byFqn.keys()].sort();
  const fqn = fqns[0];
  return {
    fqn,
    rpcs: byFqn.get(fqn)!,
    ...(fqns.length > 1 ? { reason: `service ${short} is defined in several proto packages (${fqns.join(", ")})` } : {}),
  };
}

/** True when some proto in the scan defines this short service name. */
export function hasProtoService(ctx: ExtractContext, short: string): boolean {
  return (index(ctx).get(short)?.size ?? 0) > 0;
}
