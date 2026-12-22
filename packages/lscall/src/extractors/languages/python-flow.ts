import { named, type SyntaxNode } from "./sitter.js";

/**
 * Which assignments of one Python name can reach a use of it: straight-line code keeps the latest one, `if` / `match` /
 * `try` / loops add one per path, and paths that return, raise or exit drop out. (reaching.ts does the same for the
 * Go and C# grammars.)
 *
 * Approximations: a loop body runs zero or more times, `break` and `continue` do not end a path, an exception may leave
 * a `try` body before or after its assignments.
 */

/** Node ids of the reaching writes; `null`: no path gets here. */
type State = ReadonlySet<number> | null;

const EXIT_CALL = /^(?:sys\.exit|os\._exit|exit|quit)\s*\(/;
const EXITS = new Set(["return_statement", "raise_statement"]);
const union = (a: State, b: State): State => (!a ? b : !b ? a : new Set([...a, ...b]));
const many = (n: SyntaxNode, field: string) => n.childrenForFieldName(field).filter((c): c is SyntaxNode => !!c);

/**
 * Ids of the `writes` (the nodes that assign) that reach `use`, or the end of `scope` without a use. Empty when no
 * path is found.
 */
export function reaching(scope: SyntaxNode, writes: readonly SyntaxNode[], use?: SyntaxNode): ReadonlySet<number> {
  const ids = new Set(writes.map((w) => w.id));
  const inside = (n: SyntaxNode) => !!use && use.startIndex >= n.startIndex && use.endIndex <= n.endIndex;
  const writesIn = (n: SyntaxNode) => writes.some((w) => w.startIndex >= n.startIndex && w.endIndex <= n.endIndex);
  let found: State | undefined;

  const seq = (list: (SyntaxNode | null | undefined)[], s: State): State => {
    for (const c of list) {
      if (c) s = run(c, s);
      if (found !== undefined) return s;
    }
    return s;
  };
  const run = (n: SyntaxNode, s: State): State => {
    if (use && n.id === use.id) {
      found = s;
      return s;
    }
    if (!inside(n) && !writesIn(n)) return exits(n) ? null : s;
    switch (n.type) {
      case "if_statement": {
        let before = seq([n.childForFieldName("condition")], s);
        let out = seq([n.childForFieldName("consequence")], before);
        let closed = false;
        for (const alt of many(n, "alternative")) {
          if (found !== undefined) return out;
          if (alt.type === "elif_clause") {
            before = seq([alt.childForFieldName("condition")], before);
            out = union(out, seq([alt.childForFieldName("consequence")], before));
          } else {
            closed = true;
            out = union(out, run(alt, before));
          }
        }
        return closed || found !== undefined ? out : union(out, before);
      }
      case "match_statement": {
        const cases = n.descendantsOfType("case_clause").filter((c): c is SyntaxNode => !!c && owner(c, "match_statement") === n.id);
        const before = seq(many(n, "subject"), s);
        let out: State = null;
        for (const c of cases) {
          if (found !== undefined) return out;
          out = union(out, run(c, before));
        }
        return cases.some((c) => /^case\s+_\s*:/.test(c.text)) ? out : union(out, before);
      }
      case "for_statement":
      case "while_statement": {
        const body = n.childForFieldName("body");
        const head = seq(n.type === "for_statement" ? [n.childForFieldName("right")] : [n.childForFieldName("condition")], s);
        if (found !== undefined) return head;
        let start: State = ids.has(n.id) ? new Set([n.id]) : head; // the loop variable
        // what the body assigns after the use arrives with the next iteration
        if (body && start && inside(body)) start = new Set([...start, ...writes.filter((w) => w.startIndex >= use!.endIndex && w.endIndex <= body.endIndex).map((w) => w.id)]);
        const out = union(head, seq([body], start));
        return found !== undefined ? out : seq(many(n, "alternative"), out);
      }
      case "try_statement": {
        const tried = seq([n.childForFieldName("body")], s);
        if (found !== undefined) return tried;
        const rest = named(n).filter((c) => c.id !== n.childForFieldName("body")?.id);
        let out = seq(rest.filter((c) => c.type === "else_clause"), tried);
        for (const c of rest.filter((x) => /^except/.test(x.type))) {
          if (found !== undefined) return out;
          out = union(out, run(c, union(s, writtenIn(n.childForFieldName("body"), tried))));
        }
        return found !== undefined ? out : seq(rest.filter((c) => c.type === "finally_clause"), out);
      }
    }
    const out = seq(named(n), s);
    if (found !== undefined) return out;
    if (exits(n)) return null;
    return ids.has(n.id) && out ? new Set([n.id]) : out;
  };
  /** An exception can leave a body that ends in `return` too, after some of its assignments. */
  const writtenIn = (body: SyntaxNode | null, tried: State): State => (tried || !body ? tried : new Set(writes.filter((w) => w.startIndex >= body.startIndex && w.endIndex <= body.endIndex).map((w) => w.id)));

  const end = seq(named(scope.type === "function_definition" ? scope.childForFieldName("body") : scope), new Set(writes.filter((w) => w.id === scope.id).map((w) => w.id)));
  return (use ? found : end) ?? new Set();
}

function owner(n: SyntaxNode, type: string): number | undefined {
  for (let p = n.parent; p; p = p.parent) if (p.type === type) return p.id;
  return undefined;
}

/** The statement leaves the function or the program. */
function exits(n: SyntaxNode): boolean {
  if (EXITS.has(n.type)) return true;
  if (n.type === "expression_statement") return EXIT_CALL.test(n.text);
  if (n.type === "if_statement") {
    const alts = many(n, "alternative");
    const blocks = [n.childForFieldName("consequence"), ...alts.map((a) => a.childForFieldName(a.type === "elif_clause" ? "consequence" : "body"))];
    return alts.some((a) => a.type === "else_clause") && blocks.every((b) => !!b && exits(b));
  }
  if (n.type === "block") {
    const last = named(n).pop();
    return !!last && exits(last);
  }
  return n.type === "with_statement" && exits(n.childForFieldName("body") ?? n.namedChild(0)!);
}
