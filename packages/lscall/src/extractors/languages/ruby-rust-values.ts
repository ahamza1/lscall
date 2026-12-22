import type { Resolved } from "../ts-shared.js";
import type { SourceLocation } from "../../core/types.js";
import { named, type SitterFile, type SyntaxNode, type SyntaxTree } from "./sitter.js";
import type { ArgView, LangCallFact, LangFileFacts } from "./types.js";

/**
 * Values of Ruby and Rust variables that depend on the path taken.
 *
 * `alternatives` walks the statements that run before a use and returns every value the variable can hold there: one
 * per branch of `if` / `unless` / `case` / `match` (also written as an expression), appended text (`sql += ..`,
 * `sql << ..`, `push_str`) as parts of the same value, an instance variable from the other methods of its class.
 * Overwritten values, values of other functions and branches that return or raise do not count. What a parameter or a
 * pattern brings in is unknown (a `null` part).
 *
 * Resolving an expression gives one string, so a value is picked first: `enumerate` runs a resolution once per
 * combination of picks (one variable used twice has one value), `PinnedView` lets the rule matcher see one of them.
 * Outside of such a run a variable with several values does not resolve, so none of them is reported as the only one.
 */

/** Parts of a value in order; null is a part that is not known; [] is "not assigned (or nil)". */
type Value = (SyntaxNode | null)[];
const UNSET: Value = [];
const MAX_VALUES = 16;

interface Grammar {
  boundary: RegExp;
  branch: RegExp;
  select: RegExp;
  arm: RegExp;
  loop: RegExp;
  closure: RegExp;
  leave: RegExp;
  jump: RegExp;
}
const GRAMMARS: Record<"rb" | "rs", Grammar> = {
  rb: {
    boundary: /^(?:program|method|singleton_method|class|module|singleton_class)$/,
    branch: /^(?:if|unless|elsif|if_modifier|unless_modifier|conditional)$/,
    select: /^(?:case|case_match)$/,
    arm: /^(?:when|in_clause|else)$/,
    loop: /^(?:while|until|while_modifier|until_modifier|for)$/,
    closure: /^(?:block|do_block|lambda)$/,
    leave: /^return$/,
    jump: /^(?:next|break|redo|retry)$/,
  },
  rs: {
    boundary: /^(?:source_file|function_item)$/,
    branch: /^if_expression$/,
    select: /^match_expression$/,
    arm: /^match_arm$/,
    loop: /^(?:while_expression|loop_expression|for_expression)$/,
    closure: /^closure_expression$/,
    leave: /^return_expression$/,
    jump: /^(?:break_expression|continue_expression)$/,
  },
};
/** Trees of re-parsed macro arguments (`format!("{}", x)`) -> the macro call: variables are read there. */
export const reparsed = new WeakMap<SyntaxTree, SyntaxNode>();
function siteOf(n: SyntaxNode): SyntaxNode {
  let at = n;
  for (let m = reparsed.get(at.tree); m; m = reparsed.get(at.tree)) at = m;
  return at;
}

const grammarOf = (f: SitterFile) => GRAMMARS[f.language as "rb" | "rs"];
const NAME = /^(?:identifier|instance_variable|class_variable|global_variable)$/;
const NIL = /^(?:nil|None)$/;

interface Write {
  name: string;
  node: SyntaxNode;
  kind: "set" | "append" | "or" | "declare";
  value: SyntaxNode | null;
  /** Function (or class body, or file) the write runs in. */
  fn: SyntaxNode;
}
interface Index {
  writes: Map<string, Write[]>;
  /** Names whose value may depend on a branch, directly or through another name. */
  hot: Set<string>;
  attrs: Set<string>;
  /** Values behind each pick made in this file. */
  choices: Map<string, Value[]>;
}
const indexes = new WeakMap<SitterFile, Index>();

