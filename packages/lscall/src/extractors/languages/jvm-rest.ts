import type { Resolved } from "../ts-shared.js";
import { jvmIndex } from "./jvm-index.js";
import {
  annotationsOf, classAnnotations,
  arity,
  classLiteral,
  emptyResolved,
  findAnnotation,
  findClass,
  httpCall,
  joinResolved,
  lastSeg,
  methodName,
  openUnit,
  pushRoute,
  reportGap,
  stepsOf,
  urlOf,
  type Ann,
  type ClassInfo,
  type Jvm,
  type JvmUnit,
} from "./jvm-ast.js";
import { configValue } from "./jvm-config.js";
import { httpMethods, withMethod, type HttpMethodValue } from "./jvm-methods.js";
import { scopesOf, valueOf } from "./jvm-scope.js";
import type { SyntaxNode } from "./sitter.js";

/**
 * JAX-RS (`jakarta.ws.rs` / `javax.ws.rs`; Quarkus REST, RESTEasy, Jersey) and MicroProfile REST clients.
 *
 * Server routes: concrete classes with a `@Path`, their own or one inherited from an interface / base class in
 * the scan. A method without JAX-RS annotations takes those of the method it implements. The path is
 * quarkus.http.root-path + (@ApplicationPath, else quarkus.rest.path) + class @Path + method @Path. Sub-resource
 * locators and verb methods of a class without any @Path are reported as gaps: their mount point is not known.
 *
 * Clients: an interface with `@RegisterRestClient` is an outgoing call per method, located at the declaration
 * like `@FeignClient`, and never a server route. Base URL: `quarkus.rest-client.<key>.url|uri` or
 * `<key>/mp-rest/url|uri` for the class name and the configKey, then `baseUri`. Interfaces without the
 * annotation are clients where `RestClientBuilder...build(X.class)` is called.
 */

const JAXRS = /^(?:jakarta|javax)\.ws\.rs$/;
const REST_CLIENT = /^org\.eclipse\.microprofile\.rest\.client/;
const VERBS = ["GET", "POST", "PUT", "DELETE", "PATCH", "HEAD", "OPTIONS"];

interface Value {
  unit: JvmUnit;
  node: SyntaxNode;
}

interface ResourceMethod {
  name: string;
  /** name/arity, to match an implementation with the declaration it overrides */
  key: string;
  /** Empty for a sub-resource locator. */
  verbs: HttpMethodValue[];
  path?: Value;
  /** The method in the class being extracted; undefined when only inherited. */
  at?: SyntaxNode;
}

interface Resource {
  path?: Value;
  methods: ResourceMethod[];
}

const pathOf = (unit: JvmUnit, anns: Ann[]): Value | undefined => {
  const a = anns.find((x) => unit.is(x, "Path", JAXRS));
  const node = a && (a.positional[0] ?? a.named.get("value"));
  return node && { unit, node };
};
const resolved = (v: Value | undefined): Resolved[] => (v ? [v.unit.file.resolve(v.node)] : []);

/** `@GET`, or a method annotation of the scan that is itself annotated `@HttpMethod("PURGE")`. */
function verbOf(unit: JvmUnit, a: Ann): HttpMethodValue[] {
  if (VERBS.some((v) => unit.is(a, v, JAXRS))) return [{ method: a.name }];
  const decl = findAnnotation(unit, a);
  const m = decl && classAnnotations(decl.unit.file, decl.node).find((x) => decl.unit.is(x, "HttpMethod", JAXRS));
  const value = m && (m.positional[0] ?? m.named.get("value"));
  if (value) return httpMethods(decl!.unit, value).map((v) => ({ method: v.method, note: v.note ?? `HTTP method of @${a.name}` }));
  return [];
}

