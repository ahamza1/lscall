import { named, type SitterFile, type SyntaxNode } from "./sitter.js";

/**
 * Lexical scopes of a Java / Kotlin file: which declaration a name refers to at a position, and what it holds.
 *
 * Every field, parameter, local, resource, loop / catch variable and lambda parameter (Kotlin's implicit `it`
 * included) is a `Decl` with the region it is visible in. `lookup` returns the innermost one; a local is visible
 * from its declaration on, and `this.x` only sees fields. A name with no visible declaration falls back to a field
 * of a class of this file that the enclosing class extends (or the receiver class of a Kotlin extension function).
 */

export interface Decl {
  name: string;
  kind: "field" | "param" | "local";
  /** Declaring node (absent for a field inherited from another file, known only from an assignment). */
  node?: SyntaxNode;
  type?: SyntaxNode;
  /** Initializer. */
  init?: SyntaxNode;
  /** Initializer and assignments, document order. */
  values: { value: SyntaxNode; start: number; fn: number | undefined; compound: boolean }[];
  /** Class declaring a field. */
  owner?: string;
  region: { start: number; end: number };
}

const REGIONS = new Set([
  // java
  "program", "class_body", "interface_body", "enum_body", "annotation_type_body", "record_declaration", "method_declaration", "constructor_declaration",
  "compact_constructor_declaration", "block", "constructor_body", "lambda_expression", "for_statement", "enhanced_for_statement", "try_with_resources_statement",
  "catch_clause", "switch_block", "static_initializer",
  // kotlin
  "source_file", "enum_class_body", "class_declaration", "object_declaration", "function_declaration", "secondary_constructor", "anonymous_initializer",
  "anonymous_function", "lambda_literal", "control_structure_body", "when_entry", "try_expression", "catch_block", "finally_block", "getter", "setter",
]);
const CLASS_BODIES = new Set(["class_body", "interface_body", "enum_body", "annotation_type_body", "enum_class_body"]);
const FUNCTIONS = new Set(["method_declaration", "constructor_declaration", "function_declaration", "secondary_constructor", "anonymous_initializer"]);
const CLASSES = new Set(["class_declaration", "interface_declaration", "record_declaration", "enum_declaration", "object_declaration"]);

export const enclosingFunction = (n: SyntaxNode): SyntaxNode | null => {
  for (let p = n.parent; p; p = p.parent) if (FUNCTIONS.has(p.type)) return p;
  return null;
};
const enclosing = (n: SyntaxNode, types: ReadonlySet<string>): SyntaxNode | undefined => {
  for (let p = n.parent; p; p = p.parent) if (types.has(p.type)) return p;
  return undefined;
};
const contains = (outer: { startIndex: number; endIndex: number }, n: SyntaxNode) => outer.startIndex <= n.startIndex && outer.endIndex >= n.endIndex;

/** Name, type and initializer (`by` delegate excluded) of a Kotlin property declaration. */
export function kotlinProperty(n: SyntaxNode): { name: string; type?: SyntaxNode; init?: SyntaxNode } | undefined {
  const kids = named(n);
  const vi = kids.findIndex((k) => k.type === "variable_declaration");
  if (vi < 0) return undefined;
  const vd = named(kids[vi]);
  const name = vd.find((k) => k.type === "simple_identifier")?.text;
  if (!name) return undefined;
  return {
    name,
    type: vd.find((k) => k.type === "user_type" || k.type === "nullable_type"),
    init: kids.slice(vi + 1).find((k) => !/^(?:type_constraints|getter|setter|property_delegate|modifiers)$/.test(k.type)),
  };
}

const classNameOf = (n: SyntaxNode | undefined) => n?.childForFieldName("name")?.text ?? named(n).find((k) => k.type === "type_identifier")?.text;

export class Scopes {
  private readonly decls = new Map<string, Decl[]>();
  /** Class name -> text of its declaration header (supertypes). */
  private readonly headers = new Map<string, string>();

  constructor(file: SitterFile) {
    const assigned: { target: string; value: SyntaxNode; node: SyntaxNode; compound: boolean }[] = [];
    file.walk((n) => {
      const t = n.type;
      if (CLASSES.has(t)) {
        const name = classNameOf(n);
        const body = n.childForFieldName("body") ?? named(n).find((k) => CLASS_BODIES.has(k.type));
        if (name) this.headers.set(name, file.source.slice(n.startIndex, body?.startIndex ?? n.endIndex));
      }
      if (file.language === "java") this.java(n, assigned);
      else this.kotlin(n, assigned);
    });
    for (const a of assigned) {
      let d = this.lookup(a.target, a.node);
      if (!d) {
        // a field inherited from a class of another file
        const body = enclosing(a.node, CLASS_BODIES);
        if (!body) continue;
        d = { name: a.target.replace(/^this\./, ""), kind: "field", values: [], owner: classNameOf(enclosing(a.node, CLASSES)), region: { start: body.startIndex, end: body.endIndex } };
        this.push(d);
      }
      d.values.push({ value: a.value, start: a.node.startIndex, fn: enclosingFunction(a.node)?.id, compound: a.compound });
    }
  }

