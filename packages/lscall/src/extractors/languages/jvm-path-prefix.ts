import type { ExtractContext } from "../types.js";
import type { Resolved } from "../ts-shared.js";
import { annotatedFields, classLiteral, findClass, importsAny, isLambda, lastSeg, openUnit, stepsOf, type ClassInfo, type Jvm, type JvmUnit } from "./jvm-ast.js";
import { resolveAll } from "./jvm-branches.js";
import { injectValue } from "./jvm-config.js";
import { jvmIndex } from "./jvm-index.js";
import { scopesOf, valueOf } from "./jvm-scope.js";
import { named, type SyntaxNode } from "./sitter.js";

/**
 * `PathMatchConfigurer.addPathPrefix(prefix, predicate)` of Spring MVC / WebFlux: a prefix in front of the mappings of
 * every controller the predicate accepts; the first predicate that matches decides
 * (https://docs.spring.io/spring-framework/docs/current/javadoc-api/org/springframework/web/servlet/config/annotation/PathMatchConfigurer.html).
 *
 * Predicates that are evaluated: `HandlerTypePredicate` (its selectors are alternatives), `and` / `or` / `negate`, and
 * lambdas over isAnnotationPresent, hasAnnotation and the package or class name. When another one, or a call inside a
 * branch, comes first, whether the prefix applies is unknown: the caller reports the routes without it, inferred.
 */

const CONFIG = /^org\.springframework\.web\.(?:servlet\.config\.annotation|reactive\.config)$/;

export interface Handler {
  unit: JvmUnit;
  cls: ClassInfo;
  /** Annotations of the class, with those they carry themselves and those of its supertypes. */
  annotations: ReadonlySet<string>;
}
interface Rule {
  unit: JvmUnit;
  prefix: Resolved[];
  predicate?: SyntaxNode;
  conditional: boolean;
  text: string;
}
type Verdict = boolean | undefined;

const cache = new WeakMap<ExtractContext, Map<string, Rule[]>>();

/** Make `@Value` fields and constructor parameters of a file opened on demand resolvable. */
function injectFields(unit: JvmUnit): void {
  const scopes = scopesOf(unit.file);
  for (const f of annotatedFields(unit.file)) {
    const a = f.anns.find((x) => x.name === "Value");
    const node = a && (a.positional[0] ?? a.named.get("value"));
    if (!node) continue;
    for (const at of [f.node, ...f.node.childrenForFieldName("declarator")]) {
      const d = at && scopes.declared(f.name, at);
      if (d) injectValue(d, { node });
    }
  }
}

function rulesOf(j: Jvm): Rule[] {
  let byService = cache.get(j.ctx);
  if (!byService) cache.set(j.ctx, (byService = new Map()));
  const known = byService.get(j.service);
  if (known) return known;
  const out: Rule[] = [];
  byService.set(j.service, out);
  for (const abs of jvmIndex(j.ctx).files.pathPrefix.get(j.service) ?? []) {
    const unit = openUnit(j.ctx, abs);
    if (!unit || !importsAny(unit, CONFIG)) continue;
    injectFields(unit);
    const { file } = unit;
    const java = file.language === "java";
    const found: { rule: Rule; end: number }[] = [];
    for (const n of file.nodesOfType(java ? "method_invocation" : "call_expression")) {
      const last = stepsOf(file, n).steps.at(-1);
      if (last?.name !== "addPathPrefix" || !last.args[0]) continue;
      // Kotlin `addPathPrefix("/x") { .. }`: the lambda belongs to a call around this one
      const outer = !java && n.parent?.type === "call_expression" && n.parent.namedChild(0)?.id === n.id ? n.parent : undefined;
      const predicate = last.args[1] ?? (outer && file.nodesOfType("lambda_literal", outer).find((l) => l.startIndex >= n.endIndex));
      let conditional = false;
      for (let p = n.parent; p && !/^(?:method|function)_declaration$/.test(p.type); p = p.parent) conditional ||= /^(?:if_|switch_|when_|for_|while_|enhanced_for_|ternary_|catch_)/.test(p.type);
      found.push({ rule: { unit, prefix: resolveAll(file, last.args[0]), ...(predicate ? { predicate } : {}), conditional, text: `addPathPrefix(${last.args[0].text}, ..) in ${file.rel}` }, end: n.endIndex });
    }
    // chained calls run left to right
    out.push(...found.sort((a, b) => a.end - b.end).map((f) => f.rule));
  }
  return out;
}

