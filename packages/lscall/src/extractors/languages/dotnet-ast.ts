import type { ArgView } from "./index.js";
import { named, type CallInfo, type SitterFile, type SyntaxNode } from "./sitter.js";

/** Syntax helpers shared by the C# extractor files (dotnet*.ts). */

export type Resolved = ReturnType<ArgView["resolveString"]>;

export const CLASS_TYPES = new Set(["class_declaration", "record_declaration", "struct_declaration", "interface_declaration"]);
export const SCOPE_TYPES = new Set(["block", "method_declaration", "constructor_declaration", "lambda_expression", "local_function_statement", "accessor_declaration", "anonymous_method_expression"]);

export const emptyRes = (text = ""): Resolved => ({ text, notes: [], problems: [], evidence: [] });
export const lastSeg = (s: string) => s.slice(s.lastIndexOf(".") + 1);
export const stripAttr = (s: string) => lastSeg(s).replace(/Attribute$/, "");

export interface TypeRef {
  name: string;
  qualifier?: string;
  typeArgs: SyntaxNode[];
}

/** Simple name / qualifier / type args of a type node (identifier, generic_name, qualified_name, nullable_type...). */
export function typeRef(t: SyntaxNode | null | undefined): TypeRef | undefined {
  if (!t) return undefined;
  if (t.type === "nullable_type") return typeRef(t.namedChild(0));
  if (t.type === "identifier") return { name: t.text, typeArgs: [] };
  if (t.type === "generic_name") {
    const id = named(t).find((c) => c.type === "identifier");
    const tal = named(t).find((c) => c.type === "type_argument_list");
    return id ? { name: id.text, typeArgs: named(tal) } : undefined;
  }
  if (t.type === "qualified_name" || t.type === "alias_qualified_name") {
    const kids = named(t);
    const right = typeRef(kids[kids.length - 1]);
    if (!right) return undefined;
    const q = t.text.slice(0, t.text.length - kids[kids.length - 1].text.length).replace(/\.\s*$/, "").replace(/^global::/, "");
    return { ...right, qualifier: q || undefined };
  }
  return undefined;
}

export function enclosing(n: SyntaxNode, types: Set<string>): SyntaxNode | undefined {
  for (let p = n.parent; p; p = p.parent) if (types.has(p.type)) return p;
  return undefined;
}

export function attributes(decl: SyntaxNode): { name: string; args: SyntaxNode[]; namedArgs: Map<string, SyntaxNode>; node: SyntaxNode }[] {
  const out: { name: string; args: SyntaxNode[]; namedArgs: Map<string, SyntaxNode>; node: SyntaxNode }[] = [];
  for (const al of named(decl)) {
    if (al.type !== "attribute_list") continue;
    for (const a of named(al)) {
      if (a.type !== "attribute") continue;
      const nm = a.childForFieldName("name");
      const args: SyntaxNode[] = [];
      const namedArgs = new Map<string, SyntaxNode>();
      for (const aa of named(named(a).find((c) => c.type === "attribute_argument_list"))) {
        if (aa.type !== "attribute_argument") continue;
        const kids = named(aa);
        const key = kids.find((k) => k.type === "name_equals" || k.type === "name_colon");
        const val = kids.filter((k) => k !== key).pop();
        if (!val) continue;
        if (key) namedArgs.set((named(key)[0] ?? key).text.replace(/[:=]\s*$/, ""), val);
        else args.push(val);
      }
      if (nm) out.push({ name: stripAttr(nm.text.replace(/<[\s\S]*$/, "")), args, namedArgs, node: a });
    }
  }
  return out;
}

export function baseTypes(cls: SyntaxNode): TypeRef[] {
  const bl = cls.childForFieldName("bases") ?? named(cls).find((c) => c.type === "base_list");
  const out: TypeRef[] = [];
  for (const b of named(bl)) {
    const t = typeRef(b.type === "primary_constructor_base_type" ? b.namedChild(0) : b);
    if (t) out.push(t);
  }
  return out;
}

export function joinPath(a: string, b: string): string {
  if (!a) return b;
  if (!b) return a;
  return a.replace(/\/+$/, "") + "/" + b.replace(/^\/+/, "");
}

export function mergeRes(parts: Resolved[], join: (a: string, b: string) => string = joinPath): Resolved {
  const out = emptyRes();
  for (const p of parts) {
    out.text = join(out.text, p.text);
    out.notes.push(...p.notes);
    out.problems.push(...p.problems);
    out.evidence!.push(...(p.evidence ?? []));
  }
  return out;
}

/** A synthetic string ArgView (EF Core table names). */
export class TextView implements ArgView {
  constructor(
    readonly text: string,
    private readonly notes: string[],
  ) {}
  get bareText(): string {
    return this.text;
  }
  isStringLike(): boolean {
    return true;
  }
  resolveString(): Resolved {
    return { text: this.text, notes: [...this.notes], problems: [], evidence: [] };
  }
  envName(): undefined {
    return undefined;
  }
  prop(): "opaque" {
    return "opaque";
  }
  asNew(): undefined {
    return undefined;
  }
  keyword(): undefined {
    return undefined;
  }
}

/** Member chain with C# extras: `?.` conditional access and inline `new T(...)` roots. */
export interface CsChain {
  root: string;
  path: string[];
  /** Inline `new T(...)` root. */
  creation?: SyntaxNode;
}

