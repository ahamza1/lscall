import { attributes, baseTypes, distinctVerbs, emptyRes, mergeRes, UNKNOWN_VERB, verbOf, type Resolved, type Verb } from "./dotnet-ast.js";
import type { RouteFact } from "./index.js";
import { toHttpTarget } from "./semantic.js";
import { named, type SitterFile, type SyntaxNode } from "./sitter.js";

/**
 * ASP.NET Core attribute routing.
 *
 * As in MVC, abstract and open generic classes are not controllers; a controller serves the actions of its base
 * classes too, under its own [Route] templates (else those of the nearest base class that has any) and with its own
 * [controller] token. An override replaces the action with its signature; without attributes it keeps those of the
 * overridden one. `[ActionName("x")]` is the value of [action]. The parts of a partial class are one controller.
 * `app.MapGroup("/pre").MapControllers()` puts every controller of the service below the prefix.
 * `[AcceptVerbs("GET", "PUT", Route = "x")]` gives one route per verb, `[Route("x")]` without a verb accepts any.
 */

const VERBS: Record<string, string> = { HttpGet: "GET", HttpPost: "POST", HttpPut: "PUT", HttpDelete: "DELETE", HttpPatch: "PATCH", HttpHead: "HEAD", HttpOptions: "OPTIONS" };

interface Endpoint {
  verbs: Verb[];
  /** `[Route]` without a verb attribute. */
  verbless?: boolean;
  template?: Resolved;
  loc: RouteFact["loc"];
}

interface Action {
  name: string;
  /** `[ActionName("x")]`. */
  alias?: Resolved;
  /** Parameter types; `undefined` for one that names a type parameter of the class. */
  params: (string | undefined)[];
  /** Class part that declares it. */
  part: string;
  overrides: boolean;
  /** Attributes that take the action out of routing. */
  hidden: boolean;
  endpoints: Endpoint[];
}

interface Controller {
  name: string;
  file: string;
  service: string;
  /** File and position of the class (part). */
  part: string;
  /** Set for a partial class: the same for all its parts. */
  partial?: string;
  /** Abstract, open generic or [NonController]. */
  open: boolean;
  marked: boolean;
  routes: Resolved[];
  area?: string;
  bases: string[];
  actions: Action[];
}

/** Prefixes found for `MapControllers()`. */
type Mapped = { paths: Resolved[]; capped?: string };

type Attr = ReturnType<typeof attributes>[number];

function endpoints(f: SitterFile, attrs: Attr[]): Endpoint[] {
  const template = (a: SyntaxNode | undefined): Resolved | undefined => (a && f.view(a).isStringLike() ? f.resolve(a) : undefined);
  const routes = attrs.filter((a) => a.name === "Route").map((a) => ({ template: template(a.args[0] ?? a.namedArgs.get("template")) ?? emptyRes(), node: a.node }));
  const out: Endpoint[] = [];
  for (const a of attrs) {
    const accepts = a.name === "AcceptVerbs";
    if (!accepts && !(a.name in VERBS)) continue;
    // `[AcceptVerbs("GET", "PUT")]`, `[AcceptVerbs(new[] { "GET" })]`
    const items = a.args.flatMap((x) => {
      const list = named(f.unwrap(x)).find((k) => k.type === "initializer_expression");
      return list ? named(list) : [x];
    });
    const verbs: Verb[] = !accepts ? [{ method: VERBS[a.name], notes: [] }] : items.length ? distinctVerbs(items.map((x) => verbOf(f, x))) : [UNKNOWN_VERB];
    const own = template(accepts ? a.namedArgs.get("Route") : (a.args[0] ?? a.namedArgs.get("template")));
    const templates = own ? [own] : routes.length ? routes.map((r) => r.template) : [undefined];
    for (const t of templates) out.push({ verbs, ...(t ? { template: t } : {}), loc: f.loc(a.node) });
  }
  if (!out.length) for (const r of routes) out.push({ verbs: [{ method: "ANY", notes: [] }], verbless: true, template: r.template, loc: f.loc(r.node) });
  return out;
}

const has = (n: SyntaxNode, modifier: string) => named(n).some((k) => k.type === "modifier" && k.text === modifier);
const typeParams = (cls: SyntaxNode) => named(named(cls).find((k) => k.type === "type_parameter_list")).map((t) => t.childForFieldName("name")?.text ?? t.text);

const BCL: Record<string, string> = { String: "string", Int32: "int", Int64: "long", Int16: "short", Boolean: "bool", Object: "object", Decimal: "decimal", Double: "double", Single: "float", Byte: "byte", Char: "char" };

/** Types compared by simple name: `System.String` is `string`. */
function paramTypes(method: SyntaxNode, generic: string[]): (string | undefined)[] {
  return named(method.childForFieldName("parameters"))
    .filter((p) => p.type === "parameter")
    .map((p) => {
      const text = (p.childForFieldName("type")?.text ?? "").replace(/\s+/g, "").replace(/(?:global::)?(?:\w+\.)+(?=\w)/g, "");
      const names: string[] = text.match(/\w+/g) ?? [];
      return names.some((n) => generic.includes(n)) ? undefined : text.replace(/\w+/g, (n) => BCL[n] ?? n).replace(/^string\?$/, "string");
    });
}

