import type { Resolved } from "../ts-shared.js";
import type { ExtractContext } from "../types.js";
import { calleeName, chainCalls, chainTop, emptyResolved, joinPrefix, macroName } from "./rust-ast.js";
import { attributesOf, RustProject, type RsFile, type RsFn } from "./rust-project.js";
import { origins, resolveAll } from "./ruby-rust-values.js";
import { named, type SyntaxNode } from "./sitter.js";

/**
 * Prefixes of axum routers, actix-web scopes / configure functions and Rocket mounts.
 *
 * A router is a value: its prefix is what its own chain declares (`web::scope("/p")`, *local* part) under every
 * place the value flows to (*outer* part): `nest` / `merge` / `service` / `mount` arguments, `let` and assignments,
 * arguments of functions of the scan, function results and their call sites. Functions are told apart by path, so
 * `users::router()` and `orders::router()` do not mix. A router used twice has two prefixes. Uses in tests count
 * only when there are no others.
 *
 * A prefix that depends on code outside the scan carries a note, which makes the route `inferred`: a router
 * function nobody calls, a configure function nobody registers, a handler nobody registers, a router variable nobody
 * uses. A prefix or scope chosen by a branch gives one prefix per value. So does a router that the branches of one `if`
 * or `match` nest under different prefixes (`if v2 { r.nest("/v2", app) } else { r.nest("/v1", app) }`), also with an early
 * `return`; a router two calls nest without a branch between them has both prefixes for certain.
 */

interface Use {
  rs: RsFile;
  node: SyntaxNode;
  test: boolean;
  /** Called through a value whose type is not known: any method of that name may be meant. */
  weak?: boolean;
}
interface Flow {
  r: Resolved;
  /** The value ended in code that is not a router (`axum::serve(l, app)`). */
  end: boolean;
}

const MAX_DEPTH = 40;
const MAX_PREFIXES = 64;
const ROUTER_TYPE = /\b(?:Router|OpenApiRouter|Scope|Route|Rocket|AdHoc|Resource)\b|^impl\b|^_$/;
const PASS_CALLS = /^(?:Ok|Some|Box::new|Box::pin|Arc::new)$/;
const LIST_MACROS = /^(?:routes|openapi_get_routes|services)$/;
const caches = new WeakMap<ExtractContext, RustRoutes>();

const note = (r: Resolved, text: string): Resolved => ({ ...r, notes: [...r.notes, text] });
const weight = (r: Resolved) => r.notes.length + r.problems.length;

/** One prefix per text, the most certain one. */
function dedupe<T extends { r: Resolved }>(all: T[]): T[] {
  const out = new Map<string, T>();
  for (const p of all) {
    const old = out.get(p.r.text);
    if (old ? weight(p.r) < weight(old.r) : out.size < MAX_PREFIXES) out.set(p.r.text, p);
  }
  return [...out.values()];
}

/** Branches around a node inside its function: `if` / `match` -> the arm it is in. Code after `if c { return x; }` is its else. */
function armsOf(rs: RsFile, n: SyntaxNode): Map<string, string> {
  const out = new Map<string, string>();
  const key = (c: SyntaxNode) => `${rs.abs}:${c.startIndex}`;
  const inner = (s: SyntaxNode) => (s.type === "expression_statement" ? (named(s)[0] ?? s) : s);
  for (let q = n, p = n.parent; p && q.type !== "function_item"; q = p, p = p.parent) {
    if (p.type === "if_expression") {
      if (p.childForFieldName("consequence")?.id === q.id) out.set(key(p), "then");
      else if (p.childForFieldName("alternative")?.id === q.id) out.set(key(p), "else");
    } else if (p.type === "match_arm" && p.parent?.parent && p.childForFieldName("value")?.id === q.id) out.set(key(p.parent.parent), String(p.startIndex));
    else if (p.type === "block") {
      for (const s of named(p)) {
        if (s.startIndex >= q.startIndex) break;
        const c = inner(s);
        const last = c.type === "if_expression" && !c.childForFieldName("alternative") ? named(c.childForFieldName("consequence")).pop() : undefined;
        if (last && inner(last).type === "return_expression") out.set(key(c), "else");
      }
    }
  }
  return out;
}