/** The prefix of a controller class, or a note when it cannot be told whether one applies. */
export function pathPrefix(j: Jvm, h: Handler): { prefix?: Resolved; note?: string } {
  for (const r of rulesOf(j)) {
    const v = r.predicate ? accepts(r.unit, r.predicate, h) : undefined;
    if (v === false) continue;
    if (v === undefined || r.conditional || r.prefix.length !== 1) return { note: `${r.text} may put a prefix in front: ${v === undefined ? "its predicate is not evaluated" : "it depends on a branch"}` };
    return { prefix: r.prefix[0] };
  }
  return {};
}

const and = (a: Verdict, b: Verdict): Verdict => (a === false || b === false ? false : a && b ? true : undefined);
const or = (a: Verdict, b: Verdict): Verdict => (a || b ? true : a === false && b === false ? false : undefined);
const not = (a: Verdict): Verdict => (a === undefined ? undefined : !a);

/** Is the handler of this type? Unknown when a supertype outside the scan could be. */
function assignable(h: { unit: JvmUnit; cls: ClassInfo }, type: string, depth = 0): Verdict {
  if (h.cls.name === type) return true;
  let v: Verdict = false;
  for (const s of depth > 5 ? [] : h.cls.supers) {
    const simple = lastSeg(s.replace(/[<(][\s\S]*$/, "").trim());
    const up = findClass(h.unit, s);
    v = or(v, simple === type ? true : up && up.cls !== h.cls ? assignable(up, type, depth + 1) : undefined);
  }
  return v;
}

function accepts(unit: JvmUnit, expr: SyntaxNode, h: Handler, depth = 0): Verdict {
  const { file } = unit;
  const u = file.unwrap(expr);
  if (depth > 6) return undefined;
  const qualified = [h.unit.pkg, h.cls.name].filter(Boolean).join(".");
  const inPackage = (pkg: string | undefined): Verdict => (pkg === undefined ? undefined : qualified.startsWith(pkg.endsWith(".") ? pkg : `${pkg}.`));
  const text = (n: SyntaxNode | undefined): string | undefined => {
    const r = n && file.resolve(n);
    return r && !r.problems.length ? r.text : undefined;
  };
  const type = (n: SyntaxNode): string | undefined => {
    const t = classLiteral(n);
    return t && lastSeg(unit.imports.get(t)?.name ?? t);
  };
  const some = (args: SyntaxNode[], f: (a: SyntaxNode) => Verdict): Verdict => args.reduce<Verdict>((v, a) => or(v, f(a)), false);

  /** The selectors of HandlerTypePredicate and of its builder. */
  const selector = (name: string, args: SyntaxNode[]): Verdict => {
    if (/^(?:forAnnotation|annotation)$/.test(name)) return some(args, (a) => { const t = type(a); return t === undefined ? undefined : h.annotations.has(t); });
    if (/^(?:forBasePackage|basePackage)$/.test(name)) return some(args, (a) => inPackage(text(a)));
    if (/^(?:forBasePackageClass|basePackageClass)$/.test(name))
      return some(args, (a) => {
        const t = classLiteral(a);
        const found = t ? findClass(unit, t) : undefined;
        return inPackage(found?.unit.pkg ?? (t ? unit.typeInfo(t)?.module : undefined));
      });
    if (/^(?:forAssignableType|assignableType)$/.test(name)) return some(args, (a) => { const t = type(a); return t === undefined ? undefined : assignable(h, t); });
    return undefined;
  };

  /** A boolean expression over the lambda parameter `p`. */
  const holds = (e: SyntaxNode | null | undefined, p: string): Verdict => {
    if (!e) return undefined;
    const x = file.unwrap(e);
    if (x.text === "true" || x.text === "false") return x.text === "true";
    const kids = named(x);
    if (x.type === "conjunction_expression" || (x.type === "binary_expression" && x.children.some((c) => c?.type === "&&"))) return and(holds(kids[0], p), holds(kids.at(-1), p));
    if (x.type === "disjunction_expression" || (x.type === "binary_expression" && x.children.some((c) => c?.type === "||"))) return or(holds(kids[0], p), holds(kids.at(-1), p));
    // the Kotlin grammar reads `!a && b` as `!(a && b)`
    if (/^(?:unary|prefix)_expression$/.test(x.type) && x.text.startsWith("!")) return /^(?:con|dis)junction_expression$/.test(kids.at(-1)?.type ?? "") ? undefined : not(holds(kids.at(-1), p));
    if (!file.isCall(x)) return undefined;
    const { root, steps } = stepsOf(file, x);
    const last = steps.at(-1);
    const arg = last?.args[0];
    if (!last || !arg) return undefined;
    if (last.name === "isAnnotationPresent" && root?.text === p) {
      const t = type(arg);
      return t === undefined ? undefined : h.cls.anns.some((a) => a.name === t);
    }
    if (last.name === "hasAnnotation" && root?.text === "AnnotatedElementUtils" && arg.text === p && last.args[1]) return selector("annotation", last.args.slice(1));
    if (last.name === "startsWith") {
      const on = (x.childForFieldName("object") ?? x.namedChild(0)?.namedChild(0))?.text.replace(/[\s`]/g, "") ?? "";
      const start = text(arg);
      const member = on.startsWith(`${p}.`) ? on.slice(p.length + 1) : "";
      if (start === undefined) return undefined;
      if (/^(?:getPackageName\(\)|packageName|getPackage\(\)\.getName\(\)|package\.name)$/.test(member)) return h.unit.pkg.startsWith(start);
      if (/^(?:getName\(\)|name)$/.test(member)) return qualified.startsWith(start);
    }
    return undefined;
  };

  if (isLambda(u)) {
    if (file.language === "java") {
      const p = u.childForFieldName("parameters");
      const name = p?.type === "identifier" ? p.text : (named(p)[0]?.childForFieldName("name") ?? named(p)[0])?.text;
      let body = u.childForFieldName("body");
      if (body?.type === "block") body = named(body).length === 1 && named(body)[0].type === "return_statement" ? named(named(body)[0])[0] : null;
      return name ? holds(body, name) : undefined;
    }
    const lit = u.type === "lambda_literal" ? u : file.nodesOfType("lambda_literal", u)[0];
    const param = named(named(lit).find((k) => k.type === "lambda_parameters"))[0]?.text ?? "it";
    const statements = named(named(lit).find((k) => k.type === "statements"));
    return statements.length === 1 ? holds(statements[0], param.split(":")[0].trim()) : undefined;
  }
  if (file.isCall(u)) {
    const { root, steps } = stepsOf(file, u);
    const last = steps.at(-1);
    if (!last) return undefined;
    if (root?.text === "HandlerTypePredicate" || (!root && importsAny(unit, /^org\.springframework\.web\.method\.HandlerTypePredicate$/))) {
      let v: Verdict = false;
      let selectors = 0;
      for (const s of steps) {
        if (s.name === "and" && s.args[0]) v = and(v, accepts(unit, s.args[0], h, depth + 1));
        else if (s.name === "or" && s.args[0]) v = or(v, accepts(unit, s.args[0], h, depth + 1));
        else if (s.name === "negate") v = not(v);
        else if (s.name === "forAnyHandlerType") v = true;
        else if (s.name === "build") v = selectors ? v : true;
        else if (s.name !== "builder") {
          v = or(v, selector(s.name, s.args));
          selectors++;
        }
      }
      return v;
    }
    return undefined;
  }
  const value = /^(?:this\.)?\w+$/.test(u.text) ? valueOf(file, u.text, u) : undefined;
  return value && accepts(unit, value, h, depth + 1);
}
