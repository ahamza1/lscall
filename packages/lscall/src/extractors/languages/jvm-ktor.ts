import type { Resolved } from "../ts-shared.js";
import type { ExtractContext } from "../types.js";
import { jvmIndex } from "./jvm-index.js";
import { emptyResolved, enclosingClass, httpCall, importsAny, joinResolved, openUnit, pushRoute, reportGap, urlOf, type ClassInfo, type Jvm, type JvmUnit } from "./jvm-ast.js";
import { ANY_METHOD, httpMethods, withMethod, type HttpMethodValue } from "./jvm-methods.js";
import { scopesOf, valueOf } from "./jvm-scope.js";
import { named, type SitterFile, type SyntaxNode } from "./sitter.js";

/**
 * Ktor (Kotlin).
 *
 * Server: the routing DSL. A verb call `get("/{id}") { .. }` gets the paths of the enclosing `route("/x") { }`
 * blocks; `method(HttpMethod.X) { handle { } }` and `route("/x", HttpMethod.X) { handle { } }` too. Routes in an
 * extension function (`fun Route.orders() { .. }`) are placed under every call site of that function in the
 * service, and so are routes on a `Route` parameter (`fun orders(r: Route) { r.route("/x") { .. } }`, also of a
 * method or a constructor), a local `val api = route("/api") { }`, `with(r) { }` and `r.apply { }`. When no call
 * site is found the prefix is unknown (=> inferred). Type-safe `get<Resource> { }` routes are reported as gaps.
 *
 * Client: `client.get("url") { .. }` on an `io.ktor.client.HttpClient`, also with the URL set in the block, and
 * the base URL of `defaultRequest { }`: `url("..")`, `url { path(..) }`, `url { takeFrom("..") }`.
 */

const SERVER = /^io\.ktor\.(?:server\.)?(?:routing|application|resources)\b/;
const ROUTING = /^io\.ktor\.(?:server\.)?(?:routing|resources)\b/;
const VERBS = new Set(["get", "post", "put", "delete", "patch", "head", "options"]);
const FW = "ktor";

interface DslCall {
  name: string;
  /** `r` in `r.route("/x") { }`. */
  receiver?: SyntaxNode;
  /** Arguments in parentheses (the trailing lambda excluded). */
  args: SyntaxNode[];
  kwargs: Map<string, SyntaxNode>;
  lambda?: SyntaxNode;
  typeArgs: boolean;
}

/** DSL call `[receiver.]name[<T>](args) { lambda }`. */
function dslCall(file: SitterFile, n: SyntaxNode): DslCall | undefined {
  if (n.type !== "call_expression") return undefined;
  const out: DslCall = { name: "", args: [], kwargs: new Map(), typeArgs: false };
  // `route("/x") { }` parses as a call whose callee is the call `route("/x")`
  for (let cur: SyntaxNode | null = n; cur; ) {
    const suffix = named(cur).find((k) => k.type === "call_suffix");
    if (named(suffix).some((k) => k.type === "type_arguments")) out.typeArgs = true;
    const c = file.call(cur);
    for (const a of c?.args ?? []) {
      if (a.type === "lambda_literal") out.lambda ??= a;
      else out.args.push(a);
    }
    for (const [k, v] of c?.kwargs ?? []) out.kwargs.set(k, v);
    const callee: SyntaxNode | null = cur.namedChild(0);
    if (callee?.type === "simple_identifier") {
      out.name = callee.text;
      return out;
    }
    if (callee?.type === "navigation_expression") {
      const id = named(named(callee).find((k) => k.type === "navigation_suffix")).find((k) => k.type === "simple_identifier");
      const receiver = callee.namedChild(0);
      if (!id || !receiver) return undefined;
      out.name = id.text;
      out.receiver = file.unwrap(receiver);
      return out;
    }
    cur = callee?.type === "call_expression" ? callee : null;
  }
  return undefined;
}

/** The callee half of `route("/x") { }`: handled with its parent. */
const isCallee = (n: SyntaxNode) => n.parent?.type === "call_expression" && n.parent.namedChild(0)?.id === n.id;

/** A function (extension of Route, or taking a Route) or class (constructor taking a Route) that declares routes. */
interface Callable {
  unit: JvmUnit;
  node: SyntaxNode;
  name: string;
  /** Class a member function belongs to. */
  owner?: ClassInfo;
  /** The Route parameter; undefined when the Route is the extension receiver. */
  param?: { name: string; index: number };
}

