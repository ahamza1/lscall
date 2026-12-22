import { dirname, sep } from "node:path";
import type { Resolved } from "../ts-shared.js";
import type { ExtractContext } from "../types.js";
import { bind, nest, tooMany, NO_ENV, ParamCalls, type Env } from "./route-params.js";

/**
 * Project-wide knowledge for the Go extractor (go.ts), one instance per ExtractContext.
 *
 * 1. Packages: import path -> directory (through the scan's go.mod files), declared package names, and
 *    string constants per package (`events.SubjectCreated` declared in another file).
 * 2. Declarations of the files that take part in routing: functions, methods, struct fields, package vars.
 *    The database/sql drivers each service opens.
 * 3. String parameters used in route paths: see route-params.ts.
 * 4. Router prefixes. A router expression is an *origin* plus a relative prefix. Origins are keyed by:
 *      A:<file>:<offset>   allocation (`chi.NewRouter()`)     L:<file>:<offset>  typed local
 *      P:<func>#<i>        parameter                          R:<func>           returned router
 *      F:<dir>#<T>.<f>     struct field                       V:<dir>#<name>     package variable
 *      C:<func>#<i>        parameter of the function literal that <func> returns
 *    `flow(to, from, prefix)`: `to` holds the value `from` + prefix (argument passing, returns, assignments).
 *    `mount(child, parent, prefix)`: requests reach `child` under `parent` + prefix (chi Mount, StripPrefix).
 *    solve(origin) enumerates every absolute prefix of an origin: one per caller / mount point.
 *    An origin without callers keeps an empty prefix plus its `unknown` reason, if it has one.
 *
 * Everything is keyed and iterated in ctx.files order, so results are deterministic.
 */

export type Framework = "gin" | "chi" | "echo" | "nethttp" | "mux" | "fiber";

export interface GoType {
  /** Directory of a package of the scan. */
  dir?: string;
  /** Import path (types of other packages). */
  module?: string;
  name: string;
}
export interface GoFunc {
  /** `<dir>#<name>` or `<dir>#<Recv>.<name>`. */
  key: string;
  dir: string;
  name: string;
  params: (GoType | undefined)[];
  /** `string` parameters: position -> name. */
  strings?: Map<number, string>;
  /** First router-typed result, else the first result. */
  result?: GoType;
}
export interface GoStruct {
  iface: boolean;
  fields: Map<string, GoType | undefined>;
  /** Names of embedded fields. */
  embeds: string[];
}
export interface GoPkgVar {
  type?: GoType;
  /** Set when the variable holds a router. */
  router?: { fw: Framework; unknown?: string };
}
export interface PrefixAlt {
  prefix: Resolved;
  /** Stands for prefixes beyond a limit: the reason to report. */
  capped?: string;
  /** String arguments of the calls the router came through. */
  env?: Env;
  unknown?: string;
}
/** Element type of a map or slice of routers. */
export interface RouterElement {
  fw: Framework;
  type: string;
}
interface Link {
  from: string;
  prefix: Resolved;
  /** String arguments of the call that passed the router. */
  args?: Env;
  weak?: boolean;
  /** Mounts only: applies to children of this framework. */
  fw?: Framework;
}

/** Parent of mounts whose prefix is an absolute path. */
export const ABSOLUTE = "";

export const emptyResolved = (): Resolved => ({ text: "", notes: [], problems: [], evidence: [] });

export function joinPrefix(a: Resolved, b: Resolved): Resolved {
  const at = a.text.replace(/\/+$/, "");
  const bt = b.text;
  const text = !at ? bt : !bt || bt === "/" ? at || "/" : at + (bt.startsWith("/") ? "" : "/") + bt;
  return { text, notes: [...a.notes, ...b.notes], problems: [...a.problems, ...b.problems], evidence: [...(a.evidence ?? []), ...(b.evidence ?? [])] };
}

/** Links followed per solve() before giving up (only call cycles can get near it). */
const SOLVE_BUDGET = 20000;

/** Values kept for one branched variable (n independent `if`s give 2^n prefixes). */
const MAX_BRANCHES = 32;

export class GoProject {
  /** go.mod modules, longest path first. */
  private readonly modules: { path: string; dir: string }[] = [];
  private readonly byDir = new Map<string, string[]>();
  private readonly pkgNames = new Map<string, string | undefined>();
  private readonly consts = new Map<string, Map<string, string>>();