/** Flows of all uses of one router; of a variable, the uses that mount it hide the others outside their branches. A prefix that another branch of the same condition does not give is a guess. */
function together(uses: { rs: RsFile; node: SyntaxNode; flows: Flow[] }[], variable = false): Flow[] {
  const all = uses.map((u) => ({ flows: u.flows, arms: uses.length > 1 ? armsOf(u.rs, u.node) : new Map<string, string>() }));
  const mounted = all.some((u) => u.flows.some((f) => !f.end));
  return all.flatMap((u) => {
    /** Prefixes per other branch of the conditions around this use. */
    const others = [...u.arms].flatMap(([c, arm]) => {
      const byArm = new Map<string, { texts: Set<string>; mounted: boolean }>();
      for (const v of all) {
        const other = v.arms.get(c);
        if (other === undefined || other === arm) continue;
        const o = byArm.get(other) ?? { texts: new Set(), mounted: false };
        for (const f of v.flows) o.texts.add(f.r.text);
        o.mounted ||= v.flows.some((f) => !f.end);
        byArm.set(other, o);
      }
      return [...byArm.values()];
    });
    return u.flows
      .filter((f) => !variable || !f.end || !mounted || others.some((o) => o.mounted))
      .map((f) => (others.some((o) => o.texts.size > 0 && !o.texts.has(f.r.text)) ? { ...f, r: note(f.r, "the router is nested under another prefix in another branch") } : f));
  });
}

const typeOf = (p: SyntaxNode | undefined) => p?.childForFieldName("type")?.text ?? "";
const nameOf = (pattern: SyntaxNode | null | undefined): string | undefined => (pattern?.type === "identifier" ? pattern.text : pattern?.type === "mut_pattern" ? named(pattern).find((c) => c.type === "identifier")?.text : undefined);
const pathOf = (fn: SyntaxNode | null | undefined): string[] | undefined => {
  const f = fn?.type === "generic_function" ? fn.childForFieldName("function") : fn;
  return f?.type === "identifier" || f?.type === "scoped_identifier" ? f.text.replace(/<[^>]*>/g, "").split("::").map((s) => s.trim()) : undefined;
};
/** Method name and receiver of `recv.m(..)`. */
function methodCall(call: SyntaxNode): { name: string; recv: SyntaxNode } | undefined {
  let fn = call.childForFieldName("function");
  if (fn?.type === "generic_function") fn = fn.childForFieldName("function");
  const recv = fn?.type === "field_expression" ? fn.childForFieldName("value") : undefined;
  return recv ? { name: fn!.childForFieldName("field")?.text ?? "", recv } : undefined;
}
const paramsOf = (fn: SyntaxNode) => named(fn.childForFieldName("parameters")).filter((p) => p.type === "parameter");

export class RustRoutes {
  private readonly project: RustProject;
  private readonly calls = new Map<number, Map<string, RsFn[]>>();
  private readonly callUses = new Map<string, Use[]>();
  private readonly refs = new Map<string, Use[]>();
  private readonly visiting = new Set<string>();
  private readonly memo = new Map<string, Flow[]>();
  private cycles = 0;

  static of(ctx: ExtractContext): RustRoutes {
    let r = caches.get(ctx);
    if (!r) caches.set(ctx, (r = new RustRoutes(ctx)));
    return r;
  }

  private constructor(ctx: ExtractContext) {
    this.project = RustProject.of(ctx);
    const names = new Set<string>();
    for (const [name, fns] of this.project.fnsByName) if (fns.some((f) => this.takesPart(f))) names.add(name);
    if (names.size) for (const rs of this.project.files.values()) this.collect(rs, names);
  }

