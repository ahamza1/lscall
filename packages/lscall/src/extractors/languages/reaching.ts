import type { SyntaxNode } from "./sitter.js";

/**
 * Which writes of one variable can reach a use of it. Shared by the Go and C# extractors for router and group
 * variables: straight-line code keeps the latest value, a branch adds one possible value per path.
 *
 * A closure sees the variable as it is when the closure runs. One that is called where it is written, or that a router
 * calls back at once (`r.Route("/x", func(r) {..})`), runs there; a named one runs where its name is called. In every other case
 * (`defer`, `go`, passed on, stored) it can run at any later point, so every later write can reach it as well. The
 * same holds for the writes inside a closure.
 *
 * Approximations: a loop body runs zero or more times; `break`, `continue` and `goto` do not end a path; names are
 * compared by text, so a shadowed closure name adds values.
 */

export interface Write {
  /** Declaration or assignment statement; it takes effect at its end. */
  node: SyntaxNode;
  /** `x ??= v`: the old value stays possible. */
  maybe?: boolean;
}

/** `null`: no path reaches this point. */
type State<W> = ReadonlySet<W> | null;

const IF = "if_statement";
const SWITCH = new Set(["expression_switch_statement", "type_switch_statement", "select_statement", "switch_statement"]);
const CASE = new Set(["expression_case", "type_case", "communication_case", "default_case", "switch_section"]);
const LOOP = new Set(["for_statement", "for_each_statement", "foreach_statement", "while_statement"]);
const CLOSURE = new Set(["func_literal", "lambda_expression", "anonymous_method_expression", "local_function_statement"]);
const EXIT = new Set(["return_statement", "throw_statement", "throw_expression"]);
/** Go calls that do not return. */
const NO_RETURN = /^(?:panic|os\.Exit|log\.(?:Fatal|Panic)(?:f|ln)?)\(/;

/** Calls that run their callback before they return. */
const RUNS_CALLBACK = /^(?:Route|Group|UseEndpoints|Map|MapWhen|UseWhen|ForEach)$/;
const CALL = new Set(["call_expression", "invocation_expression"]);
const LATER_CALL = new Set(["go_statement", "defer_statement"]);
/** Closure bodies followed into their calls, per use. */
const MAX_INLINED = 200;

const kids = (n: SyntaxNode): SyntaxNode[] => n.namedChildren.filter((c): c is SyntaxNode => !!c && c.type !== "comment");
const union = <W>(a: State<W>, b: State<W>): State<W> => (!a ? b : !b ? a : new Set([...a, ...b]));
const isDefault = (c: SyntaxNode) => c.type === "default_case" || (c.type === "switch_section" && kids(c).some((k) => k.type === "default_switch_label"));

const LINEAR = /^(?:block|expression_case|type_case|communication_case|default_case|switch_section|compilation_unit|source_file)$/;
const REGION = new Set([IF, ...SWITCH, ...CASE, ...LOOP, ...CLOSURE, "do_statement", "try_statement", "catch_clause", "conditional_expression"]);

/** The last write before the use, when it sits in a statement list around the use: it replaces every earlier value. */
function latest<W extends Write>(spans: { w: W; start: number; end: number }[], use: SyntaxNode, useStart: number, useEnd: number): W | undefined {
  let last: { w: W; start: number; end: number } | undefined;
  let lastLater = -1;
  for (const s of spans) {
    if (s.start <= useStart && s.end >= useEnd) continue; // `g = g.Group("/x")`: the use comes first
    if (s.end <= useStart) {
      if (!last || s.end > last.end) last = s;
    } else if (s.start >= useEnd) lastLater = Math.max(lastLater, s.start);
  }
  if (!last || last.w.maybe) return undefined;
  let region = last.w.node.parent;
  while (region && !LINEAR.test(region.type) && !REGION.has(region.type)) region = region.parent;
  if (!region || !LINEAR.test(region.type) || region.startIndex > useStart || region.endIndex < useEnd) return undefined;
  if (lastLater < 0) return last.w;
  // a later write in a loop around the use, but not around this write, can arrive with the next iteration
  for (let p = use.parent; p && p.startIndex > last.start; p = p.parent) if ((LOOP.has(p.type) || p.type === "do_statement") && p.endIndex > lastLater) return undefined;
  return last.w;
}

interface Closure {
  node: SyntaxNode;
  start: number;
  end: number;
  /** When it runs: at its own position, or (`refs`) where its name is used. */
  runs: "here" | "callback" | "refs" | "unknown";
  /** Uses of the name; `call` when the closure runs there. */
  refs: { node: SyntaxNode; call: boolean }[];
}

const closuresOf = new WeakMap<object, Map<number, Closure[]>>();

/** Closures inside `scope`, outer ones first. */
function closures(scope: SyntaxNode): Closure[] {
  let known = closuresOf.get(scope.tree);
  if (!known) closuresOf.set(scope.tree, (known = new Map()));
  let list = known.get(scope.id);
  if (!list) {
    list = scope
      .descendantsOfType([...CLOSURE])
      .filter((n): n is SyntaxNode => !!n && n.id !== scope.id)
      .map((node) => ({ node, start: node.startIndex, end: node.endIndex, ...whenRun(node) }));
    known.set(scope.id, list);
  }
  return list;
}

function whenRun(n: SyntaxNode): Pick<Closure, "runs" | "refs"> {
  const name = closureName(n);
  if (name) {
    let block = n.parent;
    while (block?.parent && !LINEAR.test(block.type)) block = block.parent;
    const refs = (block?.descendantsOfType("identifier") ?? [])
      .filter((r): r is SyntaxNode => !!r && r.text === name.text && r.id !== name.id && r.parent?.childForFieldName("name")?.id !== r.id)
      .map((r) => {
        const call = r.parent;
        return call && CALL.has(call.type) && call.childForFieldName("function")?.id === r.id && !LATER_CALL.has(call.parent?.type ?? "") ? { node: call, call: true } : { node: r, call: false };
      });
    return { runs: refs.length ? "refs" : "unknown", refs };
  }
  const p = n.parent;
  if (p && CALL.has(p.type) && !LATER_CALL.has(p.parent?.type ?? "")) return { runs: "here", refs: [] };
  const list = p?.type === "argument" ? p.parent : p;
  const fn = list?.type === "argument_list" && list.parent && CALL.has(list.parent.type) ? list.parent.childForFieldName("function") : undefined;
  const member = fn?.childForFieldName("field") ?? fn?.childForFieldName("name");
  return { runs: member && RUNS_CALLBACK.test(member.text) ? "callback" : "unknown", refs: [] };
}

/** `f := func() {..}`, `var f = func() {..}`, `Action f = () => ..`, `void F() {..}`. */
function closureName(n: SyntaxNode): SyntaxNode | undefined {
  if (n.type === "local_function_statement") return n.childForFieldName("name") ?? undefined;
  const p = n.parent;
  const decl = p?.parent;
  if (!p || !decl || kids(p).length !== 1) return undefined;
  if (p.type === "equals_value_clause") return decl.type === "variable_declarator" ? kids(decl).find((k) => k.type === "identifier") : undefined;
  if (p.type !== "expression_list") return undefined;
  const target = decl.type === "short_var_declaration" ? decl.childForFieldName("left")?.namedChild(0) : decl.type === "var_spec" ? decl.childForFieldName("name") : undefined;
  return target?.type === "identifier" ? target : undefined;
}

/** The writes of `writes` that can reach `use`, in document order. `scope` contains them all. */
export function reachingWrites<W extends Write>(scope: SyntaxNode, writes: readonly W[], use: SyntaxNode): W[] {
  const useStart = use.startIndex;
  const useEnd = use.endIndex;
  /** Where a write takes effect: its statement, and the uses of the closures around it. */
  const spans = writes.map((w) => ({ w, start: w.node.startIndex, end: w.node.endIndex }));
  const all = closures(scope);
  const around = (start: number, end: number): Closure[] => all.filter((c) => c.start <= start && c.end >= end && !(c.start === start && c.end === end));
  const inner = (n: SyntaxNode): Closure | undefined => around(n.startIndex, n.endIndex).pop();
  const outer = all.length ? around(useStart, useEnd) : [];
  const own = outer[outer.length - 1];
  const homes = new Map(writes.map((w) => [w, all.length && w.node.id !== scope.id ? inner(w.node) : undefined]));
  if ([...homes.values()].every((h) => !h || h === own)) {
    const only = latest(spans, use, useStart, useEnd);
    const before = !!outer[0] && outer[0].node.type !== "local_function_statement" && spans.every((s) => s.w.node.id === scope.id || s.end <= outer[0].start);
    if (only && (homes.get(only) === own || before)) return [only];
  }

  const at = new Map<number, W[]>();
  for (const w of writes) at.set(w.node.id, [...(at.get(w.node.id) ?? []), w]);
  /** Uses of closures that write. */
  const effects = new Map<number, { c: Closure; call: boolean }>();
  /** Writes of closures that can run at any later point: a later write does not end them. */
  const loose = new Set<W>();
  const place = (w: W, c: Closure | undefined, seen: Set<Closure>) => {
    if (!c || seen.has(c)) return;
    seen.add(c);
    if (c.runs === "unknown") loose.add(w);
    if (c.runs !== "refs") return place(w, inner(c.node), seen);
    for (const r of c.refs) {
      if (!r.call) loose.add(w);
      if (!effects.has(r.node.id)) effects.set(r.node.id, { c, call: r.call });
      spans.push({ w, start: r.node.startIndex, end: r.node.endIndex });
      place(w, inner(r.node), seen);
    }
  };
  for (const [w, c] of homes) place(w, c, new Set());

  const within = (start: number, end: number): Set<W> => new Set(spans.filter((s) => s.start >= start && s.end <= end).map((s) => s.w));
  const byNode = new Map(all.map((c) => [c.node.id, c]));
  let inlined = 0;
  const running = new Set<Closure>();

  /** State just before `target`, for a run of `region` that starts with `init`. */
  const walk = (region: SyntaxNode, init: State<W>, target: SyntaxNode): State<W> => {
    const from = target.startIndex;
    const to = target.endIndex;
    let found: State<W> | undefined;
    /** Inside a closure called on the way. */
    let depth = 0;
    const holds = (n: SyntaxNode) => !depth && from >= n.startIndex && to <= n.endIndex;

    const seq = (list: SyntaxNode[], s: State<W>): State<W> => {
      for (const c of list) {
        s = run(c, s);
        if (found !== undefined) return s;
      }
      return s;
    };
    /** State after a call of the closure. */
    const call = (c: Closure, s: State<W>): State<W> => {
      if (!s) return s;
      if (running.has(c) || ++inlined > MAX_INLINED) return union(s, within(c.start, c.end));
      running.add(c);
      depth++;
      const after = seq(kids(c.node), s);
      depth--;
      running.delete(c);
      // an early return leaves with any of the writes
      return c.node.descendantsOfType("return_statement").length ? union(union(s, after), within(c.start, c.end)) : after;
    };
    const run = (n: SyntaxNode, s: State<W>): State<W> => {
      if (found !== undefined) return s;
      if (!depth && n.id === target.id) {
        found = s;
        return s;
      }
      const inside = holds(n);
      if (!inside && !spans.some((x) => x.start >= n.startIndex && x.end <= n.endIndex)) return exits(n) ? null : s;
      if (n.type === IF) {
        const then = n.childForFieldName("consequence");
        const other = n.childForFieldName("alternative");
        const before = seq(kids(n).filter((k) => k.id !== then?.id && k.id !== other?.id), s);
        if (found !== undefined) return before;
        const a = then ? run(then, before) : before;
        return found !== undefined ? a : union(a, other ? run(other, before) : before);
      }
      if (SWITCH.has(n.type)) {
        const body = kids(n).find((k) => k.type === "switch_body");
        const parts = [...kids(n).filter((k) => k !== body), ...(body ? kids(body) : [])];
        const cases = parts.filter((k) => CASE.has(k.type));
        const before = seq(parts.filter((k) => !CASE.has(k.type)), s);
        let out: State<W> = cases.some(isDefault) || n.type === "select_statement" ? null : before;
        let fallen: State<W> = null;
        for (const c of cases) {
          if (found !== undefined) return out;
          const after = run(c, union(before, fallen));
          const falls = fallsThrough(c);
          fallen = falls ? after : null;
          if (!falls) out = union(out, after);
        }
        return out;
      }
      if (LOOP.has(n.type) || n.type === "do_statement") {
        if (inside) {
          // values written later in the body arrive with the next iteration
          const body = n.childForFieldName("body") ?? n;
          const again = within(to, body.endIndex);
          return seq(kids(n), again.size ? union(s ?? new Set<W>(), again) : s);
        }
        const after = seq(kids(n), s);
        return n.type === "do_statement" ? after : union(s, after);
      }
      if (n.type === "try_statement") {
        const body = n.childForFieldName("body");
        const tried = body ? run(body, s) : s;
        if (found !== undefined) return tried;
        let out = tried;
        const thrown = union(s, tried);
        for (const c of kids(n).filter((k) => k.type === "catch_clause")) {
          out = union(out, run(c, thrown));
          if (found !== undefined) return out;
        }
        return seq(kids(n).filter((k) => k.type === "finally_clause"), out);
      }
      const closure = inside ? undefined : byNode.get(n.id);
      if (closure) return closure.runs === "refs" ? s : closure.runs === "here" ? call(closure, s) : union(s, call(closure, s));
      let out = seq(kids(n), s);
      if (found !== undefined) return out;
      const effect = effects.get(n.id);
      if (effect && out) out = effect.call ? call(effect.c, out) : union(out, within(effect.c.start, effect.c.end));
      const here = at.get(n.id);
      if (here && out) out = new Set([...(here.every((w) => w.maybe) ? out : [...out].filter((w) => loose.has(w))), ...here]);
      return exits(n) ? null : out;
    };
    if (byNode.has(region.id)) seq(kids(region), init);
    else run(region, init);
    return found ?? null;
  };

  /** Writes that can happen after `p`, up to the end of the scope. */
  const later = (p: SyntaxNode): Set<W> => {
    const out = new Set<W>();
    const add = (n: SyntaxNode) => within(n.startIndex, n.endIndex).forEach((w) => out.add(w));
    let left = false; // the function around `p` has returned: go on after the closure
    for (let c = p; c.id !== scope.id && c.parent; c = c.parent) {
      const parent = c.parent;
      if (byNode.has(c.id)) left = false;
      if (EXIT.has(c.type)) left = true;
      if (left) continue;
      if (LOOP.has(parent.type) || parent.type === "do_statement") add(parent);
      if (CASE.has(c.type) || (parent.type === IF && ["consequence", "alternative"].some((k) => parent.childForFieldName(k)?.id === c.id))) continue;
      for (const k of kids(parent).filter((k) => k.startIndex >= c.endIndex)) {
        add(k);
        if ((left = exits(k))) break;
      }
    }
    return out;
  };

  const entries = new Map<Closure, State<W>>();
  /** State when the closure starts. */
  const entry = (c: Closure): State<W> => {
    const known = entries.get(c);
    if (known !== undefined) return known;
    entries.set(c, within(c.start, c.end)); // a recursive call
    const anyTime = (n: SyntaxNode) => union(union(before(n), later(n)), within(c.start, c.end));
    let s: State<W> = null;
    if (c.runs === "refs") for (const r of c.refs) s = union(s, r.call ? before(r.node) : anyTime(r.node));
    else s = c.runs === "unknown" ? anyTime(c.node) : before(c.node);
    entries.set(c, s);
    return s;
  };
  const before = (n: SyntaxNode): State<W> => {
    const c = inner(n);
    return c ? walk(c.node, entry(c), n) : walk(scope, new Set(writes.filter((w) => w.node.id === scope.id)), n);
  };
  const found = before(use);
  return found ? [...found].sort((a, b) => a.node.startIndex - b.node.startIndex) : [];
}

/** Go: the case ends with `fallthrough`. */
function fallsThrough(n: SyntaxNode): boolean {
  const last = kids(n).pop();
  return last?.type === "fallthrough_statement" || (last?.type === "statement_list" && fallsThrough(last));
}

/** The statement, or the last one of a block, leaves the function. */
function exits(n: SyntaxNode): boolean {
  if (EXIT.has(n.type)) return true;
  if (n.type === "expression_statement") return NO_RETURN.test(n.text);
  if (n.type === IF) {
    const then = n.childForFieldName("consequence");
    const other = n.childForFieldName("alternative");
    return !!then && !!other && exits(then) && exits(other);
  }
  if (!/^(?:block|statement_list|global_statement)$/.test(n.type)) return false;
  const last = kids(n).pop();
  return !!last && exits(last);
}
