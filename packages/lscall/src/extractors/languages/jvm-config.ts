import { getConfig } from "../../resolvers/config.js";
import { applyConfigHit, type Resolved } from "../ts-shared.js";
import { emptyResolved, foreignConst, mergeResolved, unitOf } from "./jvm-ast.js";
import { scopesOf, type Decl } from "./jvm-scope.js";
import type { SitterFile, SitterHooks, SyntaxNode } from "./sitter.js";

/**
 * Configuration values in JVM sources: `${key[:default]}` placeholders (string literals, annotation values),
 * `@Value` / `@ConfigProperty` fields and `ConfigProvider.getConfig().getValue("key", ..)`.
 *
 * A key resolves through the application configuration of the file's module (src/resolvers/properties.ts), then
 * its env spelling (`billing.url` -> BILLING_URL) through ctx.config, then the placeholder's default. Nested
 * placeholders are expanded recursively; a cycle counts as unresolved. Every hit carries a note (=> inferred).
 */

/** Injected configuration of a field / parameter: the annotation's expression, or a key with a default. */
export type InjectedValue = { node: SyntaxNode } | { key: SyntaxNode | string; dflt?: SyntaxNode };

const injectedDecls = new WeakMap<Decl, InjectedValue>();

export function injectValue(decl: Decl, v: InjectedValue): void {
  if (!injectedDecls.has(decl)) injectedDecls.set(decl, v);
}

/** Injected configuration behind a declaration, also through `this.topic = topic` in the constructor. */
function injectionOf(file: SitterFile, d: Decl | undefined): InjectedValue | undefined {
  for (let i = 0; d && i < 4; i++) {
    const v = injectedDecls.get(d);
    if (v) return v;
    const from = scopesOf(file).constantOf(d);
    const u = from && file.unwrap(from);
    if (!u || (u.type !== "identifier" && u.type !== "simple_identifier")) return undefined;
    d = scopesOf(file).lookup(u.text, u);
  }
  return undefined;
}

/** Value of a configuration key, or undefined when neither the module's configuration nor the env has it. */
export function configValue(file: SitterFile, key: string, active: ReadonlySet<string> = new Set()): Resolved | undefined {
  const cfg = getConfig(file.ctx);
  const p = active.has(key) ? undefined : cfg.property?.(key, file.abs);
  const kind = /^(?:quarkus|mp|smallrye)\.|\/mp-rest\//.test(key) || p?.file.endsWith("microprofile-config.properties") ? "config" : "spring";
  if (p) {
    const inner = expandPlaceholders(file, p.value, new Set([...active, key]));
    return { text: inner.text, notes: [`${kind} property ${key} from ${p.file}`, ...inner.notes], problems: inner.problems, evidence: [`${p.file}:${p.line}`, ...(inner.evidence ?? [])] };
  }
  const envName = key.replace(/[^A-Za-z0-9]/g, "_").toUpperCase();
  const out = emptyResolved();
  if (!/^[A-Z_]/.test(envName) || !applyConfigHit(file.ctx, out, envName, file.abs, (f) => `env ${envName} from ${f}`)) return undefined;
  if (!out.notes.length) out.notes.push(`${kind} property ${key} via ${envName}`);
  return out;
}

/** Property keys visible from a file, sorted. */
export const configKeys = (file: SitterFile): string[] => getConfig(file.ctx).propertyKeys?.(file.abs) ?? [];

/** Substitute `${key[:default]}` placeholders in a literal. */
export function expandPlaceholders(file: SitterFile, text: string, active: ReadonlySet<string> = new Set()): Resolved {
  const out = emptyResolved();
  let last = 0;
  for (let i = text.indexOf("${"); i >= 0; i = text.indexOf("${", last)) {
    let depth = 0;
    let end = i + 1;
    for (; end < text.length; end++) {
      if (text[end] === "{") depth++;
      else if (text[end] === "}" && --depth === 0) break;
    }
    if (end >= text.length) break;
    out.text += text.slice(last, i);
    last = end + 1;
    const inner = text.slice(i + 2, end);
    const colon = inner.indexOf(":");
    const key = (colon < 0 ? inner : inner.slice(0, colon)).trim();
    const dflt = colon < 0 ? undefined : inner.slice(colon + 1);
    const v = configValue(file, key, active);
    if (v) mergeResolved(out, v);
    else if (dflt !== undefined) {
      mergeResolved(out, expandPlaceholders(file, dflt, active));
      out.notes.push("fallback default used");
    } else {
      out.text += "${" + key + "}";
      out.problems.push(active.has(key) ? `cyclic Spring property: ${key}` : `unresolved Spring property: ${key}`);
    }
  }
  out.text += text.slice(last);
  return out;
}

