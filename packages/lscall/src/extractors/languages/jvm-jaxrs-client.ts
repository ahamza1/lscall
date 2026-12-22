import type { Resolved } from "../ts-shared.js";
import { emptyResolved, enclosingClass, httpCall, importsAny, joinResolved, methodName, stepsOf, type Jvm } from "./jvm-ast.js";
import { uriOf } from "./jvm-http-clients.js";
import { httpMethods, withMethod } from "./jvm-methods.js";
import { scopesOf, valueOf } from "./jvm-scope.js";
import { named, type SyntaxNode } from "./sitter.js";

/**
 * JAX-RS client (`jakarta.ws.rs.client` / `javax.ws.rs.client`): `client.target(url).path("/x").request().get()`.
 * The chain is followed through variables, fields and helper methods holding a Client, WebTarget or
 * Invocation.Builder; a WebTarget whose origin is not in the class has an unknown base (=> inferred).
 */

const CLIENT = /^(?:jakarta|javax)\.ws\.rs\.client$/;
const FW = "jax-rs-client";
const VERB = /^(?:build)?(get|post|put|delete|head|options|trace)$/i;

type State = { kind: "factory" | "client" } | { kind: "target" | "request"; url: Resolved };

export function jaxRsClient(j: Jvm): void {
  const { file, unit } = j;
  if (!importsAny(unit, CLIENT)) return;
  const scopes = scopesOf(file);

  const byType = (text: string | undefined, name: string): State | undefined => {
    const ti = text ? unit.typeInfo(text) : undefined;
    if (!ti?.module || !CLIENT.test(ti.module)) return undefined;
    const unknown = (): Resolved => ({ ...emptyResolved("${" + name + "}"), notes: [`base URL of ${name} is not set in this class`] });
    if (ti.simple === "Client") return { kind: "client" };
    if (ti.simple === "ClientBuilder") return { kind: "factory" };
    if (ti.simple === "WebTarget") return { kind: "target", url: unknown() };
    return ti.outer === "Invocation" && ti.simple === "Builder" ? { kind: "request", url: unknown() } : undefined;
  };

  /** What a method of this class returns: its single returned expression. */
  const returned = (name: string, at: SyntaxNode): SyntaxNode | undefined => {
    const m = enclosingClass(unit, at)?.methods.find((x) => methodName(file, x) === name);
    if (!m) return undefined;
    const returns = file.nodesOfType(j.java ? "return_statement" : "jump_expression", m).filter((r) => r.text.startsWith("return"));
    if (returns.length) return returns.length === 1 ? (named(returns[0])[0] ?? undefined) : undefined;
    const body = named(m).find((k) => k.type === "function_body");
    const only = named(body)[0];
    return only?.type === "statements" ? undefined : only;
  };

  const step = (s: State, name: string, args: SyntaxNode[]): State | undefined => {
    if (/^(?:apply|also)$/.test(name)) return s;
    if (s.kind === "factory") return name === "newClient" || name === "build" ? { kind: "client" } : s;
    if (s.kind === "client") return name === "target" ? args[0] && { kind: "target", url: uriOf(j, args[0]) } : /^(?:register|property)$/.test(name) ? s : undefined;
    if (s.kind === "target") {
      if (name === "path" && args[0]) return { kind: "target", url: joinResolved([s.url, file.resolve(args[0])]) };
      if (name === "request") return { kind: "request", url: s.url };
      return /^(?:queryParam|matrixParam|register|property|resolveTemplate\w*)$/.test(name) ? s : undefined;
    }
    return /^(?:header|headers|accept\w*|cookie|cacheControl|property|async|rx)$/.test(name) ? s : undefined;
  };

  const stateOf = (expr: SyntaxNode, depth = 0): State | undefined => {
    const u = file.unwrap(expr);
    if (depth > 8) return undefined;
    if (file.isCall(u)) {
      const { root, steps } = stepsOf(file, u);
      const helper = root ? undefined : returned(steps[0]?.name ?? "", u);
      let s = root ? stateOf(root, depth + 1) : helper && stateOf(helper, depth + 1);
      for (const x of root ? steps : steps.slice(1)) s = s && step(s, x.name, x.args);
      return s;
    }
    if (!/^(?:this\.)?\w+$/.test(u.text)) return undefined;
    const decl = scopes.lookup(u.text, u);
    if (!decl) return byType(u.text, u.text);
    const declared = decl.type && byType(decl.type.text, decl.name);
    if (decl.type && !declared) return undefined;
    const value = valueOf(file, u.text, u);
    return (value && stateOf(value, depth + 1)) ?? declared;
  };

  for (const n of file.nodesOfType(j.java ? "method_invocation" : "call_expression")) {
    const last = stepsOf(file, n).steps.at(-1);
    if (!last) continue;
    const verb = VERB.exec(last.name)?.[1];
    const custom = last.name === "method" || last.name === "build";
    if (!verb && !custom) continue;
    const receiver = j.java ? n.childForFieldName("object") : n.namedChild(0)?.type === "navigation_expression" ? n.namedChild(0)!.namedChild(0) : null;
    const s = receiver ? stateOf(receiver) : undefined;
    if (s?.kind !== "request") continue;
    if (verb) httpCall(j, verb.toUpperCase(), s.url, s.url.text, n, FW);
    else if (last.args[0]) for (const m of httpMethods(unit, last.args[0])) httpCall(j, m.method, withMethod(s.url, m), s.url.text, n, FW);
  }
}
