import type { Resolved } from "../ts-shared.js";

/**
 * Route text that depends on a string parameter: `func Register(r *gin.Engine, prefix string)`,
 * `MapOrders(this IEndpointRouteBuilder g, string prefix)`. Shared by the Go and C# extractors.
 *
 * While a route path is resolved, such a parameter stands as a marker (scope + name). A scope is the function
 * declaring the parameter, or a loop over a literal collection. `bind` fills markers from the call that passed
 * the router, so prefix and router stay paired; `expand` fills the rest from every known call of the scope, one
 * result per call. A parameter nobody passes becomes `${name}` with a problem, which callers report as inferred.
 */

/** Marker key -> value, one environment per call. */
export type Env = ReadonlyMap<string, Resolved>;
export const NO_ENV: Env = new Map();

const MARK = /\u0001([^\u0002\u0003]*)\u0003([^\u0002]*)\u0002/;
const MARKS = new RegExp(MARK.source, "g");
/** Results of one expand() call (cross products of nested helpers). */
const MAX_RESULTS = 128;

/** Reason of the unresolved entry that stands for the paths beyond a limit. */
export const tooMany = (n: number) => `more than ${n} possible route prefixes: the others are not listed`;

export const paramKey = (scope: string, name: string) => `${scope}\u0003${name}`;

export const paramMarker = (scope: string, name: string): Resolved => ({ text: `\u0001${paramKey(scope, name)}\u0002`, notes: [], problems: [], evidence: [] });

export const unknownParam = (name: string, why: string): Resolved => ({ text: "${" + name + "}", notes: [], problems: [`string parameter ${name} ${why}`], evidence: [] });

/** Replace the markers `value` knows; inserted text is not scanned again (it belongs to the caller). */
function substitute(r: Resolved, value: (key: string, scope: string, name: string) => Resolved | undefined): Resolved {
  if (!MARK.test(r.text)) return r;
  const used = new Map<string, Resolved>();
  const text = r.text.replace(MARKS, (mark, scope: string, name: string) => {
    const key = paramKey(scope, name);
    const v = used.get(key) ?? value(key, scope, name);
    if (!v) return mark;
    used.set(key, v);
    return v.text;
  });
  if (!used.size) return r;
  const all = [r, ...used.values()];
  return {
    text: text.replace(/\/{2,}/g, "/"),
    notes: all.flatMap((x) => x.notes),
    problems: all.flatMap((x) => x.problems),
    evidence: all.flatMap((x) => x.evidence ?? []),
  };
}

export const bind = (r: Resolved, env: Env): Resolved => (env.size ? substitute(r, (key) => env.get(key)) : r);

/** The environment of a call written in a context that has `outer`. */
export function nest(outer: Env, args: Env | undefined): Env {
  if (!args?.size) return outer;
  const out = new Map(outer);
  for (const [k, v] of args) out.set(k, bind(v, outer));
  return out;
}

export class ParamCalls {
  private readonly byScope = new Map<string, Env[]>();

  add(scope: string, env: Env): void {
    const list = this.byScope.get(scope);
    if (list) list.push(env);
    else this.byScope.set(scope, [env]);
  }

  has(scope: string): boolean {
    return this.byScope.has(scope);
  }

  /** `r` once per combination of known calls, without markers. `capped`: some combinations were left out. */
  expand(r: Resolved): { paths: Resolved[]; capped?: string } {
    const out = new Map<string, Resolved>();
    let capped = false;
    const visit = (x: Resolved, active: ReadonlySet<string>) => {
      if (out.size >= MAX_RESULTS) {
        capped = true;
        return;
      }
      const scope = MARK.exec(x.text)?.[1];
      if (scope === undefined) {
        const old = out.get(x.text);
        if (!old || old.notes.length + old.problems.length > x.notes.length + x.problems.length) out.set(x.text, x);
        return;
      }
      const envs = active.has(scope) ? [] : (this.byScope.get(scope) ?? []);
      const inner = new Set(active).add(scope);
      for (const env of envs.length ? envs : [NO_ENV]) {
        const why = active.has(scope) ? "depends on a recursive call" : "has no known value";
        visit(substitute(x, (key, s, name) => (s === scope ? (env.get(key) ?? unknownParam(name, why)) : undefined)), inner);
      }
    };
    visit(r, new Set());
    return { paths: [...out.values()], ...(capped ? { capped: tooMany(MAX_RESULTS) } : {}) };
  }
}
