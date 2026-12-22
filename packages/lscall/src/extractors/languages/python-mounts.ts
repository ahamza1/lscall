import type { Resolved } from "../ts-shared.js";
import type { ExtractContext } from "../types.js";
import { isTestFile, PyProject, type PyModule, type PyVal } from "./python-project.js";
import type { SyntaxNode } from "./sitter.js";

/**
 * Router mounts of FastAPI, Flask and aiohttp.web across the files of a scan:
 *   FastAPI   `parent.include_router(child, prefix=)` (parent prefix + include prefix + the router's own prefix),
 *             `app.mount("/v1", sub_app)`
 *   Flask     `parent.register_blueprint(bp, url_prefix=)` (replaces the blueprint's own url_prefix)
 *   aiohttp   `app.add_subapp("/admin", sub)`, `app.add_routes(route_table)`
 * Routers are identified by the call that creates them, so a router mounted twice has two prefixes. A router (not an
 * app) without a visible mount keeps its own prefix, `uncertain`.
 */

/** One full prefix of a router. `uncertain`: why it may be incomplete (the route is then `inferred`). */
export interface Prefix {
  r: Resolved;
  uncertain?: string;
  /** Stands for the prefixes above the limit (says so); `r` means nothing. */
  rest?: string;
}
export type Framework = "fastapi" | "flask" | "aiohttp";

const EMPTY: Resolved = { text: "", notes: [], problems: [], evidence: [] };
const TYPES: [Framework, RegExp][] = [
  ["fastapi", /^fastapi\.(?:\w+\.)*(?:FastAPI|APIRouter)$/],
  ["flask", /^flask\.(?:\w+\.)*(?:Flask|Blueprint)$/],
  ["aiohttp", /^aiohttp\.(?:web\w*\.)(?:Application|RouteTableDef)$/],
];
const MOUNT_METHODS: Record<string, Framework> = { include_router: "fastapi", mount: "fastapi", register_blueprint: "flask", add_subapp: "aiohttp", add_routes: "aiohttp" };

/** Join two path pieces with exactly one slash between them. */
export function concat(a: Resolved, b: Resolved): Resolved {
  let text = a.text + b.text;
  if (a.text && b.text && !a.text.endsWith("/") && !b.text.startsWith("/") && !b.text.startsWith("?")) text = `${a.text}/${b.text}`;
  return joined(text, a, b);
}
export const joined = (text: string, a: Resolved, b: Resolved): Resolved => ({
  text,
  notes: [...a.notes, ...b.notes],
  problems: [...a.problems, ...b.problems],
  evidence: [...(a.evidence ?? []), ...(b.evidence ?? [])],
});

/** Routers that each mount the next one twice double the prefixes per level. */
const MAX_PREFIXES = 64;
/** Without duplicates; above the limit the last entry reports the others. */
export function limited(all: Prefix[]): Prefix[] {
  const texts = new Set<string>();
  const list = all.filter((p) => !p.rest && !texts.has(p.r.text) && texts.add(p.r.text));
  const over = list.length > MAX_PREFIXES || all.some((p) => p.rest);
  return over ? [...list.slice(0, MAX_PREFIXES), { r: EMPTY, rest: `mounted at more than ${MAX_PREFIXES} prefixes; the others are left out` }] : list;
}

interface Mount {
  parents: PyVal[];
  prefix?: Resolved;
  test: boolean;
  /** Only one of several routers is mounted here. */
  maybe?: string;
}

const cache = new WeakMap<ExtractContext, RouterMounts>();

export class RouterMounts {
  private readonly mounts = new Map<string, Mount[]>();
  /** service -> first include whose router is not statically known. */
  private readonly dynamic = new Map<string, string>();

  static of(project: PyProject): RouterMounts {
    let m = cache.get(project.ctx);
    if (!m) cache.set(project.ctx, (m = new RouterMounts(project)));
    return m;
  }