function injected(file: SitterFile, name: string, v: InjectedValue, depth: number): Resolved {
  let r: Resolved;
  if ("node" in v) r = file.resolve(v.node, depth + 1);
  else {
    const key = typeof v.key === "string" ? v.key : file.resolve(v.key, depth + 1).text;
    const hit = configValue(file, key);
    if (hit) r = hit;
    else if (v.dflt) {
      r = file.resolve(v.dflt, depth + 1);
      r.notes.push("fallback default used");
    } else r = { ...emptyResolved("${" + name + "}"), problems: [`unresolved config property: ${key}`] };
  }
  r.notes.unshift(`${"node" in v ? "@Value" : "@ConfigProperty"} ${name}`);
  return r;
}

export const jvmHooks: SitterHooks = {
  resolve(file, node, depth) {
    const u = file.unwrap(node);
    if (u.type === "string_literal" || u.type === "text_block") {
      const lit = file.stringLiteral(u);
      return lit !== undefined && lit.includes("${") ? expandPlaceholders(file, lit) : undefined;
    }
    if (file.isCall(u)) {
      const c = file.call(u);
      // Kotlin / Java text helpers keep the text: `"""select ..""".trimIndent()`
      const receiver = u.type === "call_expression" ? u.namedChild(0)?.namedChild(0) : u.childForFieldName("object");
      const helper = /\.(trimIndent|trimMargin|trim|strip|stripIndent|intern)\(\)$/.exec(u.text);
      if (helper && receiver && !c?.args.length) {
        const r = file.resolve(receiver, depth + 1);
        return { ...r, text: helper[1] === "trimMargin" ? r.text.replace(/^[ \t]*\|/gm, "").trim() : r.text.trim() };
      }
      if (c?.chain?.root !== "ConfigProvider" || !/^getConfig\.(?:getValue|getOptionalValue)$/.test(c.chain.path.join(".")) || !c.args[0]) return undefined;
      const key = file.resolve(c.args[0], depth + 1).text;
      return configValue(file, key) ?? { ...emptyResolved("${param}"), problems: [`unresolved config property: ${key}`] };
    }
    let holder: string | undefined;
    let name: string | undefined;
    let self = false;
    if (u.type === "identifier" || u.type === "simple_identifier" || u.type === "interpolated_identifier") name = u.text;
    else if (u.type === "field_access" || u.type === "navigation_expression") {
      const ch = file.chain(u);
      if (ch?.root.startsWith("this.") && !ch.path.length) {
        name = ch.root.slice(5);
        self = true;
      }
      else if (ch && ch.path.length && /^[A-Z]/.test(ch.path.length > 1 ? ch.path[ch.path.length - 2] : ch.root)) {
        holder = [ch.root, ...ch.path.slice(0, -1)].join(".").replace(/\.Companion$/, "");
        name = ch.path[ch.path.length - 1];
      }
    }
    if (name === undefined) return undefined;
    const scopes = scopesOf(file);
    const decl = holder === undefined ? scopes.lookup(self ? `this.${name}` : name, u) : undefined;
    const v = injectionOf(file, decl);
    if (v && !("node" in v && v.node.id === u.id)) return injected(file, name, v, depth);
    if (depth > 5) return undefined;
    const generic = file.constNode(name); // the file's only initializer of that name
    if (decl) {
      const own = scopes.constantOf(decl);
      if (own && own.id !== u.id && (!generic || !decl.values.some((x) => x.value.text === generic.text))) {
        const r = file.resolve(own, depth + 1);
        return { ...r, notes: [`const ${name}`, ...r.notes] };
      }
      // shadowed: the initializer belongs to another declaration of the name
      if (generic && !decl.values.length) return { ...emptyResolved("${" + name + "}"), problems: [`identifier ${name} is not a resolvable const`] };
      return undefined;
    }
    // a constant of this file wins (generic resolution); else look in the class that declares it
    if (generic) return undefined;
    const r = foreignConst(unitOf(file), holder, name);
    if (r) r.notes.unshift(`const ${u.text.slice(0, 60)}`);
    return r;
  },
};