const inside = (n: SyntaxNode, outer: SyntaxNode) => outer.startIndex <= n.startIndex && outer.endIndex >= n.endIndex;
const field = (n: SyntaxNode, name: string) => n.childForFieldName(name) ?? undefined;
function boundaryOf(g: Grammar, n: SyntaxNode): SyntaxNode {
  let p = n;
  while (p.parent) {
    p = p.parent;
    if (g.boundary.test(p.type)) return p;
  }
  return p;
}
function classOf(n: SyntaxNode): number {
  let p = n;
  while (p.parent && !/^(?:class|module)$/.test(p.type)) p = p.parent;
  return p.id;
}

/** Names a pattern or parameter list binds. */
function binds(pattern: SyntaxNode | undefined, name: string): boolean {
  if (!pattern) return false;
  if (pattern.type === "identifier" || pattern.type === "shorthand_field_identifier") return pattern.text === name;
  if (pattern.type === "parameter" || pattern.type === "field_pattern") return binds(field(pattern, "pattern") ?? field(pattern, "name"), name);
  if (/^(?:optional_parameter|keyword_parameter|block_parameter|splat_parameter|hash_splat_parameter)$/.test(pattern.type)) return field(pattern, "name")?.text === name;
  return named(pattern).some((c) => binds(c, name));
}