  private constructor(private readonly project: PyProject) {
    for (const mod of project.modulesMatching(/\.(?:include_router|register_blueprint|add_subapp|add_routes|mount)\s*\(/)) {
      for (const n of mod.calls) this.add(mod, n);
    }
  }

  /** Framework of a router / app value, if it is one. */
  framework(v: PyVal): Framework | undefined {
    for (const t of this.project.typeNames(v)) for (const [f, re] of TYPES) if (re.test(t)) return f;
    return undefined;
  }

  private add(mod: PyModule, n: SyntaxNode): void {
    const fn = n.childForFieldName("function");
    const method = fn?.type === "attribute" ? (fn.childForFieldName("attribute")?.text ?? "") : "";
    const fw = Object.hasOwn(MOUNT_METHODS, method) ? MOUNT_METHODS[method] : undefined;
    const c = fw ? mod.call(n) : undefined;
    if (!fw || !c || !fn) return;
    const kw = (k: string) => c.kwargs.find(([x]) => x === k)?.[1];
    const second = method === "mount" || method === "add_subapp";
    const childNode = second ? (c.args[1] ?? kw(method === "mount" ? "app" : "subapp")) : (c.args[0] ?? kw(method === "include_router" ? "router" : "blueprint"));
    const prefixNode = second ? (c.args[0] ?? kw(method === "mount" ? "path" : "prefix")) : method === "add_routes" ? undefined : kw(method === "include_router" ? "prefix" : "url_prefix");
    if (!childNode) return;
    const all = this.project.evalAll(mod, childNode);
    const children = all.filter((v) => this.framework(v) === fw);
    const parentVals = this.project.evalAll(mod, fn.childForFieldName("object")!);
    const parents = parentVals.filter((v) => this.framework(v) === fw);
    const test = isTestFile(mod.file.rel);
    if (!children.length) {
      const dynamic = method === "include_router" || method === "register_blueprint";
      const service = this.project.ctx.serviceOf(mod.abs);
      if (dynamic && !test && !this.isExternal(mod, childNode, all) && !this.dynamic.has(service)) this.dynamic.set(service, `${mod.file.rel}:${n.startPosition.row + 1}`);
      return;
    }
    const given = prefixNode && prefixNode.type !== "none" ? this.project.alternatives(() => mod.file.resolve(prefixNode)).map((a) => a.value) : [undefined];
    const fixed = given[0];
    // `for r, p in [(a, "/a"), (b, "/b")]: app.include_router(r, prefix=p)`: pair the values up
    const looped = fixed?.problems.length ? this.project.evalAll(mod, prefixNode!).flatMap((v) => (v.k === "expr" && v.node.id !== prefixNode!.id ? [v.mod.file.resolve(v.node)] : [])) : [];
    children.forEach((child, i) => {
      const key = "key" in child ? child.key : undefined;
      if (!key || parents.some((p) => "key" in p && p.key === key)) return;
      const prefixes = looped.length === children.length ? [looped[i]] : children.length === 1 && looped.length ? looped : given;
      const list = this.mounts.get(key) ?? [];
      for (const prefix of prefixes) list.push({ parents, ...(prefix ? { prefix } : {}), test, ...(child.maybe ? { maybe: child.maybe } : {}) });
      this.mounts.set(key, list);
    });
  }

  /** The included object comes from a library (`fastapi_users.get_auth_router(...)`), so none of our routers is meant. */
  private isExternal(mod: PyModule, node: SyntaxNode, vals: PyVal[]): boolean {
    const external = (v: PyVal) => (v.k === "ext" || v.k === "obj") && !/^(?:importlib|pkgutil)\b/.test(v.fq); // import_module(name).router is ours
    if (vals.some(external)) return true;
    const root = mod.file.chain(node)?.rootNode;
    return root?.type === "identifier" && this.project.evalAll(mod, root).some(external);
  }

  private readonly known = new Map<string, Prefix[]>();
  /** Include cycles met so far: a result that contains one depends on where it started. */
  private cycles = 0;
  /** Every full prefix of a router or app (one per mount; a single empty one for an app). */
  prefixes(v: PyVal, seen: ReadonlySet<string> = new Set()): Prefix[] {
    const key = "key" in v ? v.key : undefined;
    const known = key && this.known.get(key);
    if (known) return known;
    const { cycles } = this;
    const out = this.findPrefixes(v, seen);
    if (key && cycles === this.cycles) this.known.set(key, out);
    return out;
  }
  private findPrefixes(v: PyVal, seen: ReadonlySet<string>): Prefix[] {
    const fw = this.framework(v);
    const mountable = this.project.typeNames(v).some((t) => /\.(?:APIRouter|Blueprint)$/.test(t));
    if (v.k !== "obj" && v.k !== "inst") return [{ r: EMPTY }];
    if (!v.key) return [{ r: EMPTY, ...(mountable ? { uncertain: "router passed in from unknown code; mount prefix unknown" } : {}) }];
    if (seen.has(v.key)) {
      this.cycles++;
      return [];
    }
    const callMod = v.k === "obj" ? v.mod : v.callMod;
    const ownNode = fw === "aiohttp" ? undefined : v.call?.kwargs.find(([k]) => k === (fw === "flask" ? "url_prefix" : "prefix"))?.[1];
    const owns = ownNode && ownNode.type !== "none" && callMod ? this.project.alternatives(() => callMod.file.resolve(ownNode)).map((a) => a.value) : [EMPTY];
    const all = this.mounts.get(v.key) ?? [];
    const live = all.some((m) => !m.test) ? all.filter((m) => !m.test) : all;
    if (!live.length) {
      const at = mountable && callMod ? this.dynamic.get(this.project.ctx.serviceOf(callMod.abs)) : undefined;
      const uncertain = at ? `routers are mounted dynamically at ${at}; mount prefix unknown` : mountable ? "no mount of this router is visible, so a prefix may be missing" : undefined;
      return owns.map((r) => ({ r, ...(uncertain ? { uncertain } : {}) }));
    }
    const next = new Set([...seen, v.key]);
    const out: Prefix[] = [];
    let rest: Prefix | undefined;
    for (const m of live) {
      const parents: Prefix[] = m.parents.length ? m.parents.flatMap((p) => this.prefixes(p, next).map((x) => (p.maybe && !x.uncertain ? { ...x, uncertain: p.maybe } : x))) : [{ r: EMPTY }];
      rest ??= parents.find((p) => p.rest);
      for (const p of parents) for (const own of p.rest ? [] : owns) {
        const inner = fw === "flask" ? (m.prefix ?? own) : concat(m.prefix ?? EMPTY, own);
        const uncertain = p.uncertain ?? m.maybe;
        out.push({ r: concat(p.r, inner), ...(uncertain ? { uncertain } : {}) });
      }
    }
    if (!out.length && !seen.size) return [{ r: owns[0], uncertain: "routers include each other; mount prefix unknown" }];
    return limited(rest ? [...out, rest] : out);
  }
}