/** Actions of the base classes that `o` overrides. */
function overriddenBy(o: Action, below: Action[]): Action[] {
  const same = below.filter((a) => a.name === o.name && a.params.length === o.params.length);
  const exact = same.filter((a) => a.params.every((t, i) => t === undefined || o.params[i] === undefined || t === o.params[i]));
  if (exact.length) return exact;
  // spelled differently (an alias, nullability): only when there is one candidate
  return new Set(same.map((a) => a.params.join())).size === 1 ? same : [];
}

/** Namespace and outer classes. */
function container(f: SitterFile, cls: SyntaxNode): string {
  const names: string[] = [];
  for (let p = cls.parent; p; p = p.parent) if (/^(?:namespace|class|record|struct|file_scoped_namespace)_declaration$/.test(p.type)) names.unshift(p.childForFieldName("name")?.text ?? "");
  const file = /^\s*namespace\s+([\w.]+)\s*;/m.exec(f.source)?.[1];
  if (file && names[0] !== file) names.unshift(file);
  return names.join(".");
}

export class ControllerIndex {
  private readonly byName = new Map<string, Controller[]>();
  private readonly whole = new Map<string, Controller>();
  private readonly mapped = new Map<string, () => Mapped>();

  /** `prefix`: where a service maps its controllers; called when the routes are read. */
  mount(service: string, prefix: () => Mapped): void {
    const old = this.mapped.get(service);
    this.mapped.set(service, old ? () => ({ paths: [...old().paths, ...prefix().paths], capped: old().capped ?? prefix().capped }) : prefix);
  }

  /** Prefixes the controllers of a service are mapped under. */
  private prefixes(service: string): Mapped {
    const m = this.mapped.get(service)?.();
    if (!m) return { paths: [emptyRes()] };
    // the same prefix found twice: the certain one counts
    const doubts = (p: Resolved) => p.notes.length + p.problems.length;
    const byText = new Map<string, Resolved>();
    for (const p of m.paths) if (!byText.has(p.text) || doubts(byText.get(p.text)!) > doubts(p)) byText.set(p.text, p);
    return { ...m, paths: [...byText.values()] };
  }

  /** All parts of a partial class as one, in file order. */
  private merged(c: Controller): Controller {
    if (!c.partial) return c;
    const known = this.whole.get(c.partial);
    if (known) return known;
    const parts = (this.byName.get(c.name) ?? []).filter((x) => x.partial === c.partial);
    const list = parts.length ? parts : [c];
    const area = list.find((x) => x.area)?.area;
    const one: Controller = {
      ...list[0],
      open: list.some((x) => x.open),
      marked: list.some((x) => x.marked),
      routes: list.flatMap((x) => x.routes),
      ...(area ? { area } : {}),
      bases: [...new Set(list.flatMap((x) => x.bases))],
      actions: list.flatMap((x) => x.actions),
    };
    this.whole.set(c.partial, one);
    return one;
  }

  collect(f: SitterFile, cls: SyntaxNode, service: string): void {
    const c = this.read(f, cls, service);
    if (!c) return;
    const list = this.byName.get(c.name);
    if (list) list.push(c);
    else this.byName.set(c.name, [c]);
  }

  private read(f: SitterFile, cls: SyntaxNode, service: string): Controller | undefined {
    const name = cls.childForFieldName("name")?.text;
    if (!name || (cls.type !== "class_declaration" && cls.type !== "record_declaration")) return undefined;
    const attrs = attributes(cls);
    const area = attrs.find((a) => a.name === "Area")?.args[0];
    const areaName = area && f.stringLiteral(area);
    const generic = typeParams(cls);
    const part = `${f.rel}:${cls.startIndex}`;
    return {
      name,
      file: f.rel,
      service,
      part,
      ...(has(cls, "partial") ? { partial: [service, container(f, cls), name, generic.length].join("|") } : {}),
      open: has(cls, "abstract") || generic.length > 0 || attrs.some((a) => a.name === "NonController"),
      marked: /Controller$/.test(name) || attrs.some((a) => a.name === "ApiController" || a.name === "Controller"),
      routes: attrs.filter((a) => a.name === "Route").map((a) => {
        const t = a.args[0] ?? a.namedArgs.get("template");
        return t && f.view(t).isStringLike() ? f.resolve(t) : emptyRes();
      }),
      ...(areaName ? { area: areaName } : {}),
      bases: baseTypes(cls).map((b) => b.name),
      actions: named(cls.childForFieldName("body"))
        .filter((m) => m.type === "method_declaration")
        .map((m) => {
          const own = attributes(m);
          const alias = own.find((a) => a.name === "ActionName")?.args[0];
          return {
            name: m.childForFieldName("name")?.text ?? "",
            ...(alias ? { alias: f.resolve(alias) } : {}),
            params: paramTypes(m, generic),
            part,
            overrides: has(m, "override"),
            hidden: own.some((a) => a.name === "NonAction"),
            endpoints: endpoints(f, own),
          };
        }),
    };
  }

