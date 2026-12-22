import { enclosing, emptyRes, lastSeg, mergeRes, methodName, typeRef, type Resolved } from "./dotnet-ast.js";
import { bind, nest, tooMany, NO_ENV, paramKey, ParamCalls, type Env } from "./route-params.js";
import { named, type SitterFile, type SyntaxNode } from "./sitter.js";

/**
 * Minimal-API route prefixes across methods and files.
 *
 * A method taking a route builder (`MapOrders(this IEndpointRouteBuilder app)`) is an *origin* per builder
 * parameter; a prefix inside it is relative to that origin. Every call of such a method is a *flow* into the
 * origin: extension calls on a group, static calls, instance calls, calls through an interface (every method of
 * that name, inferred) and `T.Map(app)` on a type parameter (bound by the `MapEndpoint<GetOrder>()` callers).
 * A method called with two groups has two prefixes; one without a visible caller has the empty prefix.
 *
 * String parameters used in route paths (`MapOrders(this IEndpointRouteBuilder g, string prefix)`) take the
 * argument of the same call, or the declared default: see route-params.ts.
 */

/** Prefix of a route builder: absolute, or relative to a builder parameter. */
export interface RoutePrefix {
  origin?: string;
  res: Resolved;
}

/** What route tracking needs from a C# file. */
interface RouteFile {
  f: SitterFile;
  lookup(name: string, at: SyntaxNode): { decl: SyntaxNode; typeNode?: SyntaxNode; init?: SyntaxNode } | undefined;
  groupPrefix(expr: SyntaxNode): RoutePrefix;
  /** Route text, with string parameters as markers. */
  path(expr: SyntaxNode): Resolved;
}

/** A prefix flowing into a builder parameter, with the string arguments of the same call. */
interface Flow extends RoutePrefix {
  args?: Env;
}

interface Solved {
  /** Stands for prefixes beyond the limit: the reason to report. */
  capped?: string;
  res: Resolved;
  env: Env;
}

const BUILDER = /^(?:IApplicationBuilder|IEndpointRouteBuilder|RouteGroupBuilder|WebApplication|IVersionedEndpointRouteBuilder)$/;
/** Members of a pipeline builder; a lambda calling one on its parameter configures a branch. */
const PIPELINE = /^(?:Use\w*|Run|Map\w*)$/;

/** Implicit or explicit parameter of a lambda. */
const lambdaParam = (l: SyntaxNode): SyntaxNode | undefined => {
  const first = named(l)[0];
  if (first?.type === "identifier" && l.childForFieldName("body")?.id !== first.id) return first;
  const list = named(l).find((k) => k.type === "parameter_list");
  const params = named(list).filter((k) => k.type === "parameter");
  return params.length === 1 ? (params[0].childForFieldName("name") ?? undefined) : undefined;
};

/**
 * Call whose callback receives the builder `name` at `at`: `app.UseEndpoints(e => ..)`, `app.Map("/x", b => ..)`,
 * `app.MapWhen(p, b => ..)`. `path` is the prefix the callback runs under.
 */
export function callbackOf(f: SitterFile, name: string, at: SyntaxNode): { recv: SyntaxNode; path?: SyntaxNode } | undefined {
  for (let l = enclosing(at, LAMBDA); l; l = enclosing(l, LAMBDA)) {
    if (lambdaParam(l)?.text !== name) continue;
    const call = l.parent?.type === "argument" ? l.parent.parent?.parent : undefined;
    const m = call?.type === "invocation_expression" ? methodName(call.childForFieldName("function")) : undefined;
    if (!call || !m?.recv) return undefined;
    if (/^(?:UseEndpoints|MapWhen|UseWhen)$/.test(m.name)) return { recv: m.recv };
    const args = f.call(call)?.args ?? [];
    return m.name === "Map" && args[1] && configures(f, args[1]) ? { recv: m.recv, path: args[0] } : undefined;
  }
  return undefined;
}

const LAMBDA = new Set(["lambda_expression"]);

