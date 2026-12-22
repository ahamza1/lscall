import { normalizeMethod } from "../../core/canonical.js";
import type { Resolved } from "../ts-shared.js";
import { elements, findClass, lastSeg, type JvmUnit } from "./jvm-ast.js";
import { possibleValues } from "./jvm-branches.js";
import { scopesOf, valueOf } from "./jvm-scope.js";
import type { SyntaxNode } from "./sitter.js";

/**
 * HTTP methods named in the source: enum constants (`RequestMethod.GET`, `HttpMethod.Get`, a static import), strings,
 * `HttpMethod.valueOf("GET")`, and constants holding one, in this file or in another scanned class (=> inferred).
 * A method that is written but not known is `ANY` with a note, so its fact is inferred; so is one that has no id of its
 * own (`PROPFIND`). Leaving the method out is the caller's case: an exact `ANY`, or the default of the client.
 */
export interface HttpMethodValue {
  method: string;
  note?: string;
}

const ENUM = /(?:^|\.)(?:HttpMethod|RequestMethod)$/;

export const ANY_METHOD: HttpMethodValue[] = [{ method: "ANY" }];

const known = (name: string, note?: string): HttpMethodValue => {
  const upper = name.toUpperCase();
  const method = normalizeMethod(upper);
  return method === "ANY" && upper !== "ANY" ? { method, note: `HTTP method ${name} has no id of its own` } : { method, ...(note ? { note } : {}) };
};

/** The methods an expression names; several for an array or when a branch decides. */
export function httpMethods(unit: JvmUnit, expr: SyntaxNode): HttpMethodValue[] {
  const out: HttpMethodValue[] = [];
  for (const e of elements(unit.file, expr)) {
    for (const v of possibleValues(unit.file, e)) {
      const m = one(unit, v.node, 0) ?? { method: "ANY", note: `HTTP method not statically resolvable: ${v.node.text.replace(/\s+/g, " ").slice(0, 60)}` };
      const value = v.note ? { method: m.method, note: [v.note, m.note].filter(Boolean).join("; ") } : m;
      if (!out.some((x) => x.method === value.method)) out.push(value);
    }
  }
  return out;
}

function one(unit: JvmUnit, expr: SyntaxNode, depth: number): HttpMethodValue | undefined {
  const { file } = unit;
  const u = file.unwrap(expr);
  if (depth > 5) return undefined;
  if (file.isCall(u)) {
    const c = file.call(u);
    const fn = c?.chain ? [c.chain.root, ...c.chain.path].join(".") : (c?.typeName ?? "");
    // `HttpMethod.valueOf("GET")`, Ktor `HttpMethod.parse("GET")` / `HttpMethod("GET")`
    if (c?.args[0] && ENUM.test(fn.replace(/\.(?:valueOf|parse|resolve)$/, ""))) return one(unit, c.args[0], depth + 1);
    const receiver = u.childForFieldName("object") ?? u.namedChild(0)?.namedChild(0);
    return receiver && /\.(?:name|asString|toString)\(\)$/.test(u.text) ? one(unit, receiver, depth + 1) : undefined;
  }
  const text = u.text.replace(/\s+/g, "");
  if (/^[\w.]+$/.test(text) && !/^\d/.test(text)) {
    const name = lastSeg(text);
    const holder = text.slice(0, Math.max(0, text.length - name.length - 1)).replace(/^this$/, "");
    const alias = unit.imports.get(holder)?.name;
    if (holder && ENUM.test(alias ?? holder)) return known(name);
    if (holder && !text.startsWith("this.")) {
      if (/^(?:name|value)$/.test(name)) return one(unit, u.namedChild(0)!, depth + 1); // Kotlin `HttpMethod.GET.name`
      const init = constantOf(unit, holder, name);
      return init && noted(one(init.unit, init.node, depth + 1), text);
    }
    const decl = scopesOf(file).lookup(text, u);
    if (decl) {
      const init = scopesOf(file).constantOf(decl) ?? (decl.values.length ? valueOf(file, text, u) : undefined);
      if (init) return noted(one(unit, init, depth + 1), name);
    } else {
      const imp = unit.imports.get(name);
      if (imp ? ENUM.test(imp.module) : [...unit.staticWildcards, ...unit.wildcards].some((w) => ENUM.test(w))) return known(imp?.name ?? name);
      const init = imp && constantOf(unit, imp.module, imp.name);
      if (init) return noted(one(init.unit, init.node, depth + 1), name);
    }
  }
  const r = file.resolve(u);
  return !r.problems.length && /^[A-Za-z]+$/.test(r.text) ? known(r.text, r.notes.join("; ") || undefined) : undefined;
}

const noted = (m: HttpMethodValue | undefined, name: string): HttpMethodValue | undefined => m && { method: m.method, note: m.note ?? `const ${name}` };

/** Initializer of a constant of a scanned class. */
function constantOf(unit: JvmUnit, holder: string, name: string): { unit: JvmUnit; node: SyntaxNode } | undefined {
  const found = findClass(unit, holder.replace(/\.Companion$/, ""));
  const node = found?.unit.file.constNode(name);
  const { startIndex, endIndex } = found?.cls.node ?? { startIndex: 0, endIndex: 0 };
  return node && node.startIndex >= startIndex && node.endIndex <= endIndex ? { unit: found!.unit, node } : undefined;
}

/** A path or URL together with the reason why its method is a guess. */
export const withMethod = (r: Resolved, m: HttpMethodValue): Resolved => (m.note ? { ...r, notes: [...r.notes, m.note] } : r);