  private push(d: Decl): void {
    const list = this.decls.get(d.name);
    if (list) list.push(d);
    else this.decls.set(d.name, [d]);
  }

  private add(name: string | undefined, kind: Decl["kind"], node: SyntaxNode, type?: SyntaxNode | null, init?: SyntaxNode | null, within?: SyntaxNode): void {
    if (!name) return;
    let region = within ?? enclosing(node, REGIONS);
    // members of a companion object are visible in the whole class
    if (kind === "field" && region?.parent?.type === "companion_object") region = enclosing(region.parent, CLASS_BODIES) ?? region;
    if (!region) return;
    const d: Decl = { name, kind, node, values: [], region: { start: region.startIndex, end: region.endIndex } };
    if (type) d.type = type;
    if (kind === "field") d.owner = classNameOf(enclosing(node, CLASSES));
    if (init) {
      d.init = init;
      d.values.push({ value: init, start: node.startIndex, fn: enclosingFunction(node)?.id, compound: false });
    }
    this.push(d);
  }

  private java(n: SyntaxNode, assigned: { target: string; value: SyntaxNode; node: SyntaxNode; compound: boolean }[]): void {
    const t = n.type;
    const name = () => n.childForFieldName("name")?.text;
    if (t === "field_declaration" || t === "constant_declaration" || t === "local_variable_declaration") {
      for (const d of n.childrenForFieldName("declarator"))
        if (d) this.add(d.childForFieldName("name")?.text, t === "local_variable_declaration" ? "local" : "field", d, n.childForFieldName("type"), d.childForFieldName("value"));
    } else if (t === "formal_parameter" || t === "catch_formal_parameter") {
      this.add(name(), n.parent?.parent?.type === "record_declaration" ? "field" : "param", n, n.childForFieldName("type"));
    } else if (t === "spread_parameter") this.add(named(n).find((k) => k.type === "variable_declarator")?.childForFieldName("name")?.text, "param", n);
    else if (t === "resource") this.add(name(), "local", n, n.childForFieldName("type"), n.childForFieldName("value"));
    else if (t === "enhanced_for_statement") this.add(name(), "param", n, n.childForFieldName("type"), undefined, n);
    else if (t === "lambda_expression") {
      const p = n.childForFieldName("parameters");
      for (const id of p?.type === "identifier" ? [p] : p?.type === "inferred_parameters" ? named(p) : []) this.add(id.text, "param", id, undefined, undefined, n);
    } else if (t === "assignment_expression") {
      const l = n.childForFieldName("left");
      const r = n.childForFieldName("right");
      const m = l && /^(?:this\.)?\w+$/.test(l.text);
      if (m && r) assigned.push({ target: l.text, value: r, node: n, compound: !n.children.some((c) => c?.type === "=") });
    }
  }

  private kotlin(n: SyntaxNode, assigned: { target: string; value: SyntaxNode; node: SyntaxNode; compound: boolean }[]): void {
    const t = n.type;
    const kids = named(n);
    const id = kids.find((k) => k.type === "simple_identifier")?.text;
    const type = kids.find((k) => k.type === "user_type" || k.type === "nullable_type");
    if (t === "property_declaration") {
      const p = kotlinProperty(n);
      const top = !!n.parent && (CLASS_BODIES.has(n.parent.type) || n.parent.type === "source_file");
      if (p) this.add(p.name, top ? "field" : "local", n, p.type, p.init);
    } else if (t === "class_parameter") this.add(id, "field", n, type, type ? kids[kids.indexOf(type) + 1] : undefined);
    else if (t === "parameter") this.add(id, "param", n, type);
    else if (t === "multi_variable_declaration") for (const v of kids) this.add(named(v)[0]?.text, "local", n);
    else if (t === "for_statement") {
      const v = kids.find((k) => k.type === "variable_declaration");
      this.add(named(v)[0]?.text, "param", n, undefined, undefined, n);
    } else if (t === "catch_block") this.add(id, "param", n, type, undefined, n);
    else if (t === "lambda_literal") {
      const params = kids.find((k) => k.type === "lambda_parameters");
      if (!params) this.add("it", "param", n, undefined, undefined, n);
      for (const p of named(params)) {
        const pk = named(p);
        this.add(pk.find((k) => k.type === "simple_identifier")?.text, "param", p, pk.find((k) => k.type === "user_type" || k.type === "nullable_type"), undefined, n);
      }
    } else if (t === "assignment") {
      const l = kids[0];
      if (kids.length > 1 && /^(?:this\.)?\w+$/.test(l.text)) assigned.push({ target: l.text, value: kids[kids.length - 1], node: n, compound: !n.children.some((c) => c?.type === "=") });
    }
  }