  readonly funcs = new Map<string, GoFunc>();
  readonly methods = new Map<string, GoFunc[]>();
  readonly types = new Map<string, GoStruct>();
  readonly vars = new Map<string, GoPkgVar>();
  /** Names of functions returning a router type / of fields holding one (cheap pre-checks). */
  readonly routerResults = new Set<string>();
  readonly routerFields = new Set<string>();
  /** `<dir>#<T>` with an embedded router -> field name. */
  readonly routerEmbeds = new Map<string, string>();

  /** Collections of routers: `V:<dir>#<name>` / `F:<dir>#<T>.<field>` -> element type. */
  readonly routerMaps = new Map<string, RouterElement>();
  /** ServeHTTP methods that hand the request to a router (GoFunc.key). */
  readonly servers = new Set<string>();
  /** Functions returning a router or an http.Handler, and those of them that something refers to. */
  readonly makers = new Set<string>();
  readonly usedMakers = new Set<string>();

  /** Known calls of functions with string parameters, and loops over literal collections. */
  readonly params = new ParamCalls();
  /** Set while a route path is resolved: string parameters then resolve to markers. */
  marking = false;
  private readonly sqlDrivers = new Map<string, Set<string>>();
  private readonly flows = new Map<string, Link[]>();
  private readonly mounts = new Map<string, Link[]>();
  private readonly info = new Map<string, { fw: Framework; unknown?: string }>();
  private readonly solved = new Map<string, PrefixAlt[]>();
  private readonly joins = new Map<string, string>();
  /** Router allocation -> functions returning it. */
  private readonly returnedBy = new Map<string, Set<string>>();