/** JAX-RS view of a class including what it inherits from supertypes declared in the scan. */
function resourceOf(unit: JvmUnit, cls: ClassInfo, depth = 0): Resource {
  const out: Resource = { path: pathOf(unit, cls.anns), methods: [] };
  const plain = new Map<string, SyntaxNode>();
  for (const m of cls.methods) {
    const anns = annotationsOf(unit.file, m);
    const verbs = anns.flatMap((a) => verbOf(unit, a));
    const path = pathOf(unit, anns);
    const name = methodName(unit.file, m);
    const key = `${name}/${arity(m)}`;
    if (verbs.length || path) out.methods.push({ name, key, verbs, path, at: m });
    else plain.set(key, m);
  }
  if (depth > 5) return out;
  const own = new Set(out.methods.map((m) => m.key));
  for (const s of cls.supers) {
    const up = jvmIndex(unit.file.ctx).jaxRs.has(lastSeg(s.replace(/[<(][\s\S]*$/, "").trim())) ? findClass(unit, s) : undefined;
    if (!up || up.cls === cls) continue;
    const r = resourceOf(up.unit, up.cls, depth + 1);
    // implementing a REST client interface (a mock, a decorator) does not expose its path
    if (!isRestClient(up.unit, up.cls)) out.path ??= r.path;
    for (const m of r.methods) {
      if (own.has(m.key)) continue;
      own.add(m.key);
      out.methods.push({ ...m, at: plain.get(m.key) });
    }
  }
  return out;
}

const isRestClient = (unit: JvmUnit, cls: ClassInfo) => cls.isInterface && cls.anns.some((a) => unit.is(a, "RegisterRestClient", REST_CLIENT));

/** Prefix of every JAX-RS route of the application, with a problem when several applications compete. */
function applicationPrefix(j: Jvm): Resolved[] {
  const out: Resolved[] = [];
  const root = configValue(j.file, "quarkus.http.root-path");
  if (root) out.push(root);
  const apps: { dir: string; value: Value }[] = [];
  for (const abs of jvmIndex(j.ctx).files.applicationPath.get(j.service) ?? []) {
    const unit = openUnit(j.ctx, abs);
    for (const cls of unit?.classes() ?? []) {
      const a = cls.anns.find((x) => unit!.is(x, "ApplicationPath", JAXRS));
      const node = a && (a.positional[0] ?? a.named.get("value"));
      if (node) apps.push({ dir: sourceSet(abs), value: { unit: unit!, node } });
    }
  }
  const near = apps.filter((a) => a.dir === sourceSet(j.file.abs));
  const paths = (near.length ? near : apps).map((a) => a.value.unit.file.resolve(a.value.node));
  if (paths.length && paths.every((p) => p.text === paths[0].text)) out.push(paths[0]);
  else if (paths.length) out.push({ ...emptyResolved(), notes: [`several @ApplicationPath values (${[...new Set(paths.map((p) => p.text))].sort().join(", ")}); prefix not applied`] });
  else {
    const p = ["quarkus.rest.path", "quarkus.resteasy-reactive.path", "quarkus.resteasy.path"].map((k) => configValue(j.file, k)).find(Boolean);
    if (p) out.push(p);
  }
  return out;
}

/** `<module>/src/main` of a source file (else its directory). */
const sourceSet = (abs: string) => /^(.*[\\/]src[\\/]\w+)[\\/](?:java|kotlin)[\\/]/.exec(abs)?.[1] ?? "";

export function jaxRs(j: Jvm): void {
  let prefix: Resolved[] | undefined;
  for (const cls of j.unit.classes()) {
    if (isRestClient(j.unit, cls)) {
      restClient(j, j.unit, cls, undefined);
      continue;
    }
    if (cls.isInterface || cls.isAbstract) continue;
    if (!jvmIndex(j.ctx).jaxRs.has(cls.name)) continue;
    const res = resourceOf(j.unit, cls);
    if (!res.path) {
      const own = res.methods.find((m) => m.at && m.verbs.length);
      if (own) reportGap(j, `JAX-RS class ${cls.name} has no @Path: the mount point of its methods is unknown (sub-resource?)`, own.at!, "jax-rs");
      continue;
    }
    prefix ??= applicationPrefix(j);
    for (const m of res.methods) {
      const at = m.at ?? cls.node;
      if (!m.verbs.length) {
        reportGap(j, `JAX-RS sub-resource locator ${cls.name}.${m.name}(): routes of the returned resource are not followed`, at, "jax-rs");
        continue;
      }
      const r = joinResolved([...prefix, ...resolved(res.path), ...resolved(m.path)]);
      const expr = [res.path.node.text, m.path?.node.text].filter(Boolean).join(" + ");
      for (const verb of m.verbs) pushRoute(j, verb.method, withMethod(r, verb), expr, at, "jax-rs");
    }
  }
  programmaticClients(j);
}

/** Outgoing calls of a REST client interface; `at` = where it is built (default: each method declaration). */
function restClient(j: Jvm, unit: JvmUnit, cls: ClassInfo, built: { at: SyntaxNode; base: Resolved | undefined } | undefined): void {
  const res = resourceOf(unit, cls);
  const base = built ? built.base : clientBase(j, unit, cls);
  for (const m of res.methods) {
    const at = built?.at ?? m.at ?? cls.node;
    if (!m.verbs.length) {
      reportGap(j, `REST client sub-resource ${cls.name}.${m.name}(): calls of the returned client are not followed`, at, "rest-client");
      continue;
    }
    const parts = [...resolved(res.path), ...resolved(m.path)];
    const r = urlOf(base, emptyResolved(), joinResolved(parts));
    if (!base) r.notes.push(`base URL of REST client ${cls.name} is not configured in this module`);
    for (const verb of m.verbs) httpCall(j, verb.method, withMethod(r, verb), [res.path?.node.text, m.path?.node.text].filter(Boolean).join(" + ") || cls.name, at, "rest-client");
  }
}

function clientBase(j: Jvm, unit: JvmUnit, cls: ClassInfo): Resolved | undefined {
  const reg = cls.anns.find((a) => unit.is(a, "RegisterRestClient", REST_CLIENT));
  const configKey = reg?.named.get("configKey");
  const keys = [[unit.pkg, cls.name].filter(Boolean).join("."), cls.name];
  if (configKey) keys.push(j.file.resolve(configKey).text);
  for (const k of keys) {
    for (const name of [`quarkus.rest-client.${k}.uri`, `quarkus.rest-client.${k}.url`, `${k}/mp-rest/uri`, `${k}/mp-rest/url`]) {
      const v = configValue(j.file, name);
      if (v) return v;
    }
  }
  const baseUri = reg?.named.get("baseUri");
  return baseUri && j.file.resolve(baseUri);
}

/** `RestClientBuilder.newBuilder().baseUri(URI.create("http://x")).build(Api.class)` */
function programmaticClients(j: Jvm): void {
  const names = [...j.unit.imports].filter(([, i]) => /RestClientBuilder$/.test(i.name)).map(([local]) => local);
  if (!names.length && !j.unit.wildcards.some((w) => REST_CLIENT.test(w))) return;
  const calls = j.file.nodesOfType(j.java ? "method_invocation" : "call_expression");
  for (const n of calls) {
    const c = j.file.call(n);
    if (c?.chain?.path[c.chain.path.length - 1] !== "build") continue;
    const decl = scopesOf(j.file).lookup(c.chain.root, n);
    if (decl ? !/RestClientBuilder$/.test(j.binding(c.chain.root, n)?.importedName ?? "") : !(names.includes(c.chain.root) || /RestClientBuilder$/.test(c.chain.root))) continue;
    const type = classLiteral(c.args[0]);
    const api = type ? findClass(j.unit, type) : undefined;
    if (!api || isRestClient(api.unit, api.cls)) continue;
    const baseOf = (x: SyntaxNode) => stepsOf(j.file, x).steps.find((s) => s.name === "baseUri" || s.name === "baseUrl")?.args[0];
    const init = decl && valueOf(j.file, c.chain.root, n);
    // `builder.baseUri(..)` as a statement of its own on the same variable
    const setter = decl && calls.find((x) => baseOf(x) && scopesOf(j.file).lookup(j.file.call(x)?.chain?.root ?? "", x) === decl);
    const arg = baseOf(n) ?? (init && baseOf(init)) ?? (setter && baseOf(setter));
    let uri = arg && j.file.unwrap(arg);
    if (uri && j.file.isCall(uri)) {
      const u = j.file.call(uri);
      if (u?.args[0] && (u.typeName === "URL" || u.typeName === "URI" || /^(?:URI\.create|URI|URL)$/.test([u.chain?.root, ...(u.chain?.path ?? [])].join(".")))) uri = u.args[0];
    }
    restClient(j, api.unit, api.cls, { at: n, base: uri && j.file.resolve(uri) });
  }
}
