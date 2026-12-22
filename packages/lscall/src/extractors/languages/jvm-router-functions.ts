import type { Resolved } from "../ts-shared.js";
import { annotationsOf, emptyResolved, importsAny, isLambda, joinResolved, methodName, pushRoute, reportGap, stepsOf, type Jvm } from "./jvm-ast.js";
import { reachingValues } from "./jvm-branches.js";
import { ANY_METHOD, httpMethods, withMethod, type HttpMethodValue } from "./jvm-methods.js";
import { scopesOf, valueOf, type Decl } from "./jvm-scope.js";
import { springPrefix } from "./jvm-spring.js";
import { named, type SyntaxNode } from "./sitter.js";

/**
 * Spring functional endpoints (`org.springframework.web.reactive.function.server`, `...web.servlet.function`;
 * https://docs.spring.io/spring-framework/reference/web/webflux-functional.html):
 * - `route(GET("/x"), h)`, `.andRoute(..)`, `nest(path("/a"), ..)`, `.andNest(..)`;
 * - the builder `route().GET("/x", h).path("/a", b -> ..).nest(predicate, b -> ..).route(predicate, h)`;
 * - Kotlin `router { }` / `coRouter { }`: `GET("/x", h)`, `"/a".nest { }`, `(path("/a") and accept(..)).nest { }`.
 *
 * The prefix comes from everything around a route: enclosing nests, and those around the uses of the variable or
 * method that holds the router in the same file. A router method that is neither a bean nor used there has an unknown
 * prefix (=> inferred). The application's base path is applied as for controllers, by stack.
 */

const FN = /^org\.springframework\.web\.(?:reactive\.function\.server|servlet\.function)(?:\.(?:RouterFunctions|RequestPredicates))?$/;
const VERB = /^(?:GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS)$/;
const FW = "spring-functional";

interface Predicate {
  methods?: HttpMethodValue[];
  path?: Resolved;
}

const inside = (outer: SyntaxNode | null | undefined, n: SyntaxNode) => !!outer && outer.startIndex <= n.startIndex && outer.endIndex >= n.endIndex;