  constructor(private readonly ctx: ExtractContext) {
    for (const f of ctx.files) {
      if (f.endsWith(".go") && !f.endsWith("_test.go")) {
        const d = dirname(f);
        const l = this.byDir.get(d);
        if (l) l.push(f);
        else this.byDir.set(d, [f]);
      } else if (f.endsWith(`${sep}go.mod`)) {
        const m = /^\s*module\s+"?([^\s"]+)/m.exec(this.read(f));
        if (m) this.modules.push({ path: m[1], dir: dirname(f) });
      }
    }
    this.modules.sort((a, b) => b.path.length - a.path.length || (a.dir < b.dir ? -1 : 1));
  }

  private read(f: string): string {
    try {
      return this.ctx.readText(f);
    } catch {
      return "";
    }
  }

  // ---------------------------------------------------------------- packages

  /** Directory of the module containing `abs` (undefined without a go.mod). */
  moduleDir(abs: string): string | undefined {
    let best: string | undefined;
    for (const m of this.modules) if ((abs === m.dir || abs.startsWith(m.dir + sep)) && (!best || m.dir.length > best.length)) best = m.dir;
    return best;
  }

  /** Directory of an imported package that is part of the scan. */
  dirOf(importPath: string, from: string): string | undefined {
    const own = this.moduleDir(from);
    let found: string | undefined;
    for (const m of this.modules) {
      if (importPath !== m.path && !importPath.startsWith(m.path + "/")) continue;
      const rest = importPath.slice(m.path.length + 1);
      const dir = rest ? m.dir + sep + rest.split("/").join(sep) : m.dir;
      if (!this.byDir.has(dir)) continue;
      if (m.dir === own) return dir;
      found ??= dir;
    }
    return found;
  }

  /** Name in the `package` clause of a directory. */
  packageName(dir: string): string | undefined {
    if (!this.pkgNames.has(dir)) {
      let name: string | undefined;
      for (const f of this.byDir.get(dir) ?? []) if ((name = /^\s*package\s+(\w+)/m.exec(this.read(f))?.[1])) break;
      this.pkgNames.set(dir, name);
    }
    return this.pkgNames.get(dir);
  }

  /** Value of a package-level string constant (literals and `+` of constants). */
  constant(dir: string, name: string, depth = 0): string | undefined {
    let m = this.consts.get(dir);
    if (!m) {
      m = new Map();
      for (const f of this.byDir.get(dir) ?? []) collectConsts(this.read(f), m);
      this.consts.set(dir, m);
    }
    const expr = m.get(name);
    if (expr === undefined || depth > 5) return undefined;
    let out = "";
    const re = /\s*(?:"((?:[^"\\]|\\.)*)"|`([^`]*)`|([A-Za-z_]\w*))\s*(\+|$)/y;
    for (;;) {
      const t = re.exec(expr);
      if (!t) return undefined;
      const part = t[1] !== undefined ? (t[1].includes("\\") ? undefined : t[1]) : (t[2] ?? this.constant(dir, t[3], depth + 1));
      if (part === undefined) return undefined;
      out += part;
      if (t[4] !== "+") return out;
    }
  }

  // ---------------------------------------------------------------- declarations

  addFunc(f: GoFunc, isMethod: boolean) {
    if (!this.funcs.has(f.key)) this.funcs.set(f.key, f);
    if (!isMethod) return;
    const l = this.methods.get(f.name);
    if (l) l.push(f);
    else this.methods.set(f.name, [f]);
  }

  struct(t: GoType | undefined): GoStruct | undefined {
    return t?.dir ? this.types.get(`${t.dir}#${t.name}`) : undefined;
  }

  /** Method of a type, promoted methods of embedded fields included. */
  method(t: GoType, name: string, depth = 0): GoFunc | undefined {
    if (!t.dir || depth > 5) return undefined;
    const own = this.funcs.get(`${t.dir}#${t.name}.${name}`);
    if (own) return own;
    const s = this.struct(t);
    for (const e of s?.embeds ?? []) {
      const ft = s!.fields.get(e);
      const m = ft && this.method(ft, name, depth + 1);
      if (m) return m;
    }
    return undefined;
  }

  /** Methods declared on a type, in declaration order. */
  methodsOf(t: GoType): GoFunc[] {
    const prefix = `${t.dir}#${t.name}.`;
    return [...this.funcs.values()].filter((f) => f.key.startsWith(prefix));
  }


  // ---------------------------------------------------------------- database/sql drivers

  sqlDriver(service: string, driver: string) {
    const s = this.sqlDrivers.get(service);
    if (s) s.add(driver);
    else this.sqlDrivers.set(service, new Set([driver]));
  }

  /** The database/sql driver a service opens, when there is exactly one. */
  onlySqlDriver(service: string): string | undefined {
    const s = this.sqlDrivers.get(service);
    return s?.size === 1 ? [...s][0] : undefined;
  }

  // ---------------------------------------------------------------- router origins

  note(origin: string, fw: Framework, unknown?: string) {
    if (!this.info.has(origin)) this.info.set(origin, { fw, ...(unknown ? { unknown } : {}) });
  }

  flow(to: string, from: string, prefix: Resolved, weak = false, args?: Env) {
    if (to === from) return;
    if (to.startsWith("R:") && from.startsWith("A:")) this.returnedBy.set(from, (this.returnedBy.get(from) ?? new Set()).add(to.slice(2)));
    push(this.flows, to, { from, prefix, ...(weak ? { weak } : {}), ...(args?.size ? { args } : {}) });
  }

  mount(child: string, parent: string, prefix: Resolved, fw?: Framework) {
    push(this.mounts, child, { from: parent, prefix, ...(fw ? { fw } : {}) });
  }

  hasFlow(origin: string): boolean {
    return this.flows.has(origin);
  }

  /**
   * Origin of a variable that holds one of several routers (branches). Equal alternatives share the origin, which
   * is the same in the recording and the extraction pass.
   */
  join(alts: { origin: string; prefix: Resolved }[], note: string): string {
    const id = alts.map((a) => `${a.origin}\u0001${a.prefix.text}`).join("\u0002");
    const key = this.joins.get(id) ?? `J:${this.joins.size}`;
    this.joins.set(id, key);
    if (!this.flows.has(key)) for (const a of alts) this.flow(key, a.origin, { ...a.prefix, notes: [...a.prefix.notes, note] });
    return key;
  }

  /** A router allocated in a function that returns it, when nothing in the scan refers to that function. */
  private unused(origin: string): string | undefined {
    const fns = this.returnedBy.get(origin);
    if (!fns || ![...fns].every((k) => this.makers.has(k) && !this.usedMakers.has(k))) return undefined;
    return `router returned by ${[...fns][0].replace(/^.*#/, "")}, which nothing in the scan calls: mount prefix unknown`;
  }

  private sources(o: string): Link[] {
    const all = this.flows.get(o) ?? [];
    const strong = all.filter((l) => !l.weak);
    return strong.length ? strong : all;
  }

  /** Move mounts from the expression that was mounted to the routers it can denote. */
  finish() {
    const pending = [...this.mounts];
    this.mounts.clear();
    for (const [child, links] of pending) {
      const leaves = new Set<string>();
      const seen = new Set<string>();
      const visit = (o: string) => {
        if (seen.has(o)) return;
        seen.add(o);
        const src = this.sources(o);
        if (!src.length) leaves.add(o);
        for (const l of src) visit(l.from);
      };
      visit(child);
      for (const leaf of leaves) for (const l of links) if (!l.fw || this.info.get(leaf)?.fw === l.fw) push(this.mounts, leaf, l);
    }
  }

  /** Every absolute prefix under which routes of `origin` are served (at least one). */
  solve(origin: string): PrefixAlt[] {
    const hit = this.solved.get(origin);
    if (hit) return hit;
    let budget = SOLVE_BUDGET;
    const base = (o: string): PrefixAlt => {
      const unknown = this.info.get(o)?.unknown ?? this.unused(o);
      return { prefix: emptyResolved(), ...(unknown ? { unknown } : {}) };
    };
    // recursive registration (`walk(g.Group("/x"))` inside walk) contributes its external callers only
    // results that no recursion or budget cut short are the same on every path
    const done = new Map<string, PrefixAlt[]>();
    let cuts = 0;
    const rec = (o: string, path: Set<string>): PrefixAlt[] => {
      if (o === ABSOLUTE) return [{ prefix: emptyResolved() }];
      let capped: string | undefined;
      const known = done.get(o);
      if (known) return known;
      const before = cuts;
      const flows = this.sources(o);
      const links = flows.length ? flows : (this.mounts.get(o) ?? []);
      if (!links.length) return [base(o)];
      path.add(o);
      const out = new Map<string, PrefixAlt>();
      // several results of one function, or several values of one package variable: only one of them is in use
      const oneOf = /^[RV]:/.test(o) && new Set(flows.map((l) => `${l.from}\u0000${l.prefix.text}`)).size > 1 ? [`one of several routers of ${o.replace(/^.*#/, "")}`] : [];
      for (const l of links) {
        if (path.has(l.from) || --budget < 0) {
          if (budget < 0) capped = tooMany(out.size);
          cuts++;
          continue;
        }
        for (const a of rec(l.from, path)) {
          if (a.capped) {
            capped = a.capped;
            continue;
          }
          const outer = a.env ?? NO_ENV;
          const env = nest(outer, l.args);
          // the passed router is written in the caller's terms, which include its own loop variables
          const prefix = joinPrefix(a.prefix, bind(l.prefix, env));
          if (oneOf.length) prefix.notes = [...prefix.notes, ...oneOf];
          const key = [prefix.text, a.unknown ? 1 : 0, ...[...env].map(([k, v]) => `${k}=${v.text}`)].join("\u0000");
          const prev = out.get(key);
          if (!prev && out.size >= MAX_BRANCHES && /^[JR]:/.test(o)) {
            capped = tooMany(MAX_BRANCHES);
            continue;
          }
          if (!prev || prefix.notes.length + prefix.problems.length < prev.prefix.notes.length + prev.prefix.problems.length) out.set(key, { ...a, prefix, env });
        }
      }
      path.delete(o);
      const result: PrefixAlt[] = [...out.values(), ...(capped ? [{ prefix: emptyResolved(), capped }] : [])];
      if (cuts === before) done.set(o, result);
      return result;
    };
    let alts = rec(origin, new Set());
    if (!alts.length) alts = [{ ...base(origin), unknown: this.info.get(origin)?.unknown ?? "router prefix depends on a recursive call" }];
    this.solved.set(origin, alts);
    return alts;
  }
}

function push<V>(m: Map<string, V[]>, k: string, v: V) {
  const l = m.get(k);
  if (l) l.push(v);
  else m.set(k, [v]);
}

/** `const X = "a"`, `const X T = Y + "b"` and the lines of `const ( ... )` blocks: name -> value expression. */
function collectConsts(src: string, out: Map<string, string>) {
  if (!/^const\b/m.test(src)) return;
  let block = false;
  for (const raw of src.split(/\r?\n/)) {
    let line = raw;
    if (!block) {
      const m = /^const\b\s*(.*)$/.exec(line);
      if (!m) continue;
      line = m[1];
      if (line.startsWith("(")) {
        block = true;
        line = line.slice(1);
      }
    } else if (/^\)/.test(line)) {
      block = false;
      continue;
    }
    const m = /^\s*([A-Za-z_]\w*)(?:\s+[\w.]+)?\s*=\s*((?:"(?:[^"\\]|\\.)*"|`[^`]*`|[\w\s+])+?)\s*(?:\/\/.*)?$/.exec(line);
    if (m && !out.has(m[1])) out.set(m[1], m[2]);
  }
}
