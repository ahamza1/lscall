import type { Resolved } from "../ts-shared.js";
import type { ExtractContext } from "../types.js";
import type { Prefix } from "./python-mounts.js";
import { joined, limited } from "./python-mounts.js";
import { decoratorsOf, isTestFile, nodesOf, PyProject, type PyModule, type PyVal } from "./python-project.js";
import { named, type SyntaxNode } from "./sitter.js";

/**
 * Django URLconfs across files, and Django REST Framework routers.
 *
 * A `path()` / `re_path()` / `url()` call gets the prefixes of everything around it: an enclosing
 * `path("p/", include([...]))`, the places where its list variable is included, and the `include("app.urls")` calls
 * (anywhere in the scan) that name its module. A module nobody includes is a root URLconf. `i18n_patterns(...)` adds
 * a `{language}` segment, `uncertain`.
 *
 * DRF: `router.register(prefix, ViewSet)` gives the list route (GET, POST /prefix), the detail route (GET, PUT, PATCH,
 * DELETE /prefix/{pk}; `lookup_url_kwarg` / `lookup_field`) and the `@action` routes, limited to what the viewset's
 * classes provide, under every place where `router.urls` is mounted (also via `other.registry.extend(router.registry)`
 * and drf-nested-routers).
 */

const EMPTY: Resolved = { text: "", notes: [], problems: [], evidence: [] };
const URLS_FN = /^django\.(?:urls|conf\.urls)(?:\.\w+)*\.(path|re_path|url|include)$/;
const I18N = "django.conf.urls.i18n.i18n_patterns";
const DRF_ROUTER = /^rest_framework(?:_nested|_extensions)?\.(?:\w+\.)*\w*Router$/;

interface Site {
  mod: PyModule;
  node: SyntaxNode;
}
export interface DrfRoute {
  method: string;
  path: Resolved;
  uncertain?: string;
  /** See Prefix. */
  rest?: string;
}

const cache = new WeakMap<ExtractContext, DjangoUrls>();

export class DjangoUrls {
  /** URLconf module -> `include()` calls naming it. */
  private readonly includes = new Map<string, Site[]>();
  /** DRF router -> uses of its `.urls` (or of its registry in another router). */
  private readonly routerUses = new Map<string, (Site | { parent: PyVal })[]>();
  /** service -> first `include()` whose target is not statically known. */
  private readonly dynamic = new Map<string, string>();

  static of(project: PyProject): DjangoUrls {
    let d = cache.get(project.ctx);
    if (!d) cache.set(project.ctx, (d = new DjangoUrls(project)));
    return d;
  }