export function routerFunctions(j: Jvm): void {
  const { file, unit } = j;
  if (!importsAny(unit, FN)) return;
  const scopes = scopesOf(file);
  const callType = j.java ? "method_invocation" : "call_expression";
  const calls = file.nodesOfType(callType);
  const fromSpring = (name: string) => {
    const i = unit.imports.get(name);
    return i ? FN.test(i.module) : unit.staticWildcards.some((w) => FN.test(w)) || ((!j.java || /^[A-Z]/.test(name)) && unit.wildcards.some((w) => FN.test(w)));
  };
  /** `route(..)` / `RouterFunctions.route(..)` as the first step of a chain. */
  const starts = (root: SyntaxNode | null, name: string) => (root ? /^(?:RouterFunctions|RequestPredicates)$/.test(root.text) && fromSpring(root.text) : fromSpring(name));
  const isHandler = (n: SyntaxNode) => {
    const u = file.unwrap(n);
    return isLambda(u) || u.type === "method_reference" || u.type === "callable_reference";
  };

  /** Request predicates of an expression, one per alternative (`or`); undefined when it is not a predicate. */
  const predicates = (expr: SyntaxNode, depth = 0): Predicate[] | undefined => {
    const u = file.unwrap(expr);
    if (depth > 8) return undefined;
    const combine = (op: string, a: Predicate[], b: Predicate[]): Predicate[] =>
      op === "or" ? [...a, ...b] : a.flatMap((x) => b.map((y) => ({ methods: x.methods ?? y.methods, path: x.path && y.path ? joinResolved([x.path, y.path]) : (x.path ?? y.path) })));
    if (u.type === "infix_expression") {
      const [l, op, r] = named(u);
      const a = l && predicates(l, depth + 1);
      const b = r && predicates(r, depth + 1);
      return a && b && /^(?:and|or)$/.test(op.text) ? combine(op.text, a, b) : undefined;
    }
    if (file.isCall(u)) {
      const { root, steps } = stepsOf(file, u);
      const last = steps.at(-1);
      if (!last) return undefined;
      if (/^(?:and|or)$/.test(last.name) && last.args[0]) {
        const receiver = j.java ? u.childForFieldName("object") : u.namedChild(0)?.namedChild(0);
        const a = receiver && predicates(receiver, depth + 1);
        const b = predicates(last.args[0], depth + 1);
        return a && b ? combine(last.name, a, b) : undefined;
      }
      if (steps.length !== 1 || !(starts(root, last.name) || (!root && !j.java))) return undefined;
      if (VERB.test(last.name)) return [{ methods: [{ method: last.name }], ...(last.args[0] ? { path: file.resolve(last.args[0]) } : {}) }];
      if (last.name === "path") return last.args[0] ? [{ path: file.resolve(last.args[0]) }] : undefined;
      if (last.name === "method" || last.name === "methods") return [{ methods: last.args.flatMap((a) => httpMethods(unit, a)) }];
      return [{}];
    }
    if (/^\w+$/.test(u.text)) {
      const type = scopes.lookup(u.text, u)?.type?.text;
      const value = valueOf(file, u.text, u);
      if (type === "RequestPredicate" || (value && file.isCall(file.unwrap(value)))) return value && predicates(value, depth + 1);
    }
    return [{ path: file.resolve(u) }]; // Kotlin `"/a" and accept(..)`
  };
  /** The grammar reads `(predicate).nest { }` on a new line as arguments of the statement before it. */
  const ownReceiver = (n: SyntaxNode): SyntaxNode => {
    const suffix = n.type === "call_expression" ? n.namedChild(1) : null;
    const arg = suffix && suffix.startPosition.row > n.namedChild(0)!.endPosition.row ? file.call(n)?.args[0] : undefined;
    return arg ?? n;
  };
  const nestPath = (expr: SyntaxNode): Resolved => {
    const p = predicates(expr);
    if (p?.length === 1) return p[0].path ?? emptyResolved();
    return { ...emptyResolved(), notes: [`nest predicate not resolved: ${expr.text.replace(/\s+/g, " ").slice(0, 60)}`] };
  };

  /** Is this the `RouterFunctions.Builder` a verb is called on? */
  const isBuilder = (expr: SyntaxNode | null | undefined, depth = 0): boolean => {
    if (!expr || depth > 6) return false;
    const { root, steps } = stepsOf(file, expr);
    if (steps.length && steps[0].name === "route" && !steps[0].args.length && starts(root, "route")) return !steps.some((s) => s.name === "build");
    if (!root) return false;
    if (!/^\w+$/.test(root.text)) return false;
    const d = scopes.lookup(root.text, root);
    if (!d) return false;
    if (d.type) return /^(?:RouterFunctions\.)?Builder$/.test(d.type.text) && fromSpring("RouterFunctions");
    if (d.init) return isBuilder(d.init, depth + 1);
    // the parameter of `.path("/a", b -> ..)` / `.nest(predicate, b -> ..)`
    let lambda = d.node;
    while (lambda && !isLambda(lambda)) lambda = lambda.parent ?? undefined;
    const call = lambda && calls.filter((c) => file.call(c)?.args.some((a) => inside(a, lambda!))).at(-1);
    return !!call && /^(?:path|nest)$/.test(stepsOf(file, call).steps.at(-1)?.name ?? "") && isBuilder(call.childForFieldName("object") ?? call.namedChild(0)?.namedChild(0), depth + 1);
  };

  /** Kotlin: is a call made on the implicit receiver of `router { }`, or in an extension function of the DSL? */
  const inDsl = (n: SyntaxNode): boolean => {
    for (let p = n.parent; p; p = p.parent) {
      if (p.type === "call_expression") {
        const callee = p.namedChild(0);
        if (callee?.type === "simple_identifier" && /^(?:coR|r)outer$/.test(callee.text) && fromSpring(callee.text) && !inside(callee, n)) return true;
      } else if (p.type === "function_declaration") {
        const kids = named(p);
        const receiver = kids.slice(0, Math.max(0, kids.findIndex((k) => k.type === "simple_identifier"))).find((k) => k.type === "user_type");
        return !!receiver && /^(?:Co)?RouterFunctionDsl$/.test(receiver.text);
      }
    }
    return false;
  };

  const idType = j.java ? "identifier" : "simple_identifier";
  /** Reads of a variable (assignment targets left out). */
  const usesOf = (d: Decl): SyntaxNode[] =>
    file.nodesOfType(idType).filter((x) => {
      if (x.text !== d.name || (d.node && inside(d.node, x) && !(d.init && inside(d.init, x)))) return false;
      let top = x;
      while (top.parent && /^(?:field_access|this_expression|navigation_expression|navigation_suffix|directly_assignable_expression)$/.test(top.parent.type) && /^(?:this\.)?\w+$/.test(top.parent.text)) top = top.parent;
      if (/^assignment(?:_expression)?$/.test(top.parent?.type ?? "") && (top.parent!.childForFieldName("left") ?? top.parent!.namedChild(0))!.id === top.id) return false;
      return scopes.lookup(/^this\./.test(top.text) ? top.text : d.name, x) === d;
    });
  /** Where a router assigned to a variable is used, with a note when the variable may hold another one there. */
  const readsOf = (d: Decl, value: SyntaxNode, from: SyntaxNode): { use: SyntaxNode; note?: string }[] =>
    usesOf(d).flatMap((use) => {
      if (inside(from, use)) return [];
      const values = d.values.length > 1 ? reachingValues(file, d, use) : undefined;
      if (values && !values.some((v) => v.id === value.id)) return [];
      const n = values?.length ?? d.values.filter((v) => !v.compound).length;
      return [{ use, ...(n > 1 ? { note: `one of ${n} routers ${d.name} may hold` } : {}) }];
    });

  /** Every chain of prefixes around a node: enclosing nests, then the uses of the variable / method it is in. */
  const contexts = (n: SyntaxNode, seen: ReadonlySet<number> = new Set()): Resolved[][] => {
    const prefix: Resolved[] = [];
    const via = (uses: { use: SyntaxNode; note?: string }[], id: number): Resolved[][] =>
      uses.flatMap(({ use, note }) => contexts(use, new Set([...seen, id])).map((c) => [...c, ...(note ? [{ ...emptyResolved(), notes: [note] }] : []), ...prefix]));
    let prev = n;
    for (let p = n.parent; p; prev = p, p = p.parent) {
      if (p.type === callType) {
        const last = stepsOf(file, p).steps.at(-1);
        const callee = j.java ? null : p.namedChild(0);
        const at = last ? last.args.findIndex((a) => inside(a, n)) : -1;
        if (last && at >= 1 && /^(?:nest|andNest)$/.test(last.name)) prefix.unshift(nestPath(last.args[0]));
        else if (last && at === 1 && last.name === "path") prefix.unshift(file.resolve(last.args[0]));
        else if (last?.name === "nest" && callee?.type === "navigation_expression" && !inside(callee, n)) prefix.unshift(nestPath(ownReceiver(callee.namedChild(0)!)));
      } else if ((p.type === "variable_declarator" || p.type === "property_declaration") && !seen.has(p.id)) {
        const name = p.childForFieldName("name")?.text ?? named(named(p).find((k) => k.type === "variable_declaration"))[0]?.text;
        const d: Decl | undefined = name ? scopes.declared(name, p) : undefined;
        if (!d?.init || !inside(d.init, n)) continue;
        const uses = readsOf(d, d.init, p);
        if (uses.length) return via(uses, p.id);
        if (d.kind === "field") return [[{ ...emptyResolved(), notes: [`router ${d.name} is not used in this file: prefix unknown`] }, ...prefix]];
      } else if (/^assignment(?:_expression)?$/.test(p.type) && !seen.has(p.id)) {
        const target = p.childForFieldName("left") ?? p.namedChild(0)!;
        const value = p.childForFieldName("right") ?? named(p).at(-1)!;
        const d = inside(value, n) ? scopes.lookup(target.text, target) : undefined;
        const uses = d ? readsOf(d, value, p) : [];
        if (uses.length) return via(uses, p.id);
        return [[{ ...emptyResolved(), notes: [`router ${target.text} is not used in this file: prefix unknown`] }, ...prefix]];
      } else if (/^(?:expression_statement|statements)$/.test(p.type) && prev.type === callType && !seen.has(prev.id)) {
        // `b.GET(..);` on a builder in a variable: the router is where `b.build()` goes
        const { root } = stepsOf(file, prev);
        const d = root && /^\w+$/.test(root.text) ? scopes.lookup(root.text, root) : undefined;
        if (!d?.init || d.kind !== "local" || !isBuilder(root)) continue;
        const builds = usesOf(d).filter((x) => {
          const call = x.parent?.type === callType ? x.parent : x.parent?.parent;
          let top = call;
          while (top?.parent && (top.parent.type === callType || top.parent.type === "navigation_expression") && stepsOf(file, top.parent).root?.id === x.id) top = top.parent;
          return !!top && stepsOf(file, top).steps.at(-1)?.name === "build";
        });
        if (builds.length) return via(builds.map((use) => ({ use })), prev.id);
      } else if (p.type === "method_declaration" || p.type === "function_declaration") {
        if (seen.has(p.id)) return [prefix];
        const name = methodName(file, p);
        const uses = calls.filter((c) => !inside(p, c) && (j.java ? /^(?:this)?$/.test(c.childForFieldName("object")?.text ?? "") && c.childForFieldName("name")?.text === name : c.namedChild(0)?.text.replace(/^this\./, "") === name));
        const bean = annotationsOf(file, p).some((a) => a.name === "Bean");
        const out = via(uses.map((use) => ({ use })), p.id);
        if (bean) out.push(prefix);
        return out.length ? out : [[{ ...emptyResolved(), notes: [`router of ${name}() is neither a @Bean nor used in this file: prefix unknown`] }, ...prefix]];
      }
    }
    return [prefix];
  };

  const app = springPrefix(j, importsAny(unit, /^org\.springframework\.web\.servlet\.function\b/) ? "servlet" : "reactive");
  const emit = (n: SyntaxNode, list: Predicate[] | undefined, expr: string) => {
    for (const p of list ?? [{}]) {
      for (const c of contexts(n)) {
        const parts = [...c, ...(p.path ? [p.path] : [])];
        if (!p.path && !c.some((r) => r.text)) reportGap(j, `router function without a path: ${expr.replace(/\s+/g, " ").slice(0, 80)}`, n, FW);
        else for (const m of p.methods ?? ANY_METHOD) pushRoute(j, m.method, withMethod(joinResolved([...app, ...parts]), m), expr, n, FW);
      }
    }
  };

  for (const n of calls) {
    const { root, steps } = stepsOf(file, n);
    const last = steps.at(-1);
    if (!last) continue;
    const receiver = j.java ? n.childForFieldName("object") : n.namedChild(0)?.type === "navigation_expression" ? n.namedChild(0)!.namedChild(0) : null;
    if ((last.name === "route" || last.name === "andRoute") && last.args.length === 2) {
      const chained = last.name === "andRoute" ? !!root || starts(root, steps[0].name) : steps.length === 1 && starts(root, "route");
      if (chained || isBuilder(receiver)) emit(n, predicates(last.args[0]), last.args[0].text);
    } else if (VERB.test(last.name)) {
      const dsl = !j.java && steps.length === 1 && !root && inDsl(n);
      if (!dsl && !(receiver && isBuilder(receiver))) continue;
      const first = last.args[0];
      // a pattern comes first; `GET(handler)` and `GET(predicate, handler)` have none
      const pattern = first && !isHandler(first) && !(!dsl && last.args.length === 1);
      const pred = pattern && file.isCall(file.unwrap(first)) ? predicates(first) : pattern ? [{ path: file.resolve(first) }] : [{}];
      emit(n, pred?.map((p) => ({ methods: [{ method: last.name }], path: p.path })), n.text);
    }
  }
}
