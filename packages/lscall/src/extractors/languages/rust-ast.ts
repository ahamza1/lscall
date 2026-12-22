import type { Resolved } from "../ts-shared.js";
import { reparsed } from "./ruby-rust-values.js";
import { loadGrammar, named, treeSitter, type SitterFile, type SyntaxNode, type SyntaxTree } from "./sitter.js";

/** Rust syntax helpers shared by rust.ts, rust-project.ts, rust-routes.ts and rust-sdk.ts. */

// ------------------------------------------------------------------ parser for macro token trees

const TS = await treeSitter();
const RUST = await loadGrammar("rust");
const macroParser = new TS.Parser();
macroParser.setLanguage(RUST);

export const parseRust = (source: string): SyntaxTree | null => macroParser.parse(source);

export interface MacroArgs {
  args: SyntaxNode[];
  kwargs: [string, SyntaxNode][];
}
const macroCache = new WeakMap<SitterFile, Map<string, MacroArgs>>();

/** Arguments of `m!(a, b, k = c)`: the token tree re-parsed as a call argument list (nodes of a private tree). */
export function macroArgs(f: SitterFile, mac: SyntaxNode): MacroArgs {
  let m = macroCache.get(f);
  if (!m) macroCache.set(f, (m = new Map()));
  const key = `${mac.startIndex}:${mac.endIndex}`;
  const hit = m.get(key);
  if (hit) return hit;
  const out: MacroArgs = { args: [], kwargs: [] };
  m.set(key, out);
  const tt = named(mac).filter((c) => c.type === "token_tree").pop();
  if (!tt || tt.text.length < 2) return out;
  const tree = macroParser.parse(`fn __lscall() { __lscall_m(${tt.text.slice(1, -1)}); }`);
  if (!tree) return out;
  reparsed.set(tree, mac);
  let call: SyntaxNode | undefined;
  const cur = [tree.rootNode];
  while (cur.length && !call) {
    const n = cur.shift()!;
    if (n.type === "call_expression" && n.childForFieldName("function")?.text === "__lscall_m") call = n;
    else cur.push(...named(n));
  }
  for (const a of named(call?.childForFieldName("arguments"))) {
    if (a.type === "assignment_expression" && a.childForFieldName("left")?.type === "identifier") {
      const v = a.childForFieldName("right");
      if (v) out.kwargs.push([a.childForFieldName("left")!.text, v]);
    } else if (a.type !== "ERROR") out.args.push(a);
  }
  return out;
}

/** Macro name as a path node (`format`, `sqlx::query`). */
export const macroName = (mac: SyntaxNode) => mac.childForFieldName("macro") ?? named(mac)[0];

// ------------------------------------------------------------------ helpers

export const crateName = (s: string) => s.replace(/-/g, "_");
export const isCap = (s: string) => /^[A-Z]/.test(s);
export const LOCAL_ROOTS = new Set(["crate", "self", "super", "Self"]);
export const emptyResolved = (): Resolved => ({ text: "", notes: [], problems: [], evidence: [] });

/** rpc name -> tonic's snake_case method name (heck semantics). */
export function snakeCase(s: string): string {
  return s
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase();
}
export const pascalCase = (s: string) => s.split("_").filter(Boolean).map((w) => w[0].toUpperCase() + w.slice(1)).join("");

export function joinPrefix(a: Resolved, b: Resolved): Resolved {
  const at = a.text.replace(/\/+$/, "");
  const bt = b.text;
  const text = !at ? bt : !bt || bt === "/" ? at || "/" : at + (bt.startsWith("/") ? "" : "/") + bt;
  return { text, notes: [...a.notes, ...b.notes], problems: [...a.problems, ...b.problems], evidence: [...(a.evidence ?? []), ...(b.evidence ?? [])] };
}

/** Route template -> `{x}` params: axum `:id` / `*rest` / `{*rest}`, Rocket `<id>` / `<path..>`, query part dropped. */
export function routeTemplate(p: string): string {
  return p
    .replace(/\?.*$/, "")
    .replace(/<([A-Za-z_]\w*)(?:\.\.)?>/g, "{$1}")
    .replace(/\{\*([A-Za-z_]\w*)\}/g, "{$1}")
    .replace(/\/\*([A-Za-z_]\w*)/g, "/{$1}");
}

/** Climb a method chain: the outermost call whose receiver chain contains `n` (through `?`, `.await`, parens). */
export function chainTop(n: SyntaxNode): SyntaxNode {
  let cur = n;
  for (;;) {
    const p = cur.parent;
    if (!p) return cur;
    if (p.type === "field_expression" && p.childForFieldName("value")?.id === cur.id && p.parent?.type === "call_expression" && p.parent.childForFieldName("function")?.id === p.id) cur = p.parent;
    else if (p.type === "try_expression" || p.type === "await_expression" || p.type === "parenthesized_expression") cur = p;
    else return cur;
  }
}

/** Calls of a chain from the bottom up, plus the bottom expression. */
export function chainCalls(top: SyntaxNode): { bottom: SyntaxNode; calls: { name: string; args: SyntaxNode[]; node: SyntaxNode }[] } {
  const calls: { name: string; args: SyntaxNode[]; node: SyntaxNode }[] = [];
  let cur = top;
  for (;;) {
    while (cur.type === "try_expression" || cur.type === "await_expression" || cur.type === "parenthesized_expression") cur = named(cur)[0] ?? cur;
    const fn = cur.type === "call_expression" ? cur.childForFieldName("function") : null;
    const f2 = fn?.type === "generic_function" ? fn.childForFieldName("function") : fn;
    if (f2?.type === "field_expression") {
      calls.unshift({ name: f2.childForFieldName("field")?.text ?? "", args: named(cur.childForFieldName("arguments")), node: cur });
      cur = f2.childForFieldName("value")!;
      continue;
    }
    return { bottom: cur, calls };
  }
}

/** Last path segment of a callee (`web::scope` -> scope, `get` -> get). */
export function calleeName(call: SyntaxNode): string | undefined {
  if (call.type !== "call_expression") return undefined;
  let fn = call.childForFieldName("function");
  if (fn?.type === "generic_function") fn = fn.childForFieldName("function");
  if (!fn) return undefined;
  if (fn.type === "identifier") return fn.text;
  if (fn.type === "scoped_identifier") return fn.childForFieldName("name")?.text;
  return undefined;
}

export function enclosingFn(n: SyntaxNode): SyntaxNode | undefined {
  for (let p = n.parent; p; p = p.parent) if (p.type === "function_item") return p;
  return undefined;
}