export function csChain(file: SitterFile, expr: SyntaxNode): CsChain | undefined {
  const path: string[] = [];
  let cur = file.unwrap(expr);
  for (let i = 0; i < 100; i++) {
    const t = cur.type;
    if (t === "member_access_expression") {
      const nm = cur.childForFieldName("name");
      path.unshift(nm ? (nm.type === "generic_name" ? (named(nm)[0]?.text ?? nm.text) : nm.text) : "");
      cur = file.unwrap(cur.childForFieldName("expression")!);
    } else if (t === "conditional_access_expression") {
      const mb = named(cur).find((c) => c.type === "member_binding_expression");
      const nm = mb?.childForFieldName("name");
      if (nm) path.unshift(nm.type === "generic_name" ? (named(nm)[0]?.text ?? nm.text) : nm.text);
      const cond = cur.childForFieldName("condition");
      if (!cond) return undefined;
      cur = file.unwrap(cond);
    } else if (t === "invocation_expression") {
      const fn = cur.childForFieldName("function");
      if (!fn) return undefined;
      cur = file.unwrap(fn);
    } else if (t === "identifier") {
      return { root: cur.text, path };
    } else if (t === "generic_name") {
      return { root: named(cur)[0]?.text ?? cur.text, path };
    } else if (t === "this_expression") {
      if (!path.length) return undefined;
      return { root: `this.${path[0]}`, path: path.slice(1) };
    } else if (t === "object_creation_expression") {
      const ty = cur.childForFieldName("type");
      if (!ty) return undefined;
      return { root: ty.text.replace(/<[\s\S]*$/, "").split(".")[0], path, creation: cur };
    } else if (t === "qualified_name") {
      const segs = cur.text.split(".");
      return { root: segs[0], path: [...segs.slice(1), ...path] };
    } else return undefined;
  }
  return undefined;
}

export function methodName(fn: SyntaxNode | null): { name: string; typeArg?: SyntaxNode; recv?: SyntaxNode } | undefined {
  if (!fn) return undefined;
  let nm: SyntaxNode | null = null;
  let recv: SyntaxNode | undefined;
  if (fn.type === "member_access_expression") {
    nm = fn.childForFieldName("name");
    recv = fn.childForFieldName("expression") ?? undefined;
  } else if (fn.type === "conditional_access_expression") {
    nm = named(fn).find((c) => c.type === "member_binding_expression")?.childForFieldName("name") ?? null;
    recv = fn.childForFieldName("condition") ?? undefined;
  } else if (fn.type === "identifier" || fn.type === "generic_name") nm = fn;
  if (!nm) return undefined;
  if (nm.type === "generic_name") {
    const id = named(nm)[0];
    const ta = named(named(nm).find((x) => x.type === "type_argument_list"))[0];
    return { name: id?.text ?? "", typeArg: ta, recv };
  }
  return { name: nm.text, recv };
}

/** Arguments and constructed type of `new T(..)`, or of `T x = new(..)` with the declared type. */
export function creationOf(f: SitterFile, n: SyntaxNode): { c: CallInfo; type: SyntaxNode } | undefined {
  if (n.type === "object_creation_expression") {
    const c = f.call(n);
    const type = n.childForFieldName("type");
    return c && type ? { c, type } : undefined;
  }
  if (n.type !== "implicit_object_creation_expression") return undefined;
  const declaration = n.parent?.type === "equals_value_clause" ? n.parent.parent?.parent : undefined;
  const type = declaration?.type === "variable_declaration" ? declaration.childForFieldName("type") : undefined;
  if (!type || type.type === "implicit_type") return undefined;
  const c: CallInfo = { node: n, args: [], kwargs: [], hasKwSplat: false, isNew: true, typeName: typeRef(type)?.name };
  for (const k of named(n)) {
    if (k.type === "initializer_expression") c.initializer = k;
    if (k.type !== "argument_list") continue;
    for (const a of named(k)) {
      const parts = named(a);
      const value = parts[parts.length - 1];
      const label = parts.find((x) => x.type === "name_colon");
      if (a.type !== "argument" || !value) continue;
      if (label) c.kwargs.push([label.text.replace(/\s*:\s*$/, ""), value]);
      else c.args.push(value);
    }
  }
  return { c, type };
}

/** An HTTP method named in the source; `notes` say why it is not certain. */
export interface Verb {
  method: string;
  notes: string[];
}

export const UNKNOWN_VERB: Verb = { method: "ANY", notes: ["HTTP method not statically resolvable"] };
const HTTP_VERB = /^(?:GET|HEAD|POST|PUT|DELETE|CONNECT|OPTIONS|TRACE|PATCH|QUERY)$/;

/** `"GET"`, a constant, `HttpMethods.Get`, `HttpMethod.Get[.Method]`, `new HttpMethod("GET")`; anything else is an unknown method. */
export function verbOf(f: SitterFile, node: SyntaxNode): Verb {
  const u = f.unwrap(node);
  const known = /^(?:[\w.]+\.)?HttpMethods?\.(\w+)(?:\.Method|\.ToString\(\))?$/.exec(u.text.replace(/\s+/g, ""))?.[1].toUpperCase();
  if (known && HTTP_VERB.test(known)) return { method: known, notes: [] };
  const call = u.type === "object_creation_expression" || u.type === "invocation_expression" ? f.call(u) : undefined;
  const parsed = call?.isNew ? call.typeName === "HttpMethod" : /(?:^|\.)HttpMethod\s*\.\s*Parse$/.test(u.childForFieldName("function")?.text ?? "");
  const r = f.resolve(call && parsed && call.args[0] ? call.args[0] : u);
  return r.problems.length || !/^[A-Za-z]+$/.test(r.text) ? UNKNOWN_VERB : { method: r.text.toUpperCase(), notes: r.notes };
}

/** One entry per method; the more certain one wins. */
export function distinctVerbs(verbs: Verb[]): Verb[] {
  const out = new Map<string, Verb>();
  for (const v of verbs) if (!out.has(v.method) || v.notes.length < out.get(v.method)!.notes.length) out.set(v.method, v);
  return [...out.values()];
}