/** The Route a DSL position adds to: path segments below a `routing { }` block or below what a callable receives. */
interface Place {
  prefix: Resolved[];
  method?: HttpMethodValue[];
  fn?: Callable;
}

const ROUTE_TYPE = /^(?:io\.ktor\.server\.routing\.)?(?:Route|Routing|RoutingNode|RoutingRoot|RoutingBuilder)\??$/;

/** Receiver type of `fun Route.orders()`. */
function receiverOf(fn: SyntaxNode): string {
  const kids = named(fn);
  const i = kids.findIndex((k) => k.type === "simple_identifier");
  return kids.slice(0, i).find((k) => k.type === "user_type")?.text ?? "";
}
const functionName = (fn: SyntaxNode) => named(fn).find((k) => k.type === "simple_identifier" || k.type === "type_identifier")?.text ?? "";
/** Parameters of a function, or of the primary constructor of a class. */
const paramsOf = (n: SyntaxNode): SyntaxNode[] =>
  named(named(n).find((k) => k.type === "function_value_parameters" || k.type === "primary_constructor")).filter((k) => k.type === "parameter" || k.type === "class_parameter");
const paramName = (p: SyntaxNode) => named(p).find((k) => k.type === "simple_identifier")?.text ?? "";
const paramType = (p: SyntaxNode) => named(p).find((k) => k.type === "user_type" || k.type === "nullable_type")?.text ?? "";

function callable(unit: JvmUnit, node: SyntaxNode, param?: string): Callable {
  const owner = node.type === "function_declaration" ? enclosingClass(unit, node) : undefined;
  const index = param === undefined ? -1 : paramsOf(node).findIndex((p) => paramName(p) === param);
  return { unit, node, name: functionName(node), ...(owner ? { owner } : {}), ...(param !== undefined ? { param: { name: param, index } } : {}) };
}

const below = (p: Place, prefix: Resolved[], method?: HttpMethodValue[]): Place => ({ ...p, prefix: [...p.prefix, ...prefix], method: method ?? p.method });

/** Path / method a `route(..)` or `method(..)` call adds. */
function segment(unit: JvmUnit, d: DslCall): { prefix: Resolved[]; method?: HttpMethodValue[] } {
  if (d.name === "method") return { prefix: [], method: d.args[0] && httpMethods(unit, d.args[0]) };
  const path = d.kwargs.get("path") ?? d.args[0];
  const method = d.kwargs.get("method") ?? d.args[1];
  return { prefix: path ? [unit.file.resolve(path)] : [], method: method && httpMethods(unit, method) };
}

/** The implicit Route receiver at a position; undefined outside the routing DSL. */
function lexicalPlace(unit: JvmUnit, n: SyntaxNode): Place | undefined {
  const { file } = unit;
  let inner: Place = { prefix: [] };
  const under = (outer: Place | undefined) => outer && below(outer, inner.prefix, inner.method);
  for (let p = n.parent; p; p = p.parent) {
    if (p.type === "function_declaration") return ROUTE_TYPE.test(receiverOf(p)) ? under({ prefix: [], fn: callable(unit, p) }) : undefined;
    if (p.type !== "call_expression" || isCallee(p)) continue;
    const d = dslCall(file, p);
    if (!d?.lambda || d.lambda.startIndex > n.startIndex || d.lambda.endIndex < n.endIndex) continue;
    if (d.name === "routing") return inner;
    if (d.name === "route" || d.name === "method") {
      const s = segment(unit, d);
      inner = { prefix: [...s.prefix, ...inner.prefix], method: inner.method ?? s.method };
      if (d.receiver) return under(routeOf(unit, d.receiver));
    } else if (d.name === "with" || ((d.name === "apply" || d.name === "run") && d.receiver)) {
      const target = d.name === "with" ? d.args[0] : d.receiver;
      const r = target && routeOf(unit, target);
      if (r) return under(r);
    }
  }
  return undefined;
}