  private takesPart(f: RsFn): boolean {
    const ret = f.node.childForFieldName("return_type")?.text ?? "";
    if (ROUTER_TYPE.test(ret)) return true;
    if (paramsOf(f.node).some((p) => /\b(?:ServiceConfig|Router|OpenApiRouter|Scope)\b/.test(typeOf(p)))) return true;
    return attributesOf(f.node).some((a) => /^(?:\w+::)*(?:get|post|put|patch|delete|head|options|trace|connect|route)\s*\(/.test(a.text));
  }

  private static id(rs: RsFile, n: SyntaxNode): string {
    return `${rs.abs}:${n.startIndex}:${n.endIndex}`;
  }

  // ---------------------------------------------------------------- who uses a function

  private collect(rs: RsFile, names: Set<string>) {
    const add = (m: Map<string, Use[]>, fn: RsFn, node: SyntaxNode, weak = false) => {
      const k = RustRoutes.id(fn.rs, fn.node);
      const l = m.get(k) ?? [];
      l.push({ rs, node, test: this.project.isTest(rs, node), ...(weak ? { weak } : {}) });
      m.set(k, l);
    };
    const target = (node: SyntaxNode, segs: string[] | undefined) => {
      if (!segs) return [];
      const alias = segs.length === 1 ? rs.uses.get(segs[0])?.segs : undefined;
      return names.has((alias ?? segs)[(alias ?? segs).length - 1]) ? this.project.functions(rs, node, segs) : [];
    };
    rs.file.walk((n) => {
      if (n.type === "call_expression") {
        const segs = pathOf(n.childForFieldName("function"));
        const m = segs ? undefined : methodCall(n);
        let fns = target(n, segs);
        let weak = false;
        if (m && names.has(m.name)) {
          if (m.recv.type === "self") fns = this.project.functions(rs, n, ["Self", m.name]);
          if (!fns.length) {
            fns = (this.project.fnsByName.get(m.name) ?? []).filter((f) => f.hasSelf && f.rs.mods[0] === rs.mods[0] && ROUTER_TYPE.test(f.node.childForFieldName("return_type")?.text ?? ""));
            weak = fns.length > 1;
          }
        }
        for (const fn of fns) add(this.callUses, fn, n, weak);
        if (fns.length) {
          const byId = this.calls.get(n.startIndex) ?? new Map<string, RsFn[]>();
          byId.set(RustRoutes.id(rs, n), fns);
          this.calls.set(n.startIndex, byId);
        }
        if (m && (m.name === "service" || m.name === "configure")) {
          const visit = (a: SyntaxNode) => {
            if (a.type === "tuple_expression") return named(a).forEach(visit);
            for (const fn of target(a, pathOf(a))) add(this.refs, fn, a);
          };
          named(n.childForFieldName("arguments")).forEach(visit);
        }
      } else if (n.type === "macro_invocation" && LIST_MACROS.test(macroName(n)?.text.split("::").pop() ?? "")) {
        const body = named(n).filter((c) => c.type === "token_tree").pop()?.text.slice(1, -1) ?? "";
        for (const p of body.replace(/\/\/.*$/gm, "").split(",")) {
          const segs = p.trim().split(/\s*::\s*/);
          if (segs.every((s) => /^\w+$/.test(s))) for (const fn of target(n, segs)) add(this.refs, fn, n);
        }
      }
    });
  }

  private targets(rs: RsFile, call: SyntaxNode): RsFn[] {
    return this.calls.get(call.startIndex)?.get(RustRoutes.id(rs, call)) ?? [];
  }

  private static live(uses: Use[] | undefined): Use[] {
    const real = (uses ?? []).filter((u) => !u.test);
    return real.length ? real : (uses ?? []);
  }

  private static weakly(u: Use, r: Resolved, fn: SyntaxNode): Resolved {
    return u.weak ? note(r, `${fn.childForFieldName("name")?.text}() is called through a value whose type is not known`) : r;
  }

  // ---------------------------------------------------------------- public

  isTest(abs: string, n: SyntaxNode): boolean {
    const rs = this.project.files.get(abs);
    return !!rs && this.project.isTest(rs, n);
  }

  /** Prefixes under which the routes added by the chain around call `n` are served. */
  ofChain(abs: string, n: SyntaxNode): Resolved[] {
    const rs = this.project.files.get(abs);
    if (!rs) return [emptyResolved()];
    return this.certain(this.chain(rs, chainTop(n), 0));
  }

  /** Prefixes of a handler function with a route attribute, from where it is registered. */
  ofHandler(abs: string, fn: SyntaxNode): Resolved[] {
    const rs = this.project.files.get(abs);
    if (!rs) return [emptyResolved()];
    const uses = RustRoutes.live(this.refs.get(RustRoutes.id(rs, fn)));
    if (!uses.length) return [note(emptyResolved(), `handler ${fn.childForFieldName("name")?.text} is not registered in the scan; mount prefix unknown`)];
    return this.certain(together(uses.map((u) => ({ rs: u.rs, node: u.node, flows: this.outer(u.rs, u.node, 0) }))));
  }

  private certain(flows: Flow[]): Resolved[] {
    const out = dedupe(flows).map((f) => f.r);
    return out.length ? out : [note(emptyResolved(), "the router is built recursively; mount prefix unknown")];
  }

  // ---------------------------------------------------------------- outer part: where a value goes

  /** Prefixes of a router chain: local part of its base under each place the chain's value goes. */
  private chain(rs: RsFile, top: SyntaxNode, depth: number): Flow[] {
    const locals = this.locals(rs, chainCalls(top).bottom, depth);
    return dedupe(this.outer(rs, top, depth).flatMap((o) => locals.map((l) => ({ r: joinPrefix(o.r, l), end: o.end }))));
  }

  private outer(rs: RsFile, top: SyntaxNode, depth: number): Flow[] {
    if (depth > MAX_DEPTH) return [{ r: note(emptyResolved(), "router nesting too deep to follow"), end: true }];
    const k = RustRoutes.id(rs, top);
    const known = this.memo.get(k);
    if (known) return known;
    if (this.visiting.has(k)) {
      this.cycles++;
      return [];
    }
    this.visiting.add(k);
    const before = this.cycles;
    const out = dedupe(this.follow(rs, top, depth + 1));
    this.visiting.delete(k);
    if (this.cycles === before) this.memo.set(k, out); // inside a cycle the result is partial
    return out;
  }

  private follow(rs: RsFile, top: SyntaxNode, depth: number): Flow[] {
    const end: Flow[] = [{ r: emptyResolved(), end: true }];
    const mounted = (fs: Flow[], seg?: Resolved): Flow[] => fs.map((f) => ({ r: seg ? joinPrefix(f.r, seg) : f.r, end: false }));
    const p = top.parent;
    if (!p) return end;
    switch (p.type) {
      case "arguments": {
        const call = p.parent;
        if (call?.type !== "call_expression") return end;
        const args = named(p);
        const at = args.findIndex((a) => a.id === top.id);
        const m = methodCall(call);
        if (m) {
          const container = () => this.chain(rs, chainTop(call), depth);
          if (/^(?:nest|nest_service|mount)$/.test(m.name) && at === 1) return resolveAll(rs.file, [args[0]], () => rs.file.resolve(args[0])).flatMap((r) => mounted(container(), r));
          if (/^(?:merge|service|default_service|fallback_service|configure)$/.test(m.name) && at === 0) return mounted(container());
        }
        if (PASS_CALLS.test(call.childForFieldName("function")?.text ?? "")) return this.outer(rs, chainTop(call), depth);
        const flows = this.targets(rs, call).flatMap((fn) => {
          const params = named(fn.node.childForFieldName("parameters"));
          const param = params[at + (fn.hasSelf && m ? 1 : 0)];
          const name = nameOf(param?.childForFieldName("pattern"));
          const body = fn.node.childForFieldName("body");
          return name && body ? this.variable(fn.rs, body, name, body.startIndex, undefined, depth) : [];
        });
        return flows.length ? flows : end;
      }
      case "closure_expression":
      case "tuple_expression":
      case "array_expression":
      case "async_block":
      case "unsafe_block":
      case "match_expression":
      case "if_expression":
      case "else_clause":
      case "match_block":
      case "match_arm":
      case "reference_expression":
        return this.outer(rs, p.type === "match_expression" || p.type === "array_expression" || p.type === "if_expression" ? chainTop(p) : p, depth);
      case "let_declaration": {
        const name = nameOf(p.childForFieldName("pattern"));
        const block = p.parent;
        const flows = name && block ? this.variable(rs, block, name, p.endIndex, block, depth) : end;
        // `&app` and macro arguments are uses this walk does not follow
        if (flows.length || !block || new RegExp(String.raw`\b${name}\b`).test(rs.file.source.slice(p.endIndex, block.endIndex))) return this.orEnd(flows);
        return [{ r: note(emptyResolved(), `router ${name} is not used in the scan; mount prefix unknown`), end: true }];
      }
      case "assignment_expression": {
        const left = p.childForFieldName("left");
        const decl = left?.type === "identifier" && p.childForFieldName("right")?.id === top.id ? this.scopeOf(p, left.text) : undefined;
        return decl ? this.orEnd(this.variable(rs, decl, left!.text, p.endIndex, decl, depth)) : end;
      }
      case "for_expression": {
        const name = nameOf(p.childForFieldName("pattern"));
        const body = p.childForFieldName("body");
        return name && body && p.childForFieldName("value")?.id === top.id ? this.orEnd(this.variable(rs, body, name, body.startIndex, undefined, depth)) : end;
      }
      case "expression_statement":
        // a trailing `if` / `match` without `;` is the value of its block
        if (p.text.endsWith(";") || p.parent?.type !== "block") return end;
        return this.isTail(p.parent, p) ? this.blockValue(rs, p.parent, depth) : end;
      case "block":
        return this.isTail(p, top) ? this.blockValue(rs, p, depth) : end;
      case "return_expression":
        for (let q: SyntaxNode | null = p.parent; q; q = q.parent) {
          if (q.type === "closure_expression") return this.outer(rs, q, depth);
          if (q.type === "function_item") return this.result(rs, q, depth);
        }
        return end;
      default:
        return end;
    }
  }

  private orEnd(fs: Flow[]): Flow[] {
    return fs.length ? fs : [{ r: emptyResolved(), end: true }];
  }

  private isTail(block: SyntaxNode, n: SyntaxNode): boolean {
    const kids = named(block);
    return kids[kids.length - 1]?.id === n.id;
  }

  private blockValue(rs: RsFile, block: SyntaxNode, depth: number): Flow[] {
    return block.parent?.type === "function_item" ? this.result(rs, block.parent, depth) : this.outer(rs, chainTop(block), depth);
  }

  /** A function's result goes to its call sites. */
  private result(rs: RsFile, fn: SyntaxNode, depth: number): Flow[] {
    const uses = RustRoutes.live(this.callUses.get(RustRoutes.id(rs, fn)));
    if (uses.length) return together(uses.map((u) => ({ rs: u.rs, node: u.node, flows: this.outer(u.rs, chainTop(u.node), depth).map((f) => ({ ...f, r: RustRoutes.weakly(u, f.r, fn) })) })));
    const name = fn.childForFieldName("name")?.text ?? "";
    const entry = name === "main" || attributesOf(fn).some((a) => /^(?:launch|main|\w+(?:::\w+)*::(?:main|launch|test))\b/.test(a.text)) || !fn.childForFieldName("return_type");
    return [{ r: entry ? emptyResolved() : note(emptyResolved(), `router function ${name} is never called in the scan; mount prefix unknown`), end: true }];
  }

  /** Block declaring `name` around a node, else the body of its function. */
  private scopeOf(at: SyntaxNode, name: string): SyntaxNode | undefined {
    for (let p = at.parent; p; p = p.parent) {
      if (p.type === "block" && named(p).some((s) => s.type === "let_declaration" && nameOf(s.childForFieldName("pattern")) === name)) return p;
      if (p.type === "function_item") return p.childForFieldName("body") ?? undefined;
    }
    return undefined;
  }

  /** Where the value held by variable `name` goes after `from`, until the name is bound again in `block`. */
  private variable(rs: RsFile, scope: SyntaxNode, name: string, from: number, block: SyntaxNode | undefined, depth: number): Flow[] {
    let until = scope.endIndex;
    for (const s of named(block ?? scope)) {
      if (s.startIndex < from) continue;
      const a = s.type === "expression_statement" ? named(s)[0] : undefined;
      if (s.type === "let_declaration" ? nameOf(s.childForFieldName("pattern")) === name : a?.type === "assignment_expression" && a.childForFieldName("left")?.text === name) {
        until = s.endIndex;
        break;
      }
    }
    const out: { rs: RsFile; node: SyntaxNode; flows: Flow[] }[] = [];
    rs.file.walk((n) => {
      if (n.type === "token_tree") return false;
      if (n.endIndex <= from || n.startIndex >= until) return n.endIndex > from && n.startIndex < until;
      if (n.type === "closure_expression" && named(n.childForFieldName("parameters")).some((q) => nameOf(q.type === "parameter" ? q.childForFieldName("pattern") : q) === name)) return false;
      if (n.type === "block" && n.parent?.type === "for_expression" && n.id !== scope.id && nameOf(n.parent.childForFieldName("pattern")) === name) return false;
      if (n.type !== "identifier" || n.text !== name) return;
      const par = n.parent;
      if (!par || par.type === "scoped_identifier" || par.type === "reference_expression") return;
      if (par.type === "let_declaration" && par.childForFieldName("pattern")?.id === n.id) return;
      if (par.type === "assignment_expression" && par.childForFieldName("left")?.id === n.id) return;
      out.push({ rs, node: n, flows: this.outer(rs, chainTop(n), depth) });
    }, scope);
    return together(out, true);
  }

  // ---------------------------------------------------------------- local part: what a chain's base declares

  private locals(rs: RsFile, bottom: SyntaxNode, depth: number): Resolved[] {
    const none = [emptyResolved()];
    if (depth > MAX_DEPTH) return none;
    if (bottom.type === "call_expression") {
      const nm = calleeName(bottom);
      const segs = pathOf(bottom.childForFieldName("function")) ?? [];
      const isWeb = segs.length > 1 ? segs[segs.length - 2] === "web" : rs.uses.get(segs[0])?.segs.includes("actix_web");
      if ((nm === "scope" || nm === "resource") && isWeb) {
        const a = named(bottom.childForFieldName("arguments"))[0];
        return a ? resolveAll(rs.file, [a], () => rs.file.resolve(a)) : none;
      }
      const fns = this.targets(rs, bottom);
      const all = fns.flatMap((fn) => this.returned(fn).flatMap((e) => this.locals(fn.rs, chainCalls(e).bottom, depth + 4)));
      return all.length ? dedupe(all.map((r) => ({ r }))).map((x) => x.r) : none;
    }
    if (bottom.type !== "identifier") return none;
    const found = this.binding(bottom);
    if (!found) return none;
    if (found.init) {
      const from = origins(rs.file, bottom).filter((o) => o.node.id !== bottom.id);
      if (!from.length) return this.locals(rs, chainCalls(found.init).bottom, depth + 1);
      const all = dedupe(from.flatMap((o) => this.locals(rs, chainCalls(o.node).bottom, depth + 1)).map((r) => ({ r }))).map((x) => x.r);
      return all.length > 1 && from[0].note ? all.map((r) => note(r, from[0].note!)) : all;
    }
    if (found.closure) {
      const call = found.closure.parent?.parent;
      return call?.type === "call_expression" && methodCall(call)?.name === "configure" ? this.chain(rs, chainTop(call), depth + 1).map((f) => f.r) : none;
    }
    if (found.fn) return this.parameter(rs, found.fn, found.index!, depth);
    return none;
  }

  /** Values a function returns. */
  private returned(fn: RsFn): SyntaxNode[] {
    const body = fn.node.childForFieldName("body");
    const out: SyntaxNode[] = [];
    const strip = (e: SyntaxNode): SyntaxNode => {
      const u = fn.rs.file.unwrap(e);
      const a = u.type === "call_expression" && PASS_CALLS.test(u.childForFieldName("function")?.text ?? "") ? named(u.childForFieldName("arguments"))[0] : undefined;
      return a ? strip(a) : u;
    };
    const last = named(body).pop();
    if (last && last.type !== "expression_statement") out.push(strip(last));
    for (const r of body ? fn.rs.file.nodesOfType("return_expression", body) : []) if (named(r)[0]) out.push(strip(named(r)[0]));
    return out;
  }

  /** Declaration of the variable an identifier reads. */
  private binding(id: SyntaxNode): { init?: SyntaxNode; closure?: SyntaxNode; fn?: SyntaxNode; index?: number } | undefined {
    for (let p = id.parent; p; p = p.parent) {
      if (p.type === "block") {
        const lets = named(p).filter((s) => s.type === "let_declaration" && s.endIndex <= id.startIndex && nameOf(s.childForFieldName("pattern")) === id.text);
        const init = lets[lets.length - 1]?.childForFieldName("value");
        if (init) return { init };
      } else if (p.type === "closure_expression") {
        if (named(p.childForFieldName("parameters")).some((q) => nameOf(q.type === "parameter" ? q.childForFieldName("pattern") : q) === id.text)) return { closure: p };
      } else if (p.type === "function_item") {
        const index = named(p.childForFieldName("parameters")).findIndex((q) => nameOf(q.childForFieldName("pattern")) === id.text);
        return index >= 0 ? { fn: p, index } : undefined;
      }
    }
    return undefined;
  }

  /** Prefix a parameter arrives with: `cfg: &mut ServiceConfig` from its registrations, `scope: Scope` from the arguments. */
  private parameter(rs: RsFile, fn: SyntaxNode, index: number, depth: number): Resolved[] {
    const type = typeOf(named(fn.childForFieldName("parameters"))[index]);
    const config = /\bServiceConfig\b/.test(type);
    if (!config && !/\bScope\b/.test(type)) return [emptyResolved()];
    const id = RustRoutes.id(rs, fn);
    const k = `param ${id}#${index}`;
    if (this.visiting.has(k)) {
      this.cycles++;
      return [];
    }
    this.visiting.add(k);
    const hasSelf = named(fn.childForFieldName("parameters"))[0]?.type === "self_parameter";
    const refs = config ? (this.refs.get(id) ?? []) : [];
    const live = RustRoutes.live([...refs, ...(this.callUses.get(id) ?? [])]);
    const out = live.flatMap((u) => {
      if (refs.includes(u)) return this.outer(u.rs, u.node, depth + 1).map((f) => f.r);
      const arg = named(u.node.childForFieldName("arguments"))[index - (hasSelf && methodCall(u.node) ? 1 : 0)];
      return arg ? this.locals(u.rs, chainCalls(u.rs.file.unwrap(arg)).bottom, depth + 1).map((r) => RustRoutes.weakly(u, r, fn)) : [];
    });
    this.visiting.delete(k);
    if (live.length) return dedupe(out.map((r) => ({ r }))).map((x) => x.r);
    return [note(emptyResolved(), `${config ? "configure " : ""}function ${fn.childForFieldName("name")?.text} is not used in the scan; mount prefix unknown`)];
  }
}
