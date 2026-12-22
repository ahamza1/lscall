import type { SourceFile } from "ts-morph";
import { edgeId } from "../core/canonical.js";
import type { CallEdge, CallNode, Confidence, EdgeKind, Layer, NodeKind, SourceLocation } from "../core/types.js";
import { getOrigins } from "./ts-routers.js";
import { Node, SyntaxKind, locOf, serviceNode, unwrap as unwrapCasts, type Resolved } from "./ts-shared.js";
import type { ExtractContext, ExtractResult, Unresolved } from "./types.js";

/**
 * Helpers shared by the TS extractors for SDKs that a YAML rule cannot express (ts-jms,
 * ts-mcp, ts-ai): name resolution on top of `Origins`, and node/edge output.
 */

export const DYNAMIC = "<dynamic>";
export type FnNode = Node & { getParameters(): import("ts-morph").ParameterDeclaration[] };

export function unwrap(n: Node): Node {
  for (;;) {
    n = unwrapCasts(n);
    if (Node.isAwaitExpression(n)) n = n.getExpression();
    else return n;
  }
}

// ------------------------------------------------------------------ project lookups

/** Declaration (variable, binding element, parameter, import specifier, function, ...) an identifier refers to. */
export const declOf = (ctx: ExtractContext, ident: Node): Node | undefined => getOrigins(ctx)["lookup"](ident, ident.getText());

/** Project file behind a module specifier, else undefined. */
export const moduleFile = (ctx: ExtractContext, from: SourceFile, spec: string): SourceFile | undefined => getOrigins(ctx)["moduleFile"](from, spec);

/** Expressions passed for a parameter at the call sites of its function or constructor. */
export function passedTo(ctx: ExtractContext, p: Node): Node[] {
  const fn = p.getParent();
  if (!Node.isParameterDeclaration(p) || !fn) return [];
  const i = (fn as FnNode).getParameters().indexOf(p);
  return (getOrigins(ctx)["callSites"].get(fn) ?? []).flatMap((site) => site[i]?.node ?? []);
}

/** `mod` / exported name when the expression is something imported from a package. */
export function packageRef(ctx: ExtractContext, n: Node): { mod: string; name: string } | undefined {
  const v = getOrigins(ctx).evaluate(n);
  return v?.k === "pkg" ? v : undefined;
}

/** Object literal, array literal, call, ... an expression stands for: variables, imports, object members followed. */
export function follow(ctx: ExtractContext, expr: Node, depth = 0): Node {
  const n = unwrap(expr);
  if (depth > 8 || !(Node.isIdentifier(n) || Node.isPropertyAccessExpression(n))) return n;
  const v = getOrigins(ctx).evaluate(n);
  if (v?.k === "obj" || v?.k === "arr" || v?.k === "str" || v?.k === "fn") return v.node;
  if (v?.k === "unk" && v.init) return follow(ctx, v.init, depth + 1);
  if (Node.isPropertyAccessExpression(n)) {
    const p = getOrigins(ctx).option(n.getExpression(), n.getName());
    if (p) return follow(ctx, p, depth + 1);
  }
  return n;
}

/**
 * Expressions a value may come from: variables, imports, `a ?? b`, ternaries, class fields, arguments passed for a
 * parameter and results of project functions are followed. What cannot be followed is returned as it is.
 */
export function sourcesOf(ctx: ExtractContext, expr: Node, depth = 0): Node[] {
  const n = follow(ctx, expr);
  if (depth > 8) return [n];
  const all = (xs: (Node | undefined)[]) => [...new Set(xs.flatMap((x) => (x ? sourcesOf(ctx, x, depth + 1) : [])))];
  const orSelf = (xs: Node[]) => (xs.length ? xs : [n]);
  if (Node.isConditionalExpression(n)) return all([n.getWhenTrue(), n.getWhenFalse()]);
  if (Node.isBinaryExpression(n) && /^(?:\?\?|\|\|)$/.test(n.getOperatorToken().getText())) return all([n.getLeft(), n.getRight()]);
  const ofParam = (p: Node) => (Node.isParameterDeclaration(p) ? all([...passedTo(ctx, p), p.getInitializer()]) : []);
  if (Node.isIdentifier(n)) {
    const d = declOf(ctx, n);
    return orSelf(d ? ofParam(d) : []);
  }
  if (Node.isPropertyAccessExpression(n) && n.getExpression().getKind() === SyntaxKind.ThisKeyword) {
    const cls = n.getFirstAncestor((a) => Node.isClassDeclaration(a) || Node.isClassExpression(a));
    if (!cls || !(Node.isClassDeclaration(cls) || Node.isClassExpression(cls))) return [n];
    const name = n.getName();
    const param = cls.getConstructors().flatMap((c) => c.getParameters()).find((p) => p.isParameterProperty() && p.getName() === name);
    if (param) return orSelf(ofParam(param));
    const assigned = cls.getDescendantsOfKind(SyntaxKind.BinaryExpression).filter((b) => b.getOperatorToken().getKind() === SyntaxKind.EqualsToken && b.getLeft().getText() === `this.${name}`);
    return orSelf(all([cls.getProperties().find((p) => p.getName() === name)?.getInitializer(), ...assigned.map((b) => b.getRight())]));
  }
  if (Node.isCallExpression(n)) {
    const fn = getOrigins(ctx).evaluate(n.getExpression());
    if (fn?.k === "fn") return orSelf(all(returnsOf(fn.node)));
  }
  return [n];
}