/** The Route an expression denotes: `this`, a Route parameter or property, `route("/x") { }` or a variable holding it. */
function routeOf(unit: JvmUnit, expr: SyntaxNode, depth = 0): Place | undefined {
  const { file } = unit;
  const u = file.unwrap(expr);
  if (u.type === "this_expression") return lexicalPlace(unit, u);
  if (u.type === "call_expression") {
    const d = dslCall(file, u);
    if (d?.name === "routing") return { prefix: [] };
    if (d?.name !== "route") return undefined;
    const outer = d.receiver ? routeOf(unit, d.receiver, depth + 1) : lexicalPlace(unit, u);
    const s = segment(unit, d);
    return outer && below(outer, s.prefix, s.method);
  }
  if (depth > 4 || !/^(?:this\.)?\w+$/.test(u.text)) return undefined;
  const decl = scopesOf(file).lookup(u.text, u);
  if (!decl?.node) return undefined;
  const value = scopesOf(file).constantOf(decl);
  if (value) return routeOf(unit, value, depth + 1);
  if (!decl.type || !ROUTE_TYPE.test(decl.type.text)) return undefined;
  for (let p = decl.node.parent; p; p = p.parent) if (p.type === "function_declaration" || p.type === "class_declaration") return { prefix: [], fn: callable(unit, p, decl.name) };
  return undefined;
}

interface Site {
  unit: JvmUnit;
  at: SyntaxNode;
  call: DslCall;
}
const siteCache = new WeakMap<ExtractContext, Map<string, Map<string, Site[]>>>();

/** service -> name of a callable -> calls of that name (import aliases undone) in files using Ktor routing. */
function callSites(j: Jvm): Map<string, Site[]> {
  let m = siteCache.get(j.ctx);
  if (!m) siteCache.set(j.ctx, (m = new Map()));
  let sites = m.get(j.service);
  if (sites) return sites;
  sites = new Map();
  m.set(j.service, sites);
  const units = (jvmIndex(j.ctx).files.ktorRouting.get(j.service) ?? []).map((abs) => openUnit(j.ctx, abs)).filter((u): u is JvmUnit => u?.file.language === "kotlin");
  const names = new Set<string>();
  for (const u of units)
    for (const n of u.file.nodesOfType(["function_declaration", "class_declaration"]))
      if (ROUTE_TYPE.test(n.type === "function_declaration" ? receiverOf(n) : "") || paramsOf(n).some((p) => ROUTE_TYPE.test(paramType(p)))) names.add(functionName(n));
  for (const unit of units) {
    for (const n of unit.file.nodesOfType("call_expression")) {
      const call = isCallee(n) ? undefined : dslCall(unit.file, n);
      if (!call) continue;
      const name = (!call.receiver && unit.imports.get(call.name)?.name) || call.name;
      if (!names.has(name)) continue;
      const list = sites.get(name) ?? [];
      list.push({ unit, at: n, call });
      sites.set(name, list);
    }
  }
  return sites;
}

/** Class of an object expression: `UserRoutes(..)`, an `object`, or a variable's declared / constructed type. */
function classOf(unit: JvmUnit, expr: SyntaxNode, depth = 0): string | undefined {
  const { file } = unit;
  const u = file.unwrap(expr);
  if (u.type === "call_expression") {
    const c = file.call(u)?.chain;
    return c && !c.path.length && /^[A-Z]/.test(c.root) ? c.root : undefined;
  }
  if (u.type === "this_expression") return enclosingClass(unit, u)?.name;
  if (depth > 3 || !/^(?:this\.)?\w+$/.test(u.text)) return undefined;
  const decl = scopesOf(file).lookup(u.text, u);
  if (!decl) return /^[A-Z]/.test(u.text) ? u.text : undefined;
  if (decl.type) return unit.typeInfo(decl.type.text)?.simple;
  const value = scopesOf(file).constantOf(decl);
  return value && classOf(unit, value, depth + 1);
}

/** Does this call run `fn`? "maybe" when the object it is called on is unknown or typed as a supertype. */
function calls(site: Site, fn: Callable): boolean | "maybe" {
  const { unit, call } = site;
  if (!fn.owner) {
    if (call.receiver && fn.param) return false;
    const imp = unit.imports.get(call.name);
    return imp ? imp.module === fn.unit.pkg : unit.pkg === fn.unit.pkg || unit.wildcards.includes(fn.unit.pkg);
  }
  let type: string | undefined;
  if (call.receiver && fn.param) type = classOf(unit, call.receiver);
  else {
    // member called without an object: from its own class, or inside `with(obj) { }` / `obj.run { }`
    const own = enclosingClass(unit, site.at);
    if (own?.name === fn.owner.name && unit.pkg === fn.unit.pkg) return true;
    for (let p = site.at.parent; p && !type; p = p.parent) {
      const d = p.type === "call_expression" && !isCallee(p) ? dslCall(unit.file, p) : undefined;
      const target = d?.name === "with" ? d.args[0] : d?.name === "apply" || d?.name === "run" ? d.receiver : undefined;
      if (target && !routeOf(unit, target)) {
        type = classOf(unit, target);
        if (!type) return "maybe";
      }
    }
    if (!type) return false;
  }
  if (!type) return "maybe";
  if (type === fn.owner.name) return true;
  return fn.owner.supers.some((s) => s.replace(/<[\s\S]*$/, "") === type) ? "maybe" : false;
}

