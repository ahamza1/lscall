import type { Resolved } from "../ts-shared.js";
import { enclosingFunction, scopesOf, type Decl } from "./jvm-scope.js";
import type { ArgView } from "./types.js";
import { named, type SitterFile, type SyntaxNode } from "./sitter.js";

/**
 * The expressions a value may come from when a branch decides: both arms of `x ? a : b`, a Kotlin `if` / `when` or a
 * Java `switch` expression, and the assignments of a variable that can reach its use (`if (x) sql = a; else sql = b;`).
 * A field or parameter that is not assigned on every path also keeps the value it had before the function (unknown for a
 * parameter). Overwritten values and branches that return or throw do not count. A small forward pass over the statements before
 * the use, plus the assignments of a loop around it; those inside lambdas are not considered.
 */

interface Flow {
  values: SyntaxNode[];
  /** Every path through the statement assigns (or leaves the function). */
  total: boolean;
}
const NONE: Flow = { values: [], total: false };
const LEFT: Flow = { values: [], total: true };
const then = (a: Flow, b: Flow): Flow => (b.total ? b : { values: [...a.values, ...b.values], total: a.total });
const either = (flows: Flow[], exhaustive: boolean): Flow => ({ values: flows.flatMap((f) => f.values), total: exhaustive && flows.every((f) => f.total) });

const SEQUENCES = new Set(["block", "statements", "constructor_body", "switch_block_statement_group", "control_structure_body", "synchronized_statement", "labeled_statement", "expression_statement", "finally_clause", "finally_block"]);
const LOOPS = new Set(["for_statement", "enhanced_for_statement", "while_statement", "do_statement", "do_while_statement"]);
const contains = (outer: SyntaxNode, n: SyntaxNode) => outer.startIndex <= n.startIndex && outer.endIndex >= n.endIndex;

/** Arms of a Java switch / Kotlin when, and whether one of them is the default. */
function arms(n: SyntaxNode): { bodies: SyntaxNode[]; exhaustive: boolean } {
  if (n.type === "when_expression") {
    const entries = named(n).filter((k) => k.type === "when_entry");
    return { bodies: entries.map((e) => named(e).at(-1)!), exhaustive: entries.some((e) => !named(e).some((k) => k.type === "when_condition")) };
  }
  const groups = named(n.childForFieldName("body")).filter((k) => k.type === "switch_rule" || k.type === "switch_block_statement_group");
  const isDefault = (g: SyntaxNode) => named(g).some((k) => k.type === "switch_label" && /^default\b/.test(k.text));
  return { bodies: groups.map((g) => (g.type === "switch_rule" ? named(g).at(-1)! : g)), exhaustive: groups.some(isDefault) };
}

function branchesOfIf(n: SyntaxNode): SyntaxNode[] {
  const cons = n.childForFieldName("consequence");
  if (cons) return [cons, n.childForFieldName("alternative")].filter((x): x is SyntaxNode => !!x);
  return named(n).filter((k) => k.type === "control_structure_body");
}

function reaching(file: SitterFile, decl: Decl, at: SyntaxNode): SyntaxNode[] | undefined {
  const scopes = scopesOf(file);
  const flow = (n: SyntaxNode): Flow => {
    const t = n.type;
    if (decl.node && contains(n, decl.node) && /^(?:local_variable_declaration|property_declaration)$/.test(t)) return decl.init ? { values: [decl.init], total: true } : NONE;
    if (t === "assignment_expression" || t === "assignment") {
      const target = n.childForFieldName("left") ?? named(n)[0];
      if (target.text.replace(/^this\./, "") !== decl.name || scopes.lookup(decl.name, target) !== decl || !n.children.some((c) => c?.type === "=")) return NONE;
      return { values: [n.childForFieldName("right") ?? named(n).at(-1)!], total: true };
    }
    if (t === "return_statement" || t === "throw_statement" || (t === "jump_expression" && /^(?:return|throw)\b/.test(n.text))) return LEFT;
    if (t === "if_statement" || t === "if_expression") {
      const b = branchesOfIf(n);
      return either(b.map(flow), b.length === 2);
    }
    if (t === "switch_expression" || t === "when_expression") {
      const a = arms(n);
      return either(a.bodies.map(flow), a.exhaustive);
    }
    if (t === "try_statement" || t === "try_with_resources_statement" || t === "try_expression") {
      const kids = named(n);
      const catches = kids.filter((k) => k.type === "catch_clause" || k.type === "catch_block").map((k) => named(k).at(-1)!);
      const body = kids.filter((k) => k.type === "block" || k.type === "statements").map(flow).reduce(then, NONE);
      return either([body, ...catches.map(flow)], true);
    }
    if (LOOPS.has(t)) return { values: named(n).filter((k) => SEQUENCES.has(k.type)).flatMap((k) => flow(k).values), total: false };
    return SEQUENCES.has(t) ? named(n).map(flow).reduce(then, NONE) : NONE;
  };
  const local = decl.kind === "local" && !!decl.node;
  const fn = enclosingFunction(at);
  if (!local && !decl.values.some((v) => !v.compound && fn && v.fn === fn.id && v.start < at.startIndex)) return undefined;
  // from the block that declares the variable (a field, a parameter: from the function) down to the use: everything that ran before it
  const path: SyntaxNode[] = [];
  for (let p: SyntaxNode | null = at; p; p = p.parent) {
    path.unshift(p);
    if (!local && p.id === fn?.id) break;
    if (local && decl.node && p.type !== "local_variable_declaration" && p.type !== "property_declaration" && contains(p, decl.node) && SEQUENCES.has(p.type)) break;
  }
  let cur = NONE;
  for (let i = 0; i + 1 < path.length; i++) {
    if (!SEQUENCES.has(path[i].type)) continue;
    for (const s of named(path[i])) {
      if (s.endIndex > path[i + 1].startIndex) break;
      cur = then(cur, flow(s));
    }
  }
  if (!cur.total) {
    if (local) return undefined;
    // the value the function started with: unknown for a parameter, for a field what is set elsewhere
    const before = decl.kind === "param" ? [decl.node!] : decl.values.filter((v) => !v.compound && v.fn !== fn?.id).map((v) => v.value);
    return cur.values.length ? [...before, ...cur.values] : undefined;
  }
  // a loop around the use: an assignment after it reaches it in the next round
  const values = [...cur.values];
  for (const l of path) if (LOOPS.has(l.type)) for (const v of flow(l).values) if (!values.some((x) => x.id === v.id)) values.push(v);
  return values;
}