  /** The declaration made by a node. */
  declared(name: string, node: SyntaxNode): Decl | undefined {
    return this.decls.get(name)?.find((d) => d.node?.id === node.id);
  }

  /** The declaration `name` (or `this.name`) refers to at `at`. */
  lookup(name: string, at: SyntaxNode): Decl | undefined {
    const self = name.startsWith("this.");
    const list = this.decls.get(self ? name.slice(5) : name);
    if (!list) return undefined;
    let best: Decl | undefined;
    for (const d of list) {
      if (self && d.kind !== "field") continue;
      if (d.region.start > at.startIndex || d.region.end < at.endIndex) continue;
      // not yet declared, or inside its own initializer; a lambda's region node is not "its own initializer"
      if (d.kind === "local" && d.node && (d.node.startIndex > at.startIndex || (contains(d.node, at) && d.node.id !== at.id))) continue;
      if (d.kind === "field" && d.init && contains(d.init, at) && list.length > 1) continue;
      if (!best || d.region.end - d.region.start < best.region.end - best.region.start || (d.region.end - d.region.start === best.region.end - best.region.start && d.kind === "local")) best = d;
    }
    return best ?? this.inherited(list, at);
  }

  private inherited(list: Decl[], at: SyntaxNode): Decl | undefined {
    const seen = new Set<string>();
    const todo: string[] = [];
    for (let p = at.parent; p; p = p.parent) {
      if (CLASSES.has(p.type)) todo.push(classNameOf(p) ?? "");
      else if (p.type === "function_declaration") {
        // `fun Repo.load()`: the receiver's members
        const kids = named(p);
        const receiver = kids.slice(0, Math.max(0, kids.findIndex((k) => k.type === "simple_identifier"))).find((k) => k.type === "user_type")?.text;
        const own = receiver && list.find((d) => d.kind === "field" && d.owner === receiver);
        if (own) return own;
      }
    }
    for (let c = todo.shift(); c !== undefined; c = todo.shift()) {
      const header = this.headers.get(c);
      if (seen.has(c) || !header) continue;
      seen.add(c);
      const own = list.find((d) => d.kind === "field" && d.owner === c);
      if (own) return own;
      for (const m of header.matchAll(/\b[A-Z]\w*/g)) if (m[0] !== c && this.headers.has(m[0])) todo.push(m[0]);
    }
    return undefined;
  }

  /** The expression a name holds at `at`: its last assignment before `at` in the same function, else the only one elsewhere. */
  valueAt(name: string, at: SyntaxNode): SyntaxNode | undefined {
    const d = this.lookup(name, at);
    if (!d) return undefined;
    const fn = enclosingFunction(at)?.id;
    const usable = d.values.filter((v) => !v.compound && !contains(v.value, at));
    const local = fn === undefined ? [] : usable.filter((v) => v.fn === fn && v.start < at.startIndex);
    if (local.length) return local[local.length - 1].value;
    const other = usable.filter((v) => v.fn !== fn || fn === undefined);
    return other.length && other.every((v) => v.value.text === other[0].value.text) ? other[0].value : undefined;
  }

  /** The value of a name that is set once (`+=` ignored); undefined when it depends on the control flow. */
  constantOf(d: Decl): SyntaxNode | undefined {
    const plain = d.values.filter((v) => !v.compound);
    return plain.length === 1 ? plain[0].value : undefined;
  }
}

const cache = new WeakMap<SitterFile, Scopes>();

export function scopesOf(file: SitterFile): Scopes {
  let s = cache.get(file);
  if (!s) cache.set(file, (s = new Scopes(file)));
  return s;
}

/** The expression a variable or field holds at `at` (see Scopes.valueAt). */
export const valueOf = (file: SitterFile, name: string, at: SyntaxNode): SyntaxNode | undefined => scopesOf(file).valueAt(name, at);
