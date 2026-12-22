import type { Resolved } from "../ts-shared.js";
import { emptyResolved, httpCall, importsAny, joinResolved, stepsOf, type Jvm, type Step } from "./jvm-ast.js";
import { httpMethods, withMethod, type HttpMethodValue } from "./jvm-methods.js";
import { scopesOf, valueOf, type Decl } from "./jvm-scope.js";
import type { SyntaxNode } from "./sitter.js";

/**
 * Requests built with `java.net.http.HttpRequest.newBuilder()` and OkHttp's `Request.Builder()`, one call per `build()`.
 * The builder is followed through a variable and the statements on it. Without a method call both send GET.
 */

const JDK = /^java\.net\.http$/;
const OKHTTP = /^okhttp3$/;
const VERB = { jdk: /^(?:GET|POST|PUT|DELETE|HEAD)$/, okhttp: /^(?:get|post|put|delete|patch|head)$/ };

/** `"http://x"`, `URI.create(..)`, `new URI(..)`, `UriBuilder.fromUri(..).path(..).build(..)`, `"..".toHttpUrl()`, or a variable holding one. */
export function uriOf(j: Jvm, expr: SyntaxNode, depth = 0): Resolved {
  const { file } = j;
  const u = file.unwrap(expr);
  if (file.isCall(u) && depth < 6) {
    const c = file.call(u);
    const { root, steps } = stepsOf(file, u);
    const only = steps.length === 1 ? steps[0] : undefined;
    if (/^UR[IL]$/.test(c?.typeName ?? (root ? "" : (only?.name ?? ""))) && c?.args[0]) return uriOf(j, c.args[0], depth + 1);
    if (/^(?:URI|HttpUrl)$/.test(root?.text ?? "") && /^(?:create|parse|get)$/.test(steps[0]?.name ?? "") && steps[0].args[0]) return uriOf(j, steps[0].args[0], depth + 1);
    if (root && only && /^toHttpUrl(?:OrNull)?$/.test(only.name)) return uriOf(j, root, depth + 1);
    if (root?.text === "UriBuilder" && /^from(?:Uri|Path)$/.test(steps[0]?.name ?? "") && steps[0].args[0])
      return joinResolved([uriOf(j, steps[0].args[0], depth + 1), ...steps.slice(1).filter((s) => /^(?:path|segment)$/.test(s.name)).flatMap((s) => s.args.map((a) => file.resolve(a)))]);
  } else if (/^(?:this\.)?\w+$/.test(u.text) && depth < 6) {
    const type = scopesOf(file).lookup(u.text, u)?.type?.text;
    const value = !type || /^(?:UR[IL]|UriBuilder|HttpUrl)$/.test(type) ? valueOf(file, u.text, u) : undefined;
    if (value && file.isCall(file.unwrap(value))) return uriOf(j, value, depth + 1);
  }
  return file.resolve(u);
}

export function httpClients(j: Jvm): void {
  const { file, unit } = j;
  if (!importsAny(unit, JDK) && !importsAny(unit, OKHTTP)) return;
  const scopes = scopesOf(file);
  const calls = file.nodesOfType(j.java ? "method_invocation" : "call_expression");
  type Built = { kind: "jdk" | "okhttp"; steps: Step[] };

  const isType = (text: string | undefined, module: RegExp, name: RegExp) => {
    const ti = text ? unit.typeInfo(text) : undefined;
    return !!ti?.module && module.test(ti.module) && name.test([ti.outer, ti.simple].filter(Boolean).join("."));
  };
  const builderType = (text: string | undefined): Built["kind"] | undefined =>
    isType(text, OKHTTP, /^Request\.Builder$/) ? "okhttp" : isType(text, JDK, /^HttpRequest\.Builder$/) ? "jdk" : undefined;

  /** Calls made on a new builder, in order. */
  const built = (expr: SyntaxNode, at: SyntaxNode, depth = 0): Built | undefined => {
    const { root, steps } = stepsOf(file, expr);
    if (!root || depth > 3) return undefined;
    if (root.type === "object_creation_expression") return builderType(root.childForFieldName("type")?.text) === "okhttp" ? { kind: "okhttp", steps } : undefined;
    if (steps[0]?.name === "newBuilder" && isType(root.text, JDK, /^HttpRequest$/)) return { kind: "jdk", steps };
    if (steps[0]?.name === "Builder" && isType(root.text, OKHTTP, /^Request$/)) return { kind: "okhttp", steps };
    const d: Decl | undefined = /^(?:this\.)?\w+$/.test(root.text) ? scopes.lookup(root.text, root) : undefined;
    if (!d) return undefined;
    const init = d.init && built(d.init, at, depth + 1);
    const kind = init?.kind ?? builderType(d.type?.text);
    if (!kind) return undefined;
    const statements = calls
      .filter((c) => c.endIndex <= at.startIndex && c.parent?.type !== "method_invocation" && c.parent?.type !== "navigation_expression")
      .map((c) => stepsOf(file, c))
      .filter((s) => s.root && s.root.id !== root.id && /^(?:this\.)?\w+$/.test(s.root.text) && scopes.lookup(s.root.text, s.root) === d);
    return { kind, steps: [...(init?.steps ?? []), ...statements.flatMap((s) => s.steps), ...steps] };
  };

  for (const n of calls) {
    const receiver = j.java ? n.childForFieldName("object") : n.namedChild(0)?.type === "navigation_expression" ? n.namedChild(0)!.namedChild(0) : null;
    if (!receiver || stepsOf(file, n).steps.at(-1)?.name !== "build") continue;
    const b = built(receiver, n);
    if (!b) continue;
    const verbs: HttpMethodValue[][] = b.steps.flatMap((s) => (VERB[b.kind].test(s.name) ? [[{ method: s.name.toUpperCase() }]] : s.name === "method" && s.args[0] ? [httpMethods(unit, s.args[0])] : []));
    const url = b.steps.filter((s) => (s.name === "uri" || s.name === "url" || s.name === "newBuilder") && s.args.length === 1).at(-1)?.args[0];
    if (!url && !verbs.length) continue;
    const methods = !verbs.length
      ? [{ method: "GET" }]
      : verbs.length === 1
        ? verbs[0]
        : verbs.flat().map((m) => ({ method: m.method, note: m.note ?? `one of ${verbs.length} methods set on the builder` }));
    const target = url ? uriOf(j, url) : { ...emptyResolved("${url}"), problems: ["the request builder's URL is not set here"] };
    for (const m of methods) httpCall(j, m.method, withMethod(target, m), url?.text ?? n.text, n, b.kind === "jdk" ? "java-http" : "okhttp");
  }
}