/** Every full prefix (with the method set on the way) a place is reachable under. */
function mounts(j: Jvm, place: Place, seen: readonly SyntaxNode[] = []): Place[] {
  const fn = place.fn;
  if (!fn) return [place];
  const own: Place = { prefix: place.prefix, method: place.method };
  const unknown = (note: string): Place[] => [{ ...own, prefix: [{ ...emptyResolved(), notes: [note] }, ...own.prefix] }];
  const certain: Place[] = [];
  const possible: Place[] = [];
  for (const s of seen.some((x) => x.id === fn.node.id) ? [] : (callSites(j).get(fn.name) ?? [])) {
    const how = calls(s, fn);
    if (!how) continue;
    const arg = fn.param && (s.call.kwargs.get(fn.param.name) ?? s.call.args[fn.param.index]);
    const at = fn.param ? arg && routeOf(s.unit, arg) : s.call.receiver ? routeOf(s.unit, s.call.receiver) : lexicalPlace(s.unit, s.at);
    if (at) (how === true ? certain : possible).push(...mounts(j, at, [...seen, fn.node]));
  }
  if (certain.length) return certain.map((p) => below(p, own.prefix, own.method));
  const texts = new Set(possible.map((p) => p.prefix.map((r) => r.text).join("/")));
  if (texts.size !== 1) return unknown(texts.size ? `${fn.name}() may be called under several prefixes: mount prefix unknown` : `no call of ${fn.name}() found: mount prefix unknown`);
  const p = possible[0];
  return [below({ ...p, prefix: [...p.prefix, { ...emptyResolved(), notes: [`object of the call ${fn.name}(..) not resolved: mount prefix assumed`] }] }, own.prefix, own.method)];
}

function server(j: Jvm): void {
  const { file, unit } = j;
  for (const n of file.nodesOfType("call_expression")) {
    if (isCallee(n)) continue;
    const d = dslCall(file, n);
    if (!d?.lambda) continue;
    const imp = d.receiver && VERBS.has(d.name) ? (unit.imports.get(d.name) ?? [...unit.imports.values()].find((i) => i.name === d.name && ROUTING.test(i.module))) : unit.imports.get(d.name);
    if (imp && ROUTING.test(imp.module)) d.name = imp.name; // import .. as ..
    if (!(VERBS.has(d.name) || d.name === "handle")) continue;
    if (imp ? !ROUTING.test(imp.module) : d.name !== "handle" && !unit.wildcards.some((w) => ROUTING.test(w))) continue;
    const place = d.receiver ? routeOf(unit, d.receiver) : lexicalPlace(unit, n);
    if (!place) continue;
    const own = d.kwargs.get("path") ?? d.args[0];
    // `post<Body>("/x") { body -> }` has a path; `get<Resource> { }` takes it from the @Resource class
    if (d.typeArgs && !own) {
      reportGap(j, `Ktor type-safe route ${n.text.split("{")[0].trim().slice(0, 60)}: the @Resource path is not resolved`, n, FW);
      continue;
    }
    for (const mount of mounts(j, place)) {
      const r = joinResolved([...mount.prefix, ...(own ? [file.resolve(own)] : [])]);
      r.text = r.text.replace(/\{\.\.\.\}/g, "*"); // tailcard without a name
      for (const m of d.name === "handle" ? (mount.method ?? ANY_METHOD) : [{ method: d.name.toUpperCase() }]) pushRoute(j, m.method, withMethod(r, m), own?.text ?? n.text, n, FW);
    }
  }
}

// ------------------------------------------------------------------ client

const CLIENT_CALL = /^(?:prepare)?(get|post|put|delete|patch|head|options|request)$/i;

/** First `name(..)` DSL call inside a lambda. */
function inBlock(file: SitterFile, lambda: SyntaxNode | undefined, name: string): DslCall | undefined {
  if (!lambda) return undefined;
  for (const n of file.nodesOfType("call_expression", lambda)) {
    const d = isCallee(n) ? undefined : dslCall(file, n);
    if (d?.name === name && (!d.receiver || d.receiver.text === "url")) return d;
  }
  return undefined;
}