  /** The class and its base classes in the scan, nearest first. */
  private chain(c: Controller): { classes: Controller[]; bases: Set<string> } {
    const classes = [c];
    const bases = new Set<string>();
    for (let cur: Controller | undefined = c; cur; ) {
      let next: Controller | undefined;
      for (const b of cur.bases) {
        if (bases.has(b)) continue;
        bases.add(b);
        const found: Controller[] = this.byName.get(b) ?? [];
        next ??= found.find((x) => x.file === c.file) ?? found.find((x) => x.service === c.service) ?? found[0];
      }
      next &&= this.merged(next);
      if (next && !classes.includes(next)) classes.push(next);
      else next = undefined;
      cur = next;
    }
    return { classes, bases };
  }

  /** Routes served by one class. A part of a partial class gives those of its own actions, the first one the inherited. */
  routes(f: SitterFile, cls: SyntaxNode, service: string): RouteFact[] {
    const part = this.read(f, cls, service);
    if (!part) return [];
    const self = this.merged(part);
    if (self.open) return [];
    const { classes, bases } = this.chain(self);
    const actions: { a: Action; alias?: Resolved }[] = [];
    const replaced = new Set<Action>();
    const alias = new Map<Action, Resolved>();
    classes.forEach((c, i) => {
      const below = classes.slice(i + 1).flatMap((x) => x.actions);
      for (const a of c.actions) {
        const over = a.overrides ? overriddenBy(a, below) : [];
        const name = alias.get(a) ?? a.alias ?? over.find((o) => o.alias)?.alias;
        if (!replaced.has(a) && (a.hidden || a.endpoints.length) && (i ? self.part === part.part : a.part === part.part)) actions.push({ a, ...(name ? { alias: name } : {}) });
        for (const o of over) {
          if (name && !alias.has(o)) alias.set(o, name);
          // an override replaces the base action once it has attributes of its own
          if (a.hidden || a.endpoints.length) replaced.add(o);
        }
      }
    });
    const mapped = this.prefixes(service);
    const isController = classes.some((c) => c.marked) || bases.has("Controller") || bases.has("ControllerBase");
    const templates = classes.find((c) => c.routes.length)?.routes ?? [];
    const area = classes.find((c) => c.area)?.area;
    const token = self.name.replace(/Controller$/, "").toLowerCase();
    const out: RouteFact[] = [];
    for (const { a, alias } of actions) {
      if (a.hidden) continue;
      const label = `${self.name}.${a.name}`;
      const action = (alias?.text ?? a.name.replace(/Async$/, "")).toLowerCase();
      for (const e of a.endpoints) {
        if (e.verbless && !isController) continue;
        const absolute = /^~?\//.test(e.template?.text ?? "");
        const fact = (r: Omit<RouteFact, "method" | "loc" | "framework">) => {
          for (const { method, notes } of e.verbs) {
            const doubt = notes.length > 0 && r.path !== null;
            out.push({ method, ...r, ...(doubt ? { confidence: r.confidence === "exact" ? "inferred" : r.confidence, reason: [r.reason, ...notes].filter(Boolean).join("; ") } : {}), loc: e.loc, framework: "aspnet-mvc" });
          }
        };
        if (!absolute && !templates.length && !e.template) {
          if (isController) fact({ path: null, confidence: "dynamic", reason: `conventional routing not modelled (${label})` });
          continue;
        }
        if (mapped.capped) fact({ path: null, confidence: "dynamic", reason: mapped.capped });
        for (const pre of absolute || !templates.length ? [emptyRes()] : templates) {
          const own = e.template ?? emptyRes();
          const local = mergeRes([pre, { ...own, text: own.text.replace(/^~/, "") }]);
          const full = alias && /\[action\]/i.test(local.text) ? mergeRes([local, { ...alias, text: "" }]) : local;
          for (const prefix of mapped.paths) {
            const joined = mergeRes([prefix, full]);
            joined.text = joined.text.replace(/\[controller\]/gi, token).replace(/\[action\]/gi, () => action).replace(/\[area\]/gi, (area ?? "[area]").toLowerCase());
            if (!joined.text.startsWith("/") && !joined.text.startsWith("${")) joined.text = "/" + joined.text;
            const t = toHttpTarget(joined, label, true);
            // a prefix that is not known in full
            const unknown = t.path !== null && prefix.problems.length > 0;
            const reasons = [...new Set([...t.reasons, ...(unknown ? prefix.problems : [])])];
            fact({ path: t.path, confidence: unknown && t.confidence === "exact" ? "inferred" : t.confidence, reason: reasons.join("; ") || undefined, evidence: joined.evidence?.length ? joined.evidence : undefined });
          }
        }
      }
    }
    return out;
  }
}