/** Elements of an array expression, spreads of known arrays included; undefined when it is not one. */
export function arrayItems(ctx: ExtractContext, expr: Node, depth = 0): Node[] | undefined {
  const a = follow(ctx, expr);
  if (!Node.isArrayLiteralExpression(a) || depth > 5) return undefined;
  return a.getElements().flatMap((e) => (Node.isSpreadElement(e) ? (arrayItems(ctx, e.getExpression(), depth + 1) ?? [e]) : [e]));
}

/** Expressions a function returns. */
export function returnsOf(fn: Node): Node[] {
  const body = Node.isArrowFunction(fn) ? fn.getBody() : undefined;
  if (body && !Node.isBlock(body)) return [body];
  return fn.getDescendants().flatMap((r) => {
    const e = Node.isReturnStatement(r) ? r.getExpression() : undefined;
    return e && r.getFirstAncestor((a) => Node.isFunctionLikeDeclaration(a) || Node.isArrowFunction(a) || Node.isFunctionExpression(a)) === fn ? [e] : [];
  });
}

/** Declared name of a function value: `function f`, `const f = () => ...`, `{ f() {} }`, `{ f: () => ... }`. */
export function functionName(fn: Node): string | undefined {
  const own = Node.isFunctionDeclaration(fn) || Node.isMethodDeclaration(fn) ? fn.getName() : undefined;
  let p = fn.getParent();
  while (p && (Node.isAsExpression(p) || Node.isSatisfiesExpression(p) || Node.isParenthesizedExpression(p))) p = p.getParent();
  return own ?? (Node.isVariableDeclaration(p) || Node.isPropertyAssignment(p) ? p.getName() : Node.isFunctionExpression(fn) ? fn.getName() : undefined);
}

// ------------------------------------------------------------------ names

/** A resolved name: literal = exact, through const / env / config / convention = inferred, unresolvable = dynamic. */
export interface Name {
  text: string;
  confidence: Confidence;
  reason?: string;
  evidence?: string[];
}

export const exact = (text: string): Name => ({ text, confidence: "exact" });
export const inferred = (text: string, reason: string): Name => ({ text, confidence: "inferred", reason });
export const dynamic = (reason: string): Name => ({ text: DYNAMIC, confidence: "dynamic", reason });
const short = (n: Node) => n.getText().replace(/\s+/g, " ").slice(0, 80);

export function toName(r: Resolved, what: string, at: Node): Name {
  const evidence = r.evidence?.length ? [...new Set(r.evidence)].sort() : undefined;
  if (r.problems.length || r.text.trim() === "" || r.text.includes("${")) return dynamic(`${what} not statically resolvable: ${short(at)}${r.problems.length ? ` (${[...new Set(r.problems)].join("; ")})` : ""}`);
  return r.notes.length ? { text: r.text, confidence: "inferred", reason: [...new Set(r.notes)].join("; "), evidence } : { text: r.text, confidence: "exact", evidence };
}

export function nameOf(ctx: ExtractContext, expr: Node | undefined, what: string, at: Node): Name {
  return expr ? toName(getOrigins(ctx).text(expr), what, expr) : dynamic(`${what} not statically resolvable: ${short(at)}`);
}

/** Lower the confidence of a name to inferred, adding a reason. */
export const weaken = (n: Name, reason: string | undefined): Name =>
  !reason || n.confidence === "dynamic" ? n : { ...n, confidence: "inferred", reason: n.reason ? `${n.reason}; ${reason}` : reason };

// ------------------------------------------------------------------ output

export interface TargetSpec {
  id: string;
  label: string;
  kind: NodeKind;
  layer: Layer;
  /** Owner shown for the node; default "unknown" (e.g. a route owned by another service). */
  owner?: string;
}

export class Output {
  private readonly nodes: CallNode[] = [];
  private readonly edges: CallEdge[] = [];
  private readonly unresolved: Unresolved[] = [];
  constructor(private readonly ctx: ExtractContext) {}

  /** `service --kind--> target`, or `target --kind--> service` when `incoming`. `at` is a node or a location in a config file. */
  link(service: string, kind: EdgeKind, t: TargetSpec, name: Pick<Name, "confidence" | "reason" | "evidence">, at: Node | SourceLocation, incoming = false): void {
    const loc = at instanceof Node ? locOf(this.ctx, at) : at;
    const svc = `service:${service}`;
    const conf = name.confidence;
    const reason = conf === "exact" ? undefined : name.reason;
    if (conf === "dynamic") this.unresolved.push({ file: loc.file, line: loc.line, reason: reason ?? "not statically resolvable" });
    if (t.id !== svc) this.nodes.push(t.kind === "service" ? { id: t.id, kind: "service", label: t.label, service: t.label, confidence: "exact", locations: [] } : { id: t.id, kind: t.kind, label: t.label, service: t.owner ?? "unknown", confidence: conf, layer: t.layer, locations: t.owner === undefined ? [] : [loc] });
    this.nodes.push(serviceNode(service, loc));
    const [source, target] = incoming ? [t.id, svc] : [svc, t.id];
    this.edges.push({ id: edgeId(source, kind, target), source, target, kind, confidence: conf, layer: t.layer, locations: [loc], ...(reason ? { ambiguityReason: reason } : {}), ...(name.evidence ? { resolvedFrom: name.evidence } : {}) });
  }

  skip(file: string, line: number, reason: string): void {
    this.unresolved.push({ file, line, reason });
  }

  result(filesScanned: number): ExtractResult {
    return { nodes: this.nodes, edges: this.edges, filesScanned, unresolved: this.unresolved };
  }
}

/** `queue:<system>:<name>` target. */
export const queueTarget = (system: string, label: string, name: string): TargetSpec => ({ id: `queue:${system}:${name.trim()}`, label: `${label} ${name}`, kind: "queue", layer: "messaging", owner: system });