  private constructor(private readonly project: PyProject) {
    const push = <T>(m: Map<string, T[]>, k: string, v: T) => m.set(k, [...(m.get(k) ?? []), v]);
    if (!project.imports("django") && !project.imports("rest_framework")) return;
    for (const mod of project.modulesMatching(/\binclude\s*\(|\.urls\b|\.registry\b/)) {
      for (const n of nodesOf(mod.file.root, ["call", "attribute"])) {
        if (n.type === "attribute") {
          if (n.childForFieldName("attribute")?.text !== "urls") continue;
          for (const r of project.evalAll(mod, n.childForFieldName("object")!)) if (this.isRouter(r) && "key" in r && r.key) push(this.routerUses, r.key, { mod, node: n });
          continue;
        }
        const fn = n.childForFieldName("function");
        const c = mod.file.call(n);
        if (!fn || !c?.args[0]) continue;
        if (fn.type === "attribute" && /\.registry\.extend$/.test(fn.text)) {
          const parent = project.eval(mod, fn.childForFieldName("object")!.childForFieldName("object")!);
          const arg = mod.file.unwrap(c.args[0]);
          const child = arg.type === "attribute" ? project.eval(mod, arg.childForFieldName("object")!) : undefined;
          if (parent && child && this.isRouter(parent) && this.isRouter(child) && "key" in child && child.key) push(this.routerUses, child.key, { parent });
          continue;
        }
        if (this.urlFn(mod, n) !== "include") continue;
        let arg = mod.file.unwrap(c.args[0]);
        if (arg.type === "tuple") arg = named(arg)[0] ?? arg;
        if (arg.type === "list" || (arg.type === "attribute" && arg.childForFieldName("attribute")?.text === "urls" && !mod.lookup(arg.text, arg).length)) continue; // contained lists climb; `.urls` handled above
        const target = project.eval(mod, arg);
        if (target?.k === "module") {
          push(this.includes, target.mod.abs, { mod, node: n });
          continue;
        }
        if (target?.k === "expr" && target.mod !== mod && target.node.type === "list" && !target.mod.own("urlpatterns").length) {
          push(this.includes, target.mod.abs, { mod, node: n }); // a named list of patterns from another module
          continue;
        }
        const r = mod.file.resolve(arg);
        const abs = r.problems.length ? undefined : project.resolveModule(mod.abs, r.text);
        if (abs) push(this.includes, abs, { mod, node: n });
        else if (r.problems.length && !target && !isTestFile(mod.file.rel)) {
          const service = project.ctx.serviceOf(mod.abs);
          if (!this.dynamic.has(service)) this.dynamic.set(service, `${mod.file.rel}:${n.startPosition.row + 1}`);
        }
      }
    }
  }

  /** `path` | `re_path` | `url` | `include` when the call is one of Django's URL functions. */
  urlFn(mod: PyModule, call: SyntaxNode): string | undefined {
    const fn = call.childForFieldName("function");
    if (!fn || !/(?:^|\.)\w+$/.test(fn.text)) return undefined;
    const v = this.project.eval(mod, fn);
    return v?.k === "ext" ? URLS_FN.exec(v.fq)?.[1] : undefined;
  }

  /** Route text of a path()/re_path()/url() call, without regex anchors. */
  private piece(mod: PyModule, call: SyntaxNode): Resolved {
    const c = mod.file.call(call);
    const node = c?.args[0] ?? c?.kwargs.find(([k]) => k === "route" || k === "regex")?.[1];
    if (!node) return EMPTY;
    const r = mod.file.resolve(node);
    return this.urlFn(mod, call) === "path" ? r : { ...r, text: r.text.replace(/^\^/, "").replace(/\$$/, "") };
  }

  /** Full routes of a path() call: one per way its URLconf is mounted. */
  routes(mod: PyModule, call: SyntaxNode): Prefix[] {
    const own = this.piece(mod, call);
    return limited(this.context(mod, call, new Set()).map((p) => ({ ...p, r: joined(p.r.text + own.text, p.r, own) })));
  }

  /** Prefixes in force at a node of a URLconf. */
  private context(mod: PyModule, node: SyntaxNode, seen: Set<string>): Prefix[] {
    const key = `${mod.abs}#${node.startIndex}:${node.endIndex}`;
    if (seen.has(key)) {
      this.cycles++;
      return [];
    }
    const next = new Set(seen).add(key);
    for (let p = node.parent; p; p = p.parent) {
      if (p.type === "call") {
        const i18n = this.languagePrefixes(mod, p);
        if (i18n) return limited(this.context(mod, p, next).flatMap((x) => i18n.map((own) => ({ ...x, r: joined(x.r.text + own, x.r, EMPTY), uncertain: x.uncertain ?? "i18n_patterns puts the language code in front" }))));
        const fn = this.urlFn(mod, p);
        if (fn && fn !== "include") {
          const own = this.piece(mod, p);
          return this.context(mod, p, next).map((x) => ({ ...x, r: joined(x.r.text + own.text, x.r, own) }));
        }
      } else if (p.type === "assignment" || p.type === "augmented_assignment") {
        const left = p.childForFieldName("left");
        const name = left?.type === "identifier" ? left.text : undefined;
        if (!name || name === "urlpatterns") break;
        const uses = nodesOf(mod.file.root, "identifier").filter((i) => i.text === name && (i.startIndex < p.startIndex || i.startIndex >= p.endIndex) && !isTarget(i));
        const via = uses.flatMap((u) => this.context(mod, u, next));
        if (via.length) return via;
        break;
      }
    }
    return this.modulePrefixes(mod, next);
  }

  /** What `i18n_patterns(...)` puts before its patterns: the language code, for the default language optionally nothing. */
  private languagePrefixes(mod: PyModule, call: SyntaxNode): string[] | undefined {
    const fn = call.childForFieldName("function");
    const v = fn ? this.project.eval(mod, fn) : undefined;
    if (v?.k !== "ext" || v.fq !== I18N) return undefined;
    const always = mod.call(call)?.kwargs.find(([k]) => k === "prefix_default_language")?.[1].type !== "false";
    return ["{language}/", ...(always ? [] : [""])];
  }

  private readonly known = new Map<string, Prefix[]>();
  /** Include cycles met so far: a result that contains one depends on where it started. */
  private cycles = 0;
  private modulePrefixes(mod: PyModule, seen: Set<string>): Prefix[] {
    const known = this.known.get(mod.abs);
    if (known) return known;
    const { cycles } = this;
    const out = limited(this.findModulePrefixes(mod, seen));
    if (cycles === this.cycles) this.known.set(mod.abs, out);
    return out;
  }
  private findModulePrefixes(mod: PyModule, seen: Set<string>): Prefix[] {
    const all = this.includes.get(mod.abs) ?? [];
    const live = all.some((s) => !isTestFile(s.mod.file.rel)) ? all.filter((s) => !isTestFile(s.mod.file.rel)) : all;
    if (live.length) return live.flatMap((s) => this.context(s.mod, s.node, seen));
    const at = this.dynamic.get(this.project.ctx.serviceOf(mod.abs));
    return [{ r: EMPTY, ...(at && !at.startsWith(`${mod.file.rel}:`) ? { uncertain: `URLconfs are included dynamically at ${at}; mount prefix unknown` } : {}) }];
  }

  // ---------------------------------------------------------------- Django REST Framework

  isRouter(v: PyVal | undefined): boolean {
    return !!v && this.project.typeNames(v).some((t) => DRF_ROUTER.test(t));
  }

  private routerPrefixes(router: PyVal, seen: Set<string> = new Set()): Prefix[] {
    const key = "key" in router ? router.key : undefined;
    if (!key) return [{ r: EMPTY, uncertain: "DRF router passed in from unknown code; mount prefix unknown" }];
    if (seen.has(key)) return [];
    const next = new Set(seen).add(key);
    const uses = this.routerUses.get(key) ?? [];
    const own = this.nestedPiece(router);
    const mounted = uses.flatMap((u) => ("parent" in u ? this.routerPrefixes(u.parent, next) : this.context(u.mod, u.node, new Set())));
    const base: Prefix[] = mounted.length ? mounted : [{ r: EMPTY, uncertain: "no use of this DRF router's urls found; mount prefix unknown" }];
    return limited(base.map((p) => ({ ...p, r: joined(p.r.text + own.text, p.r, own) })));
  }

  /** drf-nested-routers: `NestedSimpleRouter(parent, "domains", lookup="domain")` -> `domains/{domain_pk}/`. */
  private nestedPiece(router: PyVal, depth = 0): Resolved {
    if (depth > 8 || (router.k !== "obj" && router.k !== "inst") || !router.call || !this.project.typeNames(router).some((t) => /\.Nested\w*Router$/.test(t))) return EMPTY;
    const mod = router.k === "obj" ? router.mod : router.callMod;
    const { args, kwargs } = router.call;
    const prefixNode = args[1] ?? kwargs.find(([k]) => k === "parent_prefix")?.[1];
    if (!mod || !args[0] || !prefixNode) return EMPTY;
    const parent = this.project.eval(mod, args[0]);
    const above = parent ? this.nestedPiece(parent, depth + 1) : EMPTY;
    const prefix = mod.file.resolve(prefixNode);
    const lookupNode = kwargs.find(([k]) => k === "lookup")?.[1];
    const lookup = lookupNode ? mod.file.stringLiteral(lookupNode) : undefined;
    return joined(`${above.text}${prefix.text}/{${lookup ? `${lookup}_pk` : "nested_pk"}}/`, above, prefix);
  }

  /** Routes of `router.register(prefix, ViewSet)`. */
  registered(mod: PyModule, router: PyVal, prefixNode: SyntaxNode, viewsetNode: SyntaxNode | undefined): DrfRoute[] {
    const prefix = mod.file.resolve(prefixNode);
    const cls = viewsetNode ? this.project.eval(mod, viewsetNode) : undefined;
    const vs = this.viewset(cls);
    const out: DrfRoute[] = [];
    for (const p of this.routerPrefixes(router)) {
      if (p.rest) {
        out.push({ method: "ANY", path: EMPTY, rest: p.rest });
        continue;
      }
      const uncertain = [p.uncertain, vs.uncertain].filter(Boolean).join("; ") || undefined;
      const add = (method: string, tail: Resolved) => {
        if (vs.allowed && !vs.allowed.has(method)) return;
        const base = joined(p.r.text + prefix.text, p.r, prefix);
        out.push({ method, path: joined(`${base.text}/${tail.text}`, base, tail), ...(uncertain ? { uncertain } : {}) });
      };
      const detail = `{${vs.lookup}}`;
      for (const [action, method, isDetail] of ACTIONS) if (vs.actions.has(action)) add(method, { ...EMPTY, text: isDetail ? detail : "" });
      for (const x of vs.extra) for (const m of x.methods) add(m, { ...x.path, text: `${x.detail ? `${detail}/` : ""}${x.path.text}` });
    }
    return out;
  }

  private viewset(cls: PyVal | undefined) {
    const actions = new Set<string>();
    const extra = new Map<string, { detail: boolean; path: Resolved; methods: string[] }>();
    let lookupField: string | undefined;
    let lookupKwarg: string | undefined;
    let allowed: Set<string> | undefined;
    let uncertain: string | undefined;
    const unknown = (why: string) => {
      uncertain ??= why;
      for (const [a] of ACTIONS) actions.add(a);
    };
    if (cls?.k !== "class") unknown("viewset class not found in the scan; all actions assumed");
    else {
      for (const c of this.project.mro(cls)) {
        const attr = (name: string) => {
          const s = c.mod.own(name, c.node).find((x) => x.t === "init");
          return s?.t === "init" ? s.node : undefined;
        };
        const str = (name: string) => {
          const n = attr(name);
          const r = n && n.type !== "none" ? c.mod.file.resolve(n) : undefined;
          return r && !r.problems.length ? r.text : undefined;
        };
        lookupField ??= str("lookup_field");
        lookupKwarg ??= str("lookup_url_kwarg");
        const names = attr("http_method_names");
        if (names && !allowed) {
          const items = this.project.listItems(c.mod, names);
          if (items) allowed = new Set(items.map((i) => (i.mod.file.stringLiteral(i.node) ?? "").toUpperCase()));
        }
        for (const d of named(c.node.childForFieldName("body"))) {
          const def = d.type === "decorated_definition" ? d.childForFieldName("definition") : d;
          const name = def?.type === "function_definition" ? def.childForFieldName("name")?.text : undefined;
          if (!def || !name) continue;
          if (ACTIONS.some(([a]) => a === name)) actions.add(name);
          for (const dec of decoratorsOf(def)) this.action(c.mod, dec, name, extra);
        }
        for (const b of this.project.bases(c)) {
          if (b.k !== "ext") continue;
          const provided = PROVIDED[b.fq.split(".").pop()!];
          if (provided && /^rest_framework\./.test(b.fq)) provided.forEach((a) => actions.add(a));
          else if (/ViewSet$/.test(b.fq)) unknown(`base class ${b.fq} is outside the scan; all actions assumed`);
        }
        const bases = named(c.node.childForFieldName("superclasses")).filter((b) => b.type === "identifier" || b.type === "attribute");
        for (const b of bases) if (!this.project.evalAll(c.mod, b).length && /ViewSet$/.test(b.text)) unknown(`base class ${b.text} not found; all actions assumed`);
      }
    }
    return { actions, extra: [...extra.values()], lookup: lookupKwarg ?? lookupField ?? "pk", allowed, uncertain };
  }

  /** `@action(detail=True, methods=["post"], url_path="mark-paid")` and `@name.mapping.delete`. */
  private action(mod: PyModule, dec: SyntaxNode, name: string, extra: Map<string, { detail: boolean; path: Resolved; methods: string[] }>): void {
    const mapping = /^(\w+)\.mapping\.(get|post|put|patch|delete|head|options)$/.exec(dec.text);
    if (mapping) {
      extra.get(mapping[1])?.methods.push(mapping[2].toUpperCase());
      return;
    }
    const c = dec.type === "call" ? mod.file.call(dec) : undefined;
    const fn = dec.childForFieldName("function");
    const v = c && fn ? this.project.eval(mod, fn) : undefined;
    if (!c || v?.k !== "ext" || !/^rest_framework\.decorators\.action$/.test(v.fq) || extra.has(name)) return;
    const kw = (k: string) => c.kwargs.find(([x]) => x === k)?.[1];
    const methodsNode = kw("methods") ?? c.args[0];
    const methods = (methodsNode ? (this.project.listItems(mod, methodsNode) ?? []) : []).map((i) => i.mod.file.stringLiteral(i.node)?.toUpperCase() ?? "").filter(Boolean);
    const pathNode = kw("url_path");
    extra.set(name, {
      detail: (kw("detail") ?? c.args[1])?.type === "true",
      path: pathNode && pathNode.type !== "none" ? mod.file.resolve(pathNode) : { ...EMPTY, text: name },
      methods: methods.length ? methods : ["GET"],
    });
  }
}

const ACTIONS: [action: string, method: string, detail: boolean][] = [
  ["list", "GET", false],
  ["create", "POST", false],
  ["retrieve", "GET", true],
  ["update", "PUT", true],
  ["partial_update", "PATCH", true],
  ["destroy", "DELETE", true],
];
const PROVIDED: Record<string, string[] | undefined> = {
  ModelViewSet: ACTIONS.map(([a]) => a),
  ReadOnlyModelViewSet: ["list", "retrieve"],
  GenericViewSet: [],
  ViewSet: [],
  ViewSetMixin: [],
  ListModelMixin: ["list"],
  CreateModelMixin: ["create"],
  RetrieveModelMixin: ["retrieve"],
  UpdateModelMixin: ["update", "partial_update"],
  DestroyModelMixin: ["destroy"],
};

/** The identifier is written to, or is a keyword name / attribute, not a use of the variable. */
function isTarget(i: SyntaxNode): boolean {
  const p = i.parent;
  if (!p) return false;
  if ((p.type === "assignment" || p.type === "augmented_assignment") && p.childForFieldName("left")?.id === i.id) return true;
  if (p.type === "keyword_argument" && p.childForFieldName("name")?.id === i.id) return true;
  return p.type === "attribute" && p.childForFieldName("attribute")?.id === i.id;
}