/** The assigned expressions that can be the value of a variable at a use; undefined when the flow does not tell. */
export const reachingValues = (file: SitterFile, decl: Decl, at: SyntaxNode): SyntaxNode[] | undefined => reaching(file, decl, at);

/** Value of an arm body used as an expression; [] when it throws. */
function tail(n: SyntaxNode | undefined): SyntaxNode[] | undefined {
  if (!n) return undefined;
  if (n.type === "throw_statement" || n.type === "jump_expression") return [];
  if (n.type === "yield_statement") return named(n).slice(0, 1);
  if (n.type === "block") return /^(?:yield|throw)_statement$/.test(named(n).at(-1)?.type ?? "") ? tail(named(n).at(-1)) : undefined;
  return n.type === "control_structure_body" || n.type === "statements" || n.type === "expression_statement" ? tail(named(n).at(-1)) : [n];
}

const isName = (u: SyntaxNode) => u.type === "identifier" || u.type === "simple_identifier" || /^this\.\w+$/.test(u.text);
const CONDITIONAL = /^(?:ternary_expression|if_expression|when_expression|switch_expression)$/;

export interface PossibleValue {
  node: SyntaxNode;
  /** Why the value is a guess; absent when there is only one. */
  note?: string;
}

/** The values of an expression, each with a note when a branch decides between them; the expression itself when it is a plain one. */
export function possibleValues(file: SitterFile, expr: SyntaxNode): PossibleValue[] {
  const u = file.unwrap(expr);
  const what = u.text.replace(/\s+/g, " ").slice(0, 60);
  if (!CONDITIONAL.test(u.type) && !isName(u)) return [{ node: expr }];
  const alts = alternatives(file, u);
  const distinct = alts?.filter((a, i) => alts.findIndex((b) => b.text === a.text) === i);
  if (distinct && distinct.length > 1) return distinct.map((node) => ({ node, note: `one of ${distinct.length} branch values of ${what}` }));
  const decl = isName(u) ? scopesOf(file).lookup(u.text, u) : undefined;
  if (distinct?.length === 1) {
    // `return` in the other branch, or overwritten: the last assignment in the text need not be the one that arrives
    if (distinct[0].id === u.id || (decl && decl.values.length < 2)) return [{ node: expr }];
    return [{ node: distinct[0], ...(file.isCall(distinct[0]) ? {} : { note: `const ${what}` }) }];
  }
  const plain = alts ? [] : (decl?.values.filter((v) => !v.compound && v.start < u.startIndex) ?? []);
  return plain.length > 1 ? plain.map((v) => ({ node: v.value, note: `one of ${plain.length} values assigned to ${what}` })) : [{ node: expr }];
}

export const withNote = (r: Resolved, note: string | undefined): Resolved => (note ? { ...r, notes: [note, ...r.notes] } : r);

/** Text of every value an expression may have; one that cannot be resolved keeps its problems (=> dynamic). */
export const resolveAll = (file: SitterFile, expr: SyntaxNode): Resolved[] => possibleValues(file, expr).map((v) => withNote(file.resolve(v.node), v.note));

/** The syntax node behind an argument view (absent for synthetic views). */
export const viewNode = (v: ArgView): SyntaxNode | undefined => (v as { node?: SyntaxNode }).node;

/** Every expression `expr` may evaluate to; undefined when that is not known. */
export function alternatives(file: SitterFile, expr: SyntaxNode, depth = 0): SyntaxNode[] | undefined {
  const u = file.unwrap(expr);
  const all = (parts: (SyntaxNode[] | undefined)[]): SyntaxNode[] | undefined => {
    const out: SyntaxNode[] = [];
    for (const p of parts) {
      for (const x of p ?? []) {
        const r = alternatives(file, x, depth + 1);
        if (!r) return undefined;
        out.push(...r);
      }
      if (!p) return undefined;
    }
    return out;
  };
  if (depth > 5) return undefined;
  if (u.type === "ternary_expression") return all([u.childForFieldName("consequence"), u.childForFieldName("alternative")].map((x) => (x ? [x] : undefined)));
  if (u.type === "if_expression") {
    const b = branchesOfIf(u);
    return b.length === 2 ? all(b.map(tail)) : undefined;
  }
  if (u.type === "when_expression" || u.type === "switch_expression") {
    const a = arms(u);
    return a.exhaustive ? all(a.bodies.map(tail)) : undefined;
  }
  if (isName(u)) {
    const decl = scopesOf(file).lookup(u.text, u);
    const from = decl && (decl.kind !== "param" || decl.node) ? reaching(file, decl, u) : undefined;
    if (from?.length) return all([from]);
    if (decl?.kind === "local" && decl.node) return undefined;
  }
  return [u];
}