/** The lambda takes an application builder (a pipeline branch), not a request. */
function configures(f: SitterFile, expr: SyntaxNode): boolean {
  const l = f.unwrap(expr);
  if (l.type !== "lambda_expression") return false;
  const p = lambdaParam(l);
  if (!p) return false;
  const type = p.parent?.type === "parameter" ? p.parent.childForFieldName("type") : undefined;
  if (type) return typeRef(type)?.name === "IApplicationBuilder";
  return f.nodesOfType("invocation_expression", l).some((c) => {
    let m = methodName(c.childForFieldName("function"));
    if (!m || !PIPELINE.test(m.name)) return false;
    // `b.UseRouting().UseEndpoints(..)`
    for (let r = m.recv && f.unwrap(m.recv); r; r = m?.recv && f.unwrap(m.recv)) {
      if (r.type === "identifier") return r.text === p.text;
      if (r.type !== "invocation_expression") return false;
      m = methodName(r.childForFieldName("function"));
    }
    return false;
  });
}

const METHODS = new Set(["method_declaration", "local_function_statement"]);
const CLASSES = new Set(["class_declaration", "record_declaration", "struct_declaration", "interface_declaration"]);
const MAX_PREFIXES = 64;

/** Sources that can take part: they name a builder type. */
export const ROUTE_SOURCE = /\b(?:IEndpointRouteBuilder|RouteGroupBuilder|MapGroup|WebApplication|IVersionedEndpointRouteBuilder|IApplicationBuilder|UseEndpoints)\b|\.Map[A-Z]\w*\s*[(<]/;

/** Origin id of a parameter declaration that is a route builder. */
export function builderOrigin(rel: string, param: SyntaxNode): string | undefined {
  const list = param.parent;
  const owner = list?.parent;
  if (param.type !== "parameter" || !owner || !METHODS.has(owner.type)) return undefined;
  if (!BUILDER.test(typeRef(param.childForFieldName("type"))?.name ?? "")) return undefined;
  const i = named(list).filter((p) => p.type === "parameter").findIndex((p) => p.id === param.id);
  return `${rel}:${owner.startIndex}#${i}`;
}

/** Method declaring string parameter `param`: the scope of its marker. */
export function stringParamScope(rel: string, param: SyntaxNode): { key: string; method: SyntaxNode } | undefined {
  const owner = param.parent?.parent;
  if (param.type !== "parameter" || !owner || !METHODS.has(owner.type) || !isString(param)) return undefined;
  return { key: `${rel}:${owner.startIndex}`, method: owner };
}

const isString = (param: SyntaxNode) => /^(?:string|String|System\.String)\??$/.test(param.childForFieldName("type")?.text ?? "");

interface RouteMethod {
  key: string;
  name: string;
  cls: string | undefined;
  service: string;
  ext: boolean;
  isStatic: boolean;
  /** Parameter names; the builder ones have an origin. */
  params: { name: string; builder: boolean; string: boolean; fallback?: Resolved }[];
  typeParams: string[];
  /** Takes one IApplicationBuilder: can configure a pipeline branch. */
  pipeline: boolean;
}

/** `T.Map(app)` inside a generic method: resolved per type argument at the call sites. */
interface Forward {
  typeIndex: number;
  method: string;
  args: { index: number; prefix: RoutePrefix; text: Resolved }[];
}

const doubts = (r: Resolved) => r.notes.length + r.problems.length;

/** Default of `string prefix = "/orders"`. */
function defaultValue(p: SyntaxNode): SyntaxNode | undefined {
  const clause = named(p).find((k) => k.type === "equals_value_clause");
  if (clause) return clause.namedChild(0) ?? undefined;
  return p.children.some((k) => k?.type === "=") ? (named(p).pop() ?? undefined) : undefined;
}

const classOf = (n: SyntaxNode) => enclosing(n, CLASSES)?.childForFieldName("name")?.text;

export class RouteFlow {
  private readonly byName = new Map<string, RouteMethod[]>();
  private readonly forwards = new Map<string, Forward[]>();
  private readonly flows = new Map<string, Flow[]>();
  private readonly solved = new Map<string, Solved[]>();
  private readonly joins = new Map<string, string>();
  private readonly params = new ParamCalls();
  /** Recursive flows skipped so far: results computed without one are final. */
  private cuts = 0;
  /** Parameters typed RouteGroupBuilder: always below a prefix of the caller. */
  private readonly groups = new Set<string>();

  /** Pass 1: methods with a route builder parameter, or mapping routes with a string parameter. */
  collect(file: RouteFile, service: string): void {
    for (const m of file.f.nodesOfType([...METHODS])) {
      const params = named(m.childForFieldName("parameters")).filter((p) => p.type === "parameter");
      if (!params.some((p) => builderOrigin(file.f.rel, p)) && !(params.some(isString) && /\.Map[A-Z]\w*\s*[(<]/.test(m.text))) continue;
      const name = m.childForFieldName("name")?.text;
      if (!name) continue;
      const typeParams = named(named(m).find((k) => k.type === "type_parameter_list")).map((t) => t.childForFieldName("name")?.text ?? t.text);
      const method: RouteMethod = {
        key: `${file.f.rel}:${m.startIndex}`,
        name,
        cls: m.type === "method_declaration" ? classOf(m) : undefined,
        service,
        ext: named(params[0]).some((k) => k.type === "parameter_modifier" && k.text === "this"),
        isStatic: named(m).some((k) => k.type === "modifier" && k.text === "static"),
        params: params.map((p) => {
          const value = isString(p) ? defaultValue(p) : undefined;
          return { name: p.childForFieldName("name")?.text ?? "", builder: !!builderOrigin(file.f.rel, p), string: isString(p), ...(value ? { fallback: file.path(value) } : {}) };
        }),
        typeParams,
        pipeline: params.length === 1 && typeRef(params[0].childForFieldName("type"))?.name === "IApplicationBuilder",
      };
      params.forEach((p, i) => {
        if (typeRef(p.childForFieldName("type"))?.name === "RouteGroupBuilder") this.groups.add(`${method.key}#${i}`);
      });
      const list = this.byName.get(name);
      if (list) list.push(method);
      else this.byName.set(name, [method]);
    }
  }

  /** Pass 2: calls on a type parameter of the enclosing method. */
  collectForwards(file: RouteFile): void {
    this.calls(file, (n, name, recv) => {
      const owner = recv?.type === "identifier" ? this.genericOwner(n, recv.text) : undefined;
      if (!owner) return;
      const key = `${file.f.rel}:${owner.node.startIndex}`;
      const args = (file.f.call(n)?.args ?? []).map((a, index) => ({ index, prefix: file.groupPrefix(a), text: file.path(a) }));
      this.forwards.set(key, [...(this.forwards.get(key) ?? []), { typeIndex: owner.index, method: name, args }]);
    });
  }

  /** `app.Map("/x", b => ..)` / `app.Map("/x", HandleBranch)`: a branch of the pipeline, not an endpoint. */
  branch(f: SitterFile, args: SyntaxNode[]): RouteMethod | boolean {
    const target = args[1] && f.unwrap(args[1]);
    if (!target) return false;
    if (target.type !== "identifier") return configures(f, target);
    const cls = classOf(target);
    return (this.byName.get(target.text) ?? []).find((m) => (m.cls === cls || m.cls === undefined) && m.key.startsWith(`${f.rel}:`) && m.pipeline) ?? false;
  }

  /** A builder variable that holds one of several values. */
  join(alts: RoutePrefix[], note: string): RoutePrefix {
    const id = alts.map((a) => `${a.origin ?? ""}\u0001${a.res.text}`).join("\u0002");
    const key = this.joins.get(id) ?? `J:${this.joins.size}`;
    this.joins.set(id, key);
    if (!this.flows.has(key)) for (const a of alts) this.flow(key, { ...a, res: { ...a.res, notes: [...a.res.notes, note] } });
    return { origin: key, res: emptyRes() };
  }

  /** Pass 3: prefixes flowing into builder parameters. */
  collectFlows(file: RouteFile, service: string): void {
    const f = file.f;
    for (const n of f.nodesOfType("invocation_expression")) {
      const m = methodName(n.childForFieldName("function"));
      if (m?.name !== "Map" || !m.recv) continue;
      const args = f.call(n)?.args ?? [];
      const target = this.branch(f, args);
      if (typeof target === "boolean") continue;
      const before = file.groupPrefix(m.recv);
      this.flow(`${target.key}#0`, { ...before, res: mergeRes([before.res, file.path(args[0])]) });
    }
    this.calls(file, (n, name, recv, typeArgs) => {
      if (recv?.type === "identifier" && this.genericOwner(n, recv.text)) return;
      const c = f.call(n);
      if (!c) return;
      const targets = this.targets(file, name, recv, n, service);
      for (const t of targets.methods) {
        const viaReceiver = targets.extension;
        const at = (i: number): SyntaxNode | undefined => (viaReceiver && i === 0 ? recv : (c.args[i - (viaReceiver ? 1 : 0)] ?? c.kwargs.find(([k]) => k === t.params[i].name)?.[1]));
        const note = targets.weak ? [`route prefix from ${name}(...) called through an interface`] : [];
        const noted = (r: Resolved): Resolved => (note.length ? { ...r, notes: [...r.notes, ...note] } : r);
        const env = this.strings(t, (i) => {
          const value = at(i);
          return value && noted(file.path(value));
        });
        const bound = new Map<string, RoutePrefix>();
        t.params.forEach((p, i) => {
          const value = p.builder ? at(i) : undefined;
          if (!value) return;
          const prefix = file.groupPrefix(value);
          const flow = { ...prefix, res: noted(prefix.res), args: env };
          bound.set(`${t.key}#${i}`, flow);
          this.flow(`${t.key}#${i}`, flow);
        });
        for (const fw of this.forwards.get(t.key) ?? []) {
          const cls = typeArgs[fw.typeIndex];
          for (const target of (this.byName.get(fw.method) ?? []).filter((m) => m.cls === cls)) {
            // the forwarding call is written in the terms of `t`
            const args = nest(env, this.strings(target, (i) => fw.args.find((a) => a.index === i)?.text));
            for (const a of fw.args) {
              if (!target.params[a.index]?.builder) continue;
              const outer = a.prefix.origin ? bound.get(a.prefix.origin) : undefined;
              const own = bind(a.prefix.res, env);
              this.flow(`${target.key}#${a.index}`, { ...(outer ? { origin: outer.origin, res: mergeRes([outer.res, own]) } : { ...a.prefix, res: own }), args });
            }
          }
        }
      }
    });
  }

  /** String arguments of one call of `t`, recorded as a known call. */
  private strings(t: RouteMethod, at: (i: number) => Resolved | undefined): Env {
    const env = new Map<string, Resolved>();
    t.params.forEach((p, i) => {
      const value = p.string ? (at(i) ?? p.fallback) : undefined;
      if (value) env.set(paramKey(t.key, p.name), value);
    });
    if (t.params.some((p) => p.string)) this.params.add(t.key, env);
    return env;
  }

  /** Full paths of a route `path` mapped on a builder: one per way the builder and the strings reach it. */
  paths(p: RoutePrefix, path: Resolved): { paths: Resolved[]; capped?: string } {
    const out = new Map<string, Resolved>();
    let capped: string | undefined;
    const bases: Solved[] = p.origin ? this.solve(p.origin, new Set()) : [{ res: emptyRes(), env: NO_ENV }];
    for (const base of bases) {
      if (base.capped) {
        capped = base.capped;
        continue;
      }
      const expanded = this.params.expand(mergeRes([base.res, bind(mergeRes([p.res, path]), base.env)]));
      capped ??= expanded.capped;
      for (const r of expanded.paths) {
        const old = out.get(r.text);
        if (!old || doubts(old) > doubts(r)) out.set(r.text, r);
      }
    }
    return { paths: [...out.values()], ...(capped ? { capped } : {}) };
  }

  /** A loop over literal strings: one environment per element. */
  loop(scope: string, envs: () => Env[]): void {
    if (!this.params.has(scope)) for (const e of envs()) this.params.add(scope, e);
  }

  private solve(origin: string, active: Set<string>): Solved[] {
    const known = this.solved.get(origin);
    if (known) return known;
    if (active.has(origin)) {
      this.cuts++;
      return [];
    }
    const before = this.cuts;
    active.add(origin);
    const out = new Map<string, Solved>();
    let capped: string | undefined;
    for (const flow of this.flows.get(origin) ?? []) {
      const bases: Solved[] = flow.origin ? this.solve(flow.origin, active) : [{ res: emptyRes(), env: NO_ENV }];
      for (const base of bases) {
        if (base.capped) {
          capped = base.capped;
          continue;
        }
        const r = { res: mergeRes([base.res, bind(flow.res, base.env)]), env: nest(base.env, flow.args) };
        const key = [r.res.text, ...[...r.env].map(([k, v]) => `${k}=${v.text}`)].join("\u0000");
        const old = out.get(key);
        // the same prefix reached twice: keep the more certain one
        if (!old && out.size >= MAX_PREFIXES) capped = tooMany(MAX_PREFIXES);
        if ((!old && out.size < MAX_PREFIXES) || (old && doubts(old.res) > doubts(r.res))) out.set(key, r);
      }
    }
    active.delete(origin);
    const uncalled = this.groups.has(origin) ? ["RouteGroupBuilder parameter: no known caller, prefix unknown"] : [];
    const result: Solved[] = out.size ? [...out.values(), ...(capped ? [{ res: emptyRes(), env: NO_ENV, capped }] : [])] : [{ res: { ...emptyRes(), problems: uncalled }, env: NO_ENV }];
    // inside a cycle the result is partial: only the outermost call is final
    if (!active.size || this.cuts === before) this.solved.set(origin, result);
    return result;
  }

  private flow(origin: string, prefix: Flow): void {
    const list = this.flows.get(origin);
    if (list) list.push(prefix);
    else this.flows.set(origin, [prefix]);
  }

  private calls(file: RouteFile, cb: (n: SyntaxNode, name: string, recv: SyntaxNode | undefined, typeArgs: string[]) => void): void {
    for (const n of file.f.nodesOfType("invocation_expression")) {
      const fn = n.childForFieldName("function");
      const m = methodName(fn);
      if (!m || !this.byName.has(m.name)) continue;
      const id = fn?.type === "member_access_expression" ? fn.childForFieldName("name") : fn;
      const list = id?.type === "generic_name" ? named(id).find((k) => k.type === "type_argument_list") : undefined;
      cb(n, m.name, m.recv ? file.f.unwrap(m.recv) : undefined, named(list).map((t) => typeRef(t)?.name ?? ""));
    }
  }

  private genericOwner(at: SyntaxNode, name: string): { node: SyntaxNode; index: number } | undefined {
    for (let m = enclosing(at, METHODS); m; m = enclosing(m, METHODS)) {
      const index = named(named(m).find((k) => k.type === "type_parameter_list")).findIndex((t) => (t.childForFieldName("name")?.text ?? t.text) === name);
      if (index >= 0) return { node: m, index };
    }
    return undefined;
  }

  /** Methods a call can reach. */
  private targets(file: RouteFile, name: string, recv: SyntaxNode | undefined, at: SyntaxNode, service: string): { methods: RouteMethod[]; extension: boolean; weak?: boolean } {
    let all = this.byName.get(name) ?? [];
    if (all.some((m) => m.service === service)) all = all.filter((m) => m.service === service);
    if (!recv || recv.type === "this_expression") {
      const cls = classOf(at);
      const own = all.filter((m) => m.cls === cls || (m.cls === undefined && m.key.startsWith(`${file.f.rel}:`)));
      return { methods: own, extension: false };
    }
    const declared = recv.type === "identifier" ? file.lookup(recv.text, at) : undefined;
    if (!declared && /^[\w.]+$/.test(recv.text)) {
      const cls = lastSeg(recv.text);
      const stat = all.filter((m) => m.isStatic && m.cls === cls);
      if (stat.length) return { methods: stat, extension: false };
    }
    const ext = all.filter((m) => m.ext);
    if (ext.length) return { methods: ext, extension: true };
    const instance = all.filter((m) => !m.isStatic);
    // `new Orders()`, `var o = new Orders()` or a declared type
    const made = recv.type === "object_creation_expression" ? recv : declared?.init && file.f.unwrap(declared.init);
    const type = made?.type === "object_creation_expression" ? made.childForFieldName("type") : declared?.typeNode;
    const cls = typeRef(type)?.name;
    const typed = instance.filter((m) => m.cls === cls);
    // an interface or base type lists the method without a body worth following: reach the implementations
    if (typed.length && !/^I[A-Z]/.test(cls ?? "")) return { methods: typed, extension: false };
    return { methods: instance, extension: false, weak: true };
  }
}