/** URL set in a request block: `url("..")`, `url { path("a", "b") }`. */
function blockUrl(file: SitterFile, lambda: SyntaxNode | undefined): Resolved | undefined {
  const url = inBlock(file, lambda, "url");
  if (url?.args[0]) return file.resolve(url.args[0]);
  const from = inBlock(file, lambda, "takeFrom");
  if (from?.args[0]) return file.resolve(from.args[0]);
  const path = inBlock(file, lambda, "path") ?? inBlock(file, lambda, "appendPathSegments");
  return path?.args.length ? joinResolved([emptyResolved("/"), ...path.args.map((a) => file.resolve(a))]) : undefined;
}

function client(j: Jvm): void {
  const { file } = j;
  for (const n of file.nodesOfType("call_expression")) {
    if (isCallee(n)) continue;
    // `client.get("u") { }` is a call on the call `client.get("u")`
    const inner = n.namedChild(0)?.type === "call_expression" ? n.namedChild(0)! : n;
    const c = file.call(inner);
    const b = c?.chain && j.binding(c.chain.root, n);
    if (!c?.chain || c.chain.path.length !== 1 || b?.ctorName !== "HttpClient" || !/^io\.ktor\.client/.test(b.module)) continue;
    const verb = CLIENT_CALL.exec(c.chain.path[0])?.[1];
    if (!verb) continue;
    const args = c.args.filter((a) => a.type !== "lambda_literal");
    const block = [...c.args, ...(inner === n ? [] : (file.call(n)?.args ?? []))].find((a) => a.type === "lambda_literal");
    const arg = c.kwargs.find(([k]) => k === "urlString" || k === "url")?.[1] ?? args[0];
    const literal = arg && file.view(arg).isStringLike() ? file.resolve(arg) : undefined;
    const url = literal ?? blockUrl(file, block);

    // `method = HttpMethod.Post` in the block; GET is the builder's default
    const set = /request$/i.test(verb) && block ? file.nodesOfType("assignment", block).find((a) => /^(?:this\.)?method$/.test(a.namedChild(0)?.text ?? "")) : undefined;
    const methods: HttpMethodValue[] = set ? httpMethods(j.unit, set.namedChildren.at(-1)!) : [{ method: /request$/i.test(verb) ? "GET" : verb.toUpperCase() }];
    const what = arg?.text ?? n.text;
    if (!url) {
      for (const { method } of methods) j.facts.httpCalls.push({ method, path: null, confidence: "dynamic", reason: `URL is not statically resolvable: ${what.slice(0, 80)}`, loc: file.loc(n), framework: FW });
      continue;
    }
    const base = clientBase(file, c.chain.root.replace(/^this\./, ""), n);
    // a path starting with `/` replaces the base URL's path
    const target = base && url.text.startsWith("/") ? { ...url, notes: [...url.notes, ...base.notes], evidence: [...(url.evidence ?? []), ...(base.evidence ?? [])] } : urlOf(base, url);
    for (const m of methods) httpCall(j, m.method, withMethod(target, m), what, n, FW);
  }
}

/**
 * Base URL of `HttpClient(CIO) { defaultRequest { url("http://orders/api/") } }` or `install(DefaultRequest) { .. }`.
 * Ktor resolves a relative path against it as in RFC 3986: the last segment counts only when it ends with `/`, and
 * a request path starting with `/` replaces the base path (https://ktor.io/docs/client-default-request.html, rules in
 * https://api.ktor.io/2.0.x/ktor-client-core/io.ktor.client.plugins/-default-request/index.html).
 */
function clientBase(file: SitterFile, name: string, at: SyntaxNode): Resolved | undefined {
  const init = valueOf(file, name, at);
  const config = init && dslCall(file, file.unwrap(init))?.lambda;
  if (!config) return undefined;
  const install = file.nodesOfType("call_expression", config).map((n) => (isCallee(n) ? undefined : dslCall(file, n)));
  const block = install.find((d) => d?.name === "defaultRequest" || (d?.name === "install" && d.args[0]?.text === "DefaultRequest"))?.lambda;
  const base = blockUrl(file, block);
  if (!base) return undefined;
  const m = /^((?:[a-z][a-z0-9+.-]*:\/\/|\$\{)[^/]*)?(\/.*)$/is.exec(base.text);
  return m ? { ...base, text: (m[1] ?? "") + m[2].slice(0, m[2].lastIndexOf("/") + 1) } : base;
}

export function ktor(j: Jvm): void {
  if (importsAny(j.unit, SERVER)) server(j);
  if (importsAny(j.unit, /^io\.ktor\.client\b/)) client(j);
}