function writeOf(f: SitterFile, n: SyntaxNode): Omit<Write, "fn">[] {
  const left = field(n, "left");
  const right = field(n, "right") ?? null;
  const one = (kind: Write["kind"], value: SyntaxNode | null, target = left) => (target && NAME.test(target.type) ? [{ name: target.text, node: n, kind, value }] : []);
  const arg = () => named(field(n, "arguments"))[0] ?? null;
  switch (n.type) {
    case "assignment": {
      let value = right;
      while (value?.type === "assignment") value = value.childForFieldName("right");
      if (left?.type !== "left_assignment_list") return one("set", value);
      const from = value && /^(?:right_assignment_list|array)$/.test(value.type) ? named(value) : [];
      const targets = named(left);
      return targets.flatMap((t, i) => one("set", from.length === targets.length ? from[i] : null, t));
    }
    case "assignment_expression":
      return one("set", right);
    case "operator_assignment":
    case "compound_assignment_expr": {
      const op = field(n, "operator")?.text ?? n.children.find((c) => c && !c.isNamed)?.text;
      return op === "+=" ? one("append", right) : op === "||=" ? one("or", right) : one("set", null);
    }
    case "binary":
      return field(n, "operator")?.text === "<<" ? one("append", right) : [];
    case "call": {
      const m = field(n, "method")?.text ?? "";
      if (/^(?:concat|<<)$/.test(m)) return one("append", arg(), field(n, "receiver"));
      return /^(?:replace|prepend|insert|clear|\w+!)$/.test(m) ? one("set", null, field(n, "receiver")) : [];
    }
    case "call_expression": {
      const fn = field(n, "function");
      const m = fn?.type === "field_expression" ? (field(fn, "field")?.text ?? "") : "";
      if (/^(?:push_str|push)$/.test(m)) return one("append", arg(), field(fn!, "value"));
      return /^(?:insert_str|insert|clear|truncate|pop)$/.test(m) ? one("set", null, field(fn!, "value")) : [];
    }
    case "macro_invocation": {
      const target = /^writeln?!\s*\(\s*(?:&mut\s+)?([a-z_]\w*)\s*,/.exec(n.text)?.[1];
      return target ? [{ name: target, node: n, kind: "append", value: null }] : [];
    }
    case "let_declaration": {
      const p = field(n, "pattern");
      const id = p?.type === "identifier" ? p : p?.type === "mut_pattern" ? named(p).find((c) => c.type === "identifier") : undefined;
      const value = field(n, "value") ?? null;
      if (id) return [{ name: id.text, node: n, kind: value ? "set" : "declare", value }];
      const parts = p?.type === "tuple_pattern" ? named(p) : [];
      const from = value?.type === "tuple_expression" ? named(value) : [];
      const ids = p ? f.nodesOfType(["identifier", "shorthand_field_identifier"], p).filter((x) => /^[a-z_]/.test(x.text)) : [];
      return ids.map((x) => ({ name: x.text, node: n, kind: "set", value: (from.length === parts.length ? from[parts.findIndex((y) => y.id === x.id)] : undefined) ?? null }));
    }
  }
  return [];
}

function indexOf(f: SitterFile): Index {
  let ix = indexes.get(f);
  if (ix) return ix;
  const g = grammarOf(f);
  ix = { writes: new Map(), hot: new Set(), attrs: new Set(), choices: new Map() };
  indexes.set(f, ix);
  f.walk((n) => {
    for (const w of writeOf(f, n)) {
      const l = ix!.writes.get(w.name);
      const full = { ...w, fn: boundaryOf(g, n) };
      if (l) l.push(full);
      else ix!.writes.set(w.name, [full]);
    }
  });
  if (f.language === "rb") for (const m of f.source.matchAll(/^[ \t]*attr_(?:reader|accessor)\b(.*)$/gm)) for (const a of m[1].matchAll(/:(\w+)/g)) ix.attrs.add(a[1]);
  const heat = (name: string) => {
    ix!.hot.add(name);
    if (name.startsWith("@") && ix!.attrs.has(name.slice(1))) ix!.hot.add(name.slice(1));
  };
  /** A write that may not have run by the time the variable is read. */
  const maybe = (w: Write) => {
    if (w.kind !== "set") return true;
    for (let p = w.node.parent; p && p.id !== w.fn.id; p = p.parent) if (g.branch.test(p.type) || g.select.test(p.type) || g.loop.test(p.type) || p.type === "rescue") return true;
    return false;
  };
  for (const [name, l] of ix.writes) if (l.length > 1 || l.some(maybe)) heat(name);
  for (let size = -1; size !== ix.hot.size; ) {
    size = ix.hot.size;
    for (const [name, l] of ix.writes) if (!ix.hot.has(name) && l.some((w) => w.value && isHot(f, w.value))) heat(name);
  }
  return ix;
}

/** Quick test: may the value of an expression depend on a branch? */
export function isHot(f: SitterFile, n: SyntaxNode): boolean {
  const { hot } = indexOf(f);
  const text = n.text;
  if (f.language === "rb" ? /\?|\b(?:if|unless|case)\b/.test(text) : /\b(?:if|match)\b/.test(text)) return true;
  if (hot.size) for (const m of text.matchAll(/@{0,2}\$?\b[a-z_]\w*/g)) if (hot.has(m[0])) return true;
  return false;
}

const keyOf = (v: Value) => v.map((p) => (p ? `${p.startIndex}-${p.endIndex}` : "?")).join("+");
function union(...all: Value[][]): Value[] {
  const out = new Map<string, Value>();
  for (const v of all.flat()) if (!out.has(keyOf(v))) out.set(keyOf(v), v);
  return out.size > MAX_VALUES ? [[null]] : [...out.values()];
}

/** Abstract run of statements for one variable: the values it can hold before -> after; none when the end is not reached. */
class Flow {
  private loops: Value[][] = [];
  constructor(
    private readonly g: Grammar,
    private readonly name: string,
    private readonly writes: Write[],
  ) {}

  private leaves(n: SyntaxNode): "return" | "jump" | undefined {
    if (this.g.leave.test(n.type)) return "return";
    if (this.g.jump.test(n.type)) return "jump";
    if (n.type === "macro_invocation") return /^(?:\w+::)*(?:panic|unreachable|todo|unimplemented|bail)!/.test(n.text) ? "return" : undefined;
    if (n.type === "call" && !field(n, "receiver")) return /^(?:raise|fail|abort|exit)$/.test(field(n, "method")?.text ?? "") ? "return" : undefined;
    if (n.type === "identifier") return this.g === GRAMMARS.rb && /^(?:raise|abort|exit)$/.test(n.text) ? "return" : undefined;
    if (/^(?:then|else|else_clause|expression_statement|body_statement|do)$/.test(n.type) || (n.type === "block" && this.g === GRAMMARS.rs)) {
      const last = named(n).pop();
      return last ? this.leaves(last) : undefined;
    }
    return undefined;
  }

  /** Statements of a loop body run any number of times: what they append is not known. */
  private once(body: SyntaxNode | undefined, before: Value[]): Value[] {
    if (!body) return before;
    const exits: Value[] = [];
    this.loops.push(exits);
    const after = this.run(body, before);
    this.loops.pop();
    return union(before, after, exits);
  }

  private apply(w: Write, before: Value[]): Value[] {
    if (w.kind === "declare") return [UNSET];
    if (w.kind === "set") return w.value && NIL.test(w.value.type === "nil" ? "nil" : w.value.text) ? [UNSET] : [[w.value]];
    if (w.kind === "or") return union(before.flatMap((v) => (!v.length ? [[w.value]] : v[0] ? [v] : [v, [w.value]])));
    return union(before.map((v) => [...(v.length ? v : [null]), w.value, ...(this.loops.length && w.value ? [null] : [])]));
  }

  /** Does the condition of `if let` / `while let` bind the name? */
  private shadowed(cond: SyntaxNode | undefined): boolean {
    if (!cond || this.g !== GRAMMARS.rs) return false;
    return cond.type === "let_condition" ? binds(field(cond, "pattern"), this.name) : cond.type === "let_chain" && named(cond).some((c) => this.shadowed(c));
  }
  private paramsBind(closure: SyntaxNode): boolean {
    return binds(field(closure, "parameters"), this.name);
  }

  run(n: SyntaxNode, before: Value[]): Value[] {
    if (!before.length) return before;
    if (!this.writes.some((w) => inside(w.node, n))) {
      const how = this.leaves(n);
      if (how === "jump") this.loops[this.loops.length - 1]?.push(...before);
      return how ? [] : before;
    }
    const g = this.g;
    const w = this.writes.find((x) => x.node.id === n.id);
    if (w) return this.apply(w, before);
    if (g.boundary.test(n.type) && n.parent) return before;
    if (g.branch.test(n.type)) {
      const cond = field(n, "condition");
      const st = cond ? this.run(cond, before) : before;
      const arms = [field(n, "consequence") ?? field(n, "body"), field(n, "alternative")];
      return union(...arms.map((a, i) => (!a ? st : i === 0 && this.shadowed(cond) ? (this.leaves(a) ? [] : st) : this.run(a, st))));
    }
    if (g.select.test(n.type)) {
      const value = field(n, "value");
      const st = value ? this.run(value, before) : before;
      const arms = named(field(n, "body") ?? n).filter((a) => g.arm.test(a.type));
      const out = arms.map((a) => {
        const body = a.type === "else" ? a : g === GRAMMARS.rs ? field(a, "value") : field(a, "body");
        if (!body) return st;
        return binds(field(a, "pattern"), this.name) ? (this.leaves(body) ? [] : st) : this.run(body, st);
      });
      return union(...out, g === GRAMMARS.rs || arms.some((a) => a.type === "else") ? [] : st);
    }
    if (g.loop.test(n.type)) return binds(field(n, "pattern"), this.name) || this.shadowed(field(n, "condition")) ? before : this.once(field(n, "body"), before);
    if (g.closure.test(n.type)) return this.paramsBind(n) ? before : this.once(field(n, "body"), before);
    return this.sequence(named(n), before, n);
  }

  private sequence(kids: SyntaxNode[], before: Value[], n: SyntaxNode): Value[] {
    const rescue = kids.findIndex((k) => k.type === "rescue");
    if (rescue >= 0) {
      const body = this.sequence(kids.slice(0, rescue), before, n);
      const rest = kids.slice(rescue);
      const caught = rest.filter((k) => k.type === "rescue").map((k) => (field(k, "body") ? this.run(field(k, "body")!, union(before, body)) : union(before, body)));
      const done = rest.filter((k) => k.type === "else").reduce((st, k) => this.run(k, st), body);
      return rest.filter((k) => k.type === "ensure").reduce((st, k) => this.run(k, st), union(done, ...caught));
    }
    // a `let` of a nested block ends with it
    let outer: Value[] | undefined;
    let cur = before;
    for (const k of kids) {
      if (k.type === "let_declaration" && n.type === "block" && this.writes.some((w) => w.node.id === k.id)) outer ??= cur;
      cur = this.run(k, cur);
    }
    return outer && cur.length ? outer : cur;
  }

  /** Values just before `child` of `n` runs. */
  enter(n: SyntaxNode, child: SyntaxNode, before: Value[]): Value[] {
    const g = this.g;
    if (this.writes.some((w) => w.node.id === n.id)) return before;
    if (g.branch.test(n.type)) {
      const cond = field(n, "condition");
      if (!cond || child.id === cond.id) return before;
      return child.id === field(n, "consequence")?.id && this.shadowed(cond) ? [[null]] : this.run(cond, before);
    }
    if (g.select.test(n.type)) {
      const value = field(n, "value");
      return value && child.id !== value.id ? this.run(value, before) : before;
    }
    if (n.type === "match_block" || n.type === "rescue") return before;
    if (g.arm.test(n.type) && n.type !== "else") return binds(field(n, "pattern"), this.name) ? [[null]] : before;
    if (g.loop.test(n.type)) {
      if (child.id !== field(n, "body")?.id) return before;
      return binds(field(n, "pattern"), this.name) || this.shadowed(field(n, "condition")) ? [[null]] : this.once(child, before);
    }
    if (g.closure.test(n.type)) return this.paramsBind(n) ? [[null]] : before;
    const kids = named(n);
    const prior = kids.filter((k) => k.endIndex <= child.startIndex);
    if (child.type === "rescue" || child.type === "ensure") {
      const body = prior.filter((k) => k.type !== "rescue").reduce((st, k) => this.run(k, st), before);
      return union(before, body);
    }
    return prior.filter((k) => k.type !== "rescue").reduce((st, k) => this.run(k, st), before);
  }
}

/** Values variable `name` can hold at `use`; undefined when it is not assigned there. */
function reaching(f: SitterFile, name: string, use: SyntaxNode): Value[] | undefined {
  const g = grammarOf(f);
  const all = indexOf(f).writes.get(name) ?? [];
  const fn = boundaryOf(g, use);
  const isField = name.startsWith("@") || name.startsWith("$");
  const flow = new Flow(g, name, all.filter((w) => w.fn.id === fn.id));
  let cur: Value[] = !isField && binds(field(fn, "parameters"), name) ? [[null]] : [UNSET];
  const path: SyntaxNode[] = [use];
  for (let p = use; p.id !== fn.id && p.parent; p = p.parent) path.unshift(p.parent);
  for (let i = 0; i + 1 < path.length; i++) cur = flow.enter(path[i], path[i + 1], cur);
  if (isField && cur.some((v) => !v.length)) {
    // set by the other methods of the class
    const others = new Map(all.filter((w) => w.fn.id !== fn.id && (name.startsWith("$") || classOf(w.node) === classOf(use))).map((w) => [w.fn.id, w.fn]));
    const from = [...others.values()].map((o) => {
      const writes = all.filter((w) => w.fn.id === o.id);
      return new Flow(g, name, writes).run(field(o, "body") ?? o, [UNSET]);
    });
    cur = union(cur, ...from);
  }
  const known = cur.filter((v) => v.length);
  return known.length ? known : undefined;
}

/** Expression a branch ends with; undefined when it leaves, null when it has no value. */
function tail(f: SitterFile, n: SyntaxNode | undefined): SyntaxNode | null | undefined {
  if (!n) return null;
  const g = grammarOf(f);
  if (g.leave.test(n.type) || g.jump.test(n.type) || (n.type === "macro_invocation" && /^(?:\w+::)*(?:panic|unreachable|todo|unimplemented|bail)!/.test(n.text))) return undefined;
  if (n.type === "call" && !field(n, "receiver") && /^(?:raise|fail|abort|exit)$/.test(field(n, "method")?.text ?? "")) return undefined;
  if (/^(?:then|else|else_clause|begin|parenthesized_statements|parenthesized_expression)$/.test(n.type) || (n.type === "block" && f.language === "rs")) {
    const last = named(n).pop();
    if (last?.type !== "expression_statement") return tail(f, last);
    const e = named(last)[0];
    return last.text.endsWith(";") ? (e && tail(f, e) === undefined ? undefined : null) : tail(f, e);
  }
  return n;
}

const isBranching = (f: SitterFile, n: SyntaxNode) => grammarOf(f).branch.test(n.type) || grammarOf(f).select.test(n.type);

/** Results of a branching expression, nested ones included. */
function results(f: SitterFile, n: SyntaxNode): Value[] {
  const g = grammarOf(f);
  const bodies: (SyntaxNode | undefined)[] = [];
  if (g.branch.test(n.type)) bodies.push(field(n, "consequence") ?? field(n, "body"), field(n, "alternative"));
  else for (const a of named(field(n, "body") ?? n)) if (g.arm.test(a.type)) bodies.push(a.type === "else" ? a : f.language === "rs" ? field(a, "value") : field(a, "body"));
  return union(
    bodies.flatMap((b) => {
      const t = tail(f, b);
      if (t === undefined || t === null || NIL.test(t.text)) return [];
      return isBranching(f, t) ? results(f, t) : [[t]];
    }),
  );
}

/** Every value a variable or a branching expression can have; undefined for other expressions and unassigned names. */
export function alternatives(f: SitterFile, expr: SyntaxNode, name?: string): Value[] | undefined {
  const u = f.unwrap(expr);
  if (name === undefined && isBranching(f, u)) return results(f, u);
  if (name === undefined && !NAME.test(u.type)) return undefined;
  let nm = name ?? u.text;
  const use = siteOf(u);
  let found = reaching(f, nm, use);
  if (!found && indexOf(f).attrs.has(nm)) found = reaching(f, (nm = `@${nm}`), use);
  if (!found) return undefined;
  return union(found.flatMap((v) => (v.length === 1 && v[0] && isBranching(f, f.unwrap(v[0])) ? results(f, f.unwrap(v[0])) : [v])));
}

/** Expressions a value may come from; the expression itself when nothing else is known. A pinned pick is respected. */
export function origins(f: SitterFile, expr: SyntaxNode): { node: SyntaxNode; note?: string }[] {
  const all = alternatives(f, expr);
  if (!all) return [{ node: expr }];
  const pick = all.length > 1 ? pins.get(pinKey(f, all)) : undefined;
  const note = all.length > 1 ? `one of ${all.length} values of ${label(expr)}` : undefined;
  const out = (pick === undefined ? all : [all[pick]]).flatMap((v) => (v.length === 1 && v[0] ? [{ node: v[0], ...(note ? { note } : {}) }] : []));
  return out.length ? out : [{ node: expr }];
}

// ---------------------------------------------------------------- picking one value

export type Pins = ReadonlyMap<string, number>;
let pins: Pins = new Map();
let seen: Map<string, number> | undefined;
const pinKey = (f: SitterFile, all: Value[]) => `${f.abs}|${all.map(keyOf).join("|")}`;
const label = (n: SyntaxNode) => n.text.replace(/\s+/g, " ").slice(0, 60);

export function withPins<T>(p: Pins, fn: () => T, found?: Map<string, number>): T {
  const old: [Pins, Map<string, number> | undefined] = [pins, seen];
  [pins, seen] = [p, found];
  try {
    return fn();
  } finally {
    [pins, seen] = old;
  }
}

/** One set of picks per combination of values `fn` meets; undefined when there are too many. */
export function enumerate(fn: () => unknown): Pins[] | undefined {
  const out: Pins[] = [];
  const todo: Pins[] = [pins];
  for (let p = todo.shift(); p; p = todo.shift()) {
    const found = new Map<string, number>();
    withPins(p, fn, found);
    const leaf = new Map(p);
    for (const [k, count] of found) {
      for (let i = 1; i < count; i++) todo.push(new Map(leaf).set(k, i));
      leaf.set(k, 0);
    }
    out.push(leaf);
    if (out.length + todo.length > MAX_VALUES) return undefined;
  }
  return out;
}

/** Run `fn` once for every combination of values the nodes can have. */
export function forEachValue(f: SitterFile, nodes: SyntaxNode[], fn: () => void): void {
  const hot = nodes.filter((n) => isHot(f, n));
  const all = hot.length ? enumerate(() => hot.forEach((n) => leaves(f, n).forEach((l) => f.resolve(l)))) : undefined;
  if (!all || all.length < 2) return fn();
  for (const p of all) withPins(p, fn);
}

/** Every string a computation can give, one entry per text. */
export function resolveAll(f: SitterFile, nodes: SyntaxNode[], compute: () => Resolved): Resolved[] {
  const all = nodes.some((n) => isHot(f, n)) ? enumerate(compute) : undefined;
  if (!all || all.length < 2) return [compute()];
  const out = new Map<string, Resolved>();
  for (const p of all) {
    const r = withPins(p, compute);
    const k = r.problems.length ? `?${r.text}` : r.text;
    if (!out.has(k)) out.set(k, r);
  }
  return [...out.values()];
}

/** SitterHooks.resolve part: variables and branching expressions. `name` reads a variable that is not a node (`format!("{x}")`). */
export function resolveVariable(f: SitterFile, expr: SyntaxNode, depth: number, name?: string): Resolved | undefined {
  const u = f.unwrap(expr);
  const what = name ?? label(u);
  const isName = name !== undefined || NAME.test(u.type);
  const slot = "${" + (isName ? what.replace(/^[@$]+/, "") : "param") + "}";
  const fail = (problem: string): Resolved => ({ text: slot, notes: [], problems: [problem], evidence: [] });
  const all = alternatives(f, expr, name);
  if (!all) return undefined;
  if (!all.length) return fail(`${what} has no value`);
  if (all.length === 1 && all[0].length === 1 && !all[0][0]) return fail(`identifier ${what} is not a resolvable const`);
  let pick: number | undefined = 0;
  if (all.length > 1) {
    const k = pinKey(f, all);
    indexOf(f).choices.set(k, all);
    pick = pins.get(k);
    if (pick === undefined && seen) seen.set(k, all.length);
    if (pick === undefined) pick = seen ? 0 : undefined;
  }
  if (pick === undefined) return fail(`${what} has ${all.length} possible values`);
  const out: Resolved = { text: "", notes: [all.length > 1 ? `one of ${all.length} values of ${what}` : `const ${what}`], problems: [], evidence: [] };
  for (const part of all[pick]) {
    const r = part ? f.resolve(part, depth + 1) : fail(`identifier ${what} is not a resolvable const`);
    out.text += r.text;
    out.notes.push(...r.notes);
    out.problems.push(...r.problems);
    out.evidence!.push(...(r.evidence ?? []));
  }
  return out;
}

// ---------------------------------------------------------------- facts for the rule matcher

/** The parts of an argument that are resolved on their own: elements of lists, values of hashes and struct literals. */
function leaves(f: SitterFile, n: SyntaxNode): SyntaxNode[] {
  const u = f.unwrap(n);
  if (/^(?:hash|array|pair|array_expression|struct_expression|field_initializer_list|field_initializer)$/.test(u.type)) return (u.type === "pair" || u.type === "field_initializer" ? [field(u, "value")].filter((x) => !!x) : named(u)).flatMap((c) => leaves(f, c));
  return /^(?:block|do_block|closure_expression|type_identifier)$/.test(u.type) ? [] : [n];
}

/** An argument seen with one pick of values. */
class PinnedView implements ArgView {
  constructor(
    private readonly inner: ArgView,
    private readonly picks: Pins,
  ) {}
  private at<T>(fn: () => T): T {
    return withPins(this.picks, fn);
  }
  private wrap<T>(v: T | ArgView): T | ArgView {
    return typeof v === "object" && v !== null ? new PinnedView(v as ArgView, this.picks) : v;
  }
  get text(): string {
    return this.inner.text;
  }
  get bareText(): string {
    return this.inner.bareText;
  }
  isStringLike(): boolean {
    return this.at(() => this.inner.isStringLike());
  }
  resolveString(ctx: Parameters<ArgView["resolveString"]>[0]): Resolved {
    return this.at(() => this.inner.resolveString(ctx));
  }
  envName(): string | undefined {
    return this.at(() => this.inner.envName());
  }
  prop(name: string): ReturnType<ArgView["prop"]> {
    return this.wrap(this.at(() => this.inner.prop(name))) as ReturnType<ArgView["prop"]>;
  }
  asNew(): ReturnType<ArgView["asNew"]> {
    const n = this.at(() => this.inner.asNew());
    return n && { name: n.name, args: n.args.map((a) => new PinnedView(a, this.picks)) };
  }
  keyword(name: string): ArgView | undefined {
    return this.wrap(this.at(() => this.inner.keyword(name))) as ArgView | undefined;
  }
}

/**
 * One copy of every call and creation per combination of values its arguments can have. A rule reports one edge per
 * location, so the copies after the first are located at the value they were made for.
 */
export function expandFacts(f: SitterFile, facts: LangFileFacts): void {
  const nodeOf = (v: ArgView) => (v as { node?: SyntaxNode }).node;
  const picksOf = (views: ArgView[]): Pins[] => {
    const nodes = views.map(nodeOf).filter((n): n is SyntaxNode => !!n && isHot(f, n));
    return (nodes.length ? enumerate(() => nodes.forEach((n) => leaves(f, n).forEach((l) => f.resolve(l)))) : undefined) ?? [];
  };
  const spot = (l: SourceLocation) => `${l.line}:${l.column}`;
  const used = new Set([...facts.calls, ...facts.creations].map((c) => spot(c.loc)));
  const place = (p: Pins, i: number, at: SourceLocation): SourceLocation => {
    if (!i) return at;
    const values = [...p].filter(([, n]) => n > 0).flatMap(([k, n]) => indexOf(f).choices.get(k)?.[n] ?? []);
    let loc = values.filter((v): v is SyntaxNode => !!v).map((v) => f.loc(v)).find((l) => !used.has(spot(l)));
    for (let k = 1; !loc; k++) if (!used.has(spot({ ...at, column: at.column + k }))) loc = { ...at, column: at.column + k };
    used.add(spot(loc));
    return loc;
  };
  const pinAll = (l: ArgView[], p: Pins) => l.map((v) => new PinnedView(v, p));
  const pinRecord = (r: Record<string, ArgView>, p: Pins) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, new PinnedView(v, p)]));
  const pinArgs = <T extends { args: ArgView[]; kwargs?: Record<string, ArgView> }>(c: T, p: Pins): T => ({
    ...c,
    args: pinAll(c.args, p),
    ...(c.kwargs ? { kwargs: pinRecord(c.kwargs, p) } : {}),
  });
  const viewsOf = (c: { args: ArgView[]; kwargs?: Record<string, ArgView> }) => [...c.args, ...Object.values(c.kwargs ?? {})];

  // the calls of one chain are told apart from others by root and start location, and share their picks
  const chains = new Map<string, LangCallFact[]>();
  for (const c of facts.calls) {
    const k = `${c.loc.line}:${c.loc.column}:${c.root}`;
    const l = chains.get(k);
    if (l) l.push(c);
    else chains.set(k, [c]);
  }
  facts.calls = [...chains.values()].flatMap((chain) => {
    const picks = picksOf([...chain.flatMap(viewsOf), ...chain[0].binding.ctorArgs, ...Object.values(chain[0].binding.ctorKwargs ?? {})]);
    if (picks.length < 2) return chain;
    return picks.flatMap((p, i) => {
      const loc = place(p, i, chain[0].loc);
      return chain.map((c) => ({ ...pinArgs(c, p), loc, root: i ? `${c.root}#${i}` : c.root, binding: { ...c.binding, ctorArgs: pinAll(c.binding.ctorArgs, p), ...(c.binding.ctorKwargs ? { ctorKwargs: pinRecord(c.binding.ctorKwargs, p) } : {}) } }));
    });
  });
  facts.creations = facts.creations.flatMap((c) => {
    const picks = picksOf(viewsOf(c));
    return picks.length < 2 ? [c] : picks.map((p, i) => ({ ...pinArgs(c, p), loc: place(p, i, c.loc) }));
  });
}
