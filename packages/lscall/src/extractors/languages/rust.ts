import type { Resolved } from "../ts-shared.js";
import type { ExtractContext } from "../types.js";
import { lookupProtoService } from "./proto-index.js";
import { registerLanguage } from "./registry.js";
import { toHttpTarget } from "./semantic.js";
import { loadGrammar, named, SitterFile, treeSitter, type SitterHooks, type SyntaxNode } from "./sitter.js";
import type { LangBindingFact, LangCallFact, LangFileFacts, ProducerFact, RouteFact } from "./index.js";

/**
 * Rust language pack. tree-sitter grammar "rust" (tree-sitter-wasms), language id `rs`.
 *
 * Generic facts (for the YAML rule packs, `languages: [rs]`, see rules/rust.yaml):
 *   - imports: `use a::b::{C, d as e}` -> one fact per introduced name; `module` = the CRATE
 *     (`aws_sdk_s3`, `sqlx`, `reqwest`; `-` normalised to `_`), `importedName` = the rest of the path
 *     (`Client`, `types::Foo`), `local` = the name in scope. `crate::` / `self::` / `super::` paths are
 *     local code (module `crate`).
 *   - calls rooted at an import or at a crate path have the path after the crate as calleePath:
 *     `sqlx::query(..)` -> ["query"], `use aws_sdk_s3::Client; Client::new(..)` -> ["Client","new"].
 *     Macros are calls too (`sqlx::query!("..", id)` -> ["query"]): their token tree is re-parsed as
 *     an argument list, so `format!`/`query!` arguments are real ArgViews.
 *   - bindings (function-scoped, document order):
 *       `let x = crate::T::f(..)` / `T::f(..)`      origin factory (ctorName = last capitalised path segment, e.g. Client)
 *       `let y = x.m(..)`                         origin derived (inherits x)
 *       `let y = x` / `x.clone()`                  origin alias / derived
 *       `let x: T = ..`, params `x: &T` / `Arc<T>` / `State(x): State<T>`, struct fields `f: T`
 *                                                 origin inject (ctorName = T; Arc/Rc/Box/Option/Mutex/RwLock/
 *                                                 web::Data/State/Extension wrappers peeled). Fields are reached
 *                                                 as `self.f.m()` (root `self.f`).
 *   - chained builder calls (`client.put_object().bucket("b").send()`) are one call fact per call, all
 *     sharing the chain's start location, so rules use chain arguments (`arg0@bucket`).
 *   - string resolution adds (SitterHooks.resolve): `format!` (`{}`, `{0}`, `{name}`, inline `{x}`, specs),
 *     `concat!`, identity calls (`.to_string()`, `.unwrap()`, `.expect()`, `.into()`, `String::from`, ...),
 *     `.unwrap_or(d)` / `.unwrap_or_else(|| d)` fallbacks, `env::var("X")` / `std::env::var` / `dotenvy::var`
 *     through ctx.config (sitter.ts).
 *
 * Semantic facts:
 *   routes   axum: `Router::new().route("/p", get(h).post(h2))` (also `routing::get`, `on(MethodFilter::X, h)`,
 *            `any`, `*_service`), `.nest("/api", sub)`, `.merge(sub)`, `/:id` and `/{id}` (0.8) params,
 *            `/*rest` and `/{*rest}` wildcards. actix-web: `#[get("/p")]` / `#[route("/p", method = "GET")]`
 *            handlers registered with `.service(h)`, `web::resource("/p").route(web::get().to(h))` / `.to(h)`,
 *            `.route("/p", web::post().to(h))`, `web::scope("/api")`, `.configure(f)` (`cfg.service(..)`).
 *            Rocket: `#[get("/p/<id>")]` + `.mount("/base", routes![h])`.
 *            Prefixes are found by following where a router value flows (nest/merge/service/mount
 *            arguments, `let` bindings, function return values and their call sites) across the files of
 *            the same service; an unregistered router gets no prefix.
 *   httpCalls reqwest: `reqwest::get(url)` / `reqwest::blocking::get`, `client.get|post|put|patch|delete|head(url)`,
 *            `client.request(Method::X, url)` on any reqwest-derived value.
 *   kafka    rdkafka: `FutureRecord::to("t")` / `BaseRecord::to("t")` publish, `consumer.subscribe(&["a", "b"])` consumes.
 *   rabbitmq lapin: `channel.basic_publish("exchange", "key", ..)` publishes `queue:rabbitmq:<exchange>`
 *            (default exchange "" -> `<key>`), `channel.basic_consume("queue", ..)` consumes `queue:rabbitmq:<queue>`.
 *   gRPC     tonic: `impl foo_server::Foo for X { async fn get_order(..) }` -> one rpcServer per implemented
 *            method (snake_case matched to the proto rpc name; all proto rpcs when none match);
 *            `FooServer::new(x)` without an impl in the service -> all rpcs of the proto.
 *            `let c = FooClient::connect(..)` / `FooClient::new(ch)` (or a param/field typed `FooClient<_>`)
 *            then `c.get_order(req)` -> rpcCall `grpc:<pkg.Foo>/GetOrder`. The proto index
 *            (./proto-index.ts) gives the package; without a proto, `tonic::include_proto!("pkg")` does.
 *
 * Known gaps: prefixes do not flow through generic helper functions taking a router parameter (only
 * actix `.configure(f)` is followed); `let scope = web::scope("/p")` used later as a chain base loses its
 * prefix; diesel's typed query DSL is not modelled; warp filters are not modelled.
 */

// ------------------------------------------------------------------ parser for macro token trees

const TS = await treeSitter();
const RUST = await loadGrammar("rust");
const macroParser = new TS.Parser();
macroParser.setLanguage(RUST);

interface MacroArgs {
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
const macroName = (mac: SyntaxNode) => mac.childForFieldName("macro") ?? named(mac)[0];

// ------------------------------------------------------------------ resolution hooks

const IDENTITY = new Set(["unwrap", "expect", "to_string", "to_owned", "clone", "into", "as_str", "as_ref", "borrow", "unwrap_or_default", "as_deref", "trim", "to_lowercase"]);
const FALLBACK = new Set(["unwrap_or", "unwrap_or_else", "or", "or_else"]);
const emptyResolved = (): Resolved => ({ text: "", notes: [], problems: [], evidence: [] });

function mergeInto(out: Resolved, r: Resolved) {
  out.text += r.text;
  out.notes.push(...r.notes);
  out.problems.push(...r.problems);
  out.evidence!.push(...(r.evidence ?? []));
}

const hooks: SitterHooks = {
  resolve(f, node, depth) {
    const n = f.unwrap(node);
    if (n.type === "macro_invocation") {
      const name = macroName(n)?.text.split("::").pop() ?? "";
      const { args, kwargs } = macroArgs(f, n);
      if (name === "format" || name === "format_args") {
        const fmt = args[0] ? f.stringLiteral(args[0]) : undefined;
        if (fmt === undefined) return undefined;
        return rustFormat(f, fmt, args.slice(1), kwargs, depth);
      }
      if (name === "concat") {
        const out = emptyResolved();
        for (const a of args) mergeInto(out, f.resolve(a, depth + 1));
        return out;
      }
      return undefined;
    }
    if (n.type === "closure_expression") {
      const body = n.childForFieldName("body");
      return body ? f.resolve(body, depth + 1) : undefined;
    }
    if (n.type === "block" && named(n).length === 1) return f.resolve(named(n)[0], depth + 1);
    if (n.type !== "call_expression") return undefined;
    const fn = n.childForFieldName("function");
    const args = named(n.childForFieldName("arguments"));
    if (fn?.type === "field_expression") {
      const m = fn.childForFieldName("field")?.text ?? "";
      const recv = fn.childForFieldName("value");
      if (!recv) return undefined;
      if (IDENTITY.has(m)) return f.resolve(recv, depth + 1);
      if (FALLBACK.has(m) && args[0]) {
        const r = f.resolve(recv, depth + 1);
        if (r.problems.length === 0) return r;
        const d = f.resolve(args[0], depth + 1);
        if (d.problems.length === 0) {
          d.notes.push("fallback default used");
          return d;
        }
        return r;
      }
      return undefined;
    }
    if (fn && /^(?:String::from|String::from_str|str::to_string|Url::parse|Uri::from_static|Cow::from)$/.test(fn.text) && args.length === 1) return f.resolve(args[0], depth + 1);
    return undefined;
  },
};

/** Rust `format!` semantics: `{}` / `{0}` / `{name}` (named arg or captured identifier) with any `:spec`; `{{`/`}}` escapes. */
function rustFormat(f: SitterFile, fmt: string, args: SyntaxNode[], kwargs: [string, SyntaxNode][], depth: number): Resolved {
  const out = emptyResolved();
  const s = fmt.replace(/\{\{/g, "\u0001").replace(/\}\}/g, "\u0002");
  let auto = 0;
  let last = 0;
  const re = /\{([^{}:]*)(?::[^{}]*)?\}/g;
  for (let m: RegExpExecArray | null; (m = re.exec(s)); ) {
    out.text += s.slice(last, m.index).replace(/\u0001/g, "{").replace(/\u0002/g, "}");
    last = m.index + m[0].length;
    const key = m[1].trim();
    let a: SyntaxNode | undefined;
    if (key === "") a = args[auto++];
    else if (/^\d+$/.test(key)) a = args[Number(key)];
    else a = kwargs.find(([k]) => k === key)?.[1];
    if (a) {
      mergeInto(out, f.resolve(a, depth + 1));
      continue;
    }
    if (key && /^[A-Za-z_]\w*$/.test(key)) {
      // inline captured identifier (Rust 2021): resolve as a same-file constant
      const init = f.constNode(key);
      if (init) {
        const r = f.resolve(init, depth + 1);
        r.notes.unshift(`const ${key}`);
        mergeInto(out, r);
        continue;
      }
      out.text += "${" + key + "}";
      out.problems.push(`identifier ${key} is not a resolvable const`);
      continue;
    }
    out.text += "${param}";
    out.problems.push("missing format argument");
  }
  out.text += s.slice(last).replace(/\u0001/g, "{").replace(/\u0002/g, "}");
  return out;
}

// ------------------------------------------------------------------ helpers

const crateName = (s: string) => s.replace(/-/g, "_");
const isCap = (s: string) => /^[A-Z]/.test(s);
const LOCAL_ROOTS = new Set(["crate", "self", "super", "Self"]);
const NOT_CRATE = new Set(["std", "core", "alloc"]);
const WRAPPERS = new Set(["Arc", "Rc", "Box", "Option", "Mutex", "RwLock", "RefCell", "Cell", "Data", "State", "Extension", "Json"]);
const HTTP_VERBS: Record<string, string> = { get: "GET", post: "POST", put: "PUT", patch: "PATCH", delete: "DELETE", head: "HEAD", options: "OPTIONS", trace: "TRACE", connect: "CONNECT" };

/** rpc name -> tonic's snake_case method name (heck semantics). */
export function snakeCase(s: string): string {
  return s
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase();
}
const pascalCase = (s: string) => s.split("_").filter(Boolean).map((w) => w[0].toUpperCase() + w.slice(1)).join("");

function joinPrefix(a: Resolved, b: Resolved): Resolved {
  const at = a.text.replace(/\/+$/, "");
  const bt = b.text;
  const text = !at ? bt : !bt || bt === "/" ? at || "/" : at + (bt.startsWith("/") ? "" : "/") + bt;
  return { text, notes: [...a.notes, ...b.notes], problems: [...a.problems, ...b.problems], evidence: [...(a.evidence ?? []), ...(b.evidence ?? [])] };
}

/** Route template -> `{x}` params: axum `:id` / `*rest` / `{*rest}`, Rocket `<id>` / `<path..>`, query part dropped. */
function routeTemplate(p: string): string {
  return p
    .replace(/\?.*$/, "")
    .replace(/<([A-Za-z_]\w*)(?:\.\.)?>/g, "{$1}")
    .replace(/\{\*([A-Za-z_]\w*)\}/g, "{$1}")
    .replace(/\/\*([A-Za-z_]\w*)/g, "/{$1}");
}

/** Climb a method chain: the outermost call whose receiver chain contains `n` (through `?`, `.await`, parens). */
function chainTop(n: SyntaxNode): SyntaxNode {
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
function chainCalls(top: SyntaxNode): { bottom: SyntaxNode; calls: { name: string; args: SyntaxNode[]; node: SyntaxNode }[] } {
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
function calleeName(call: SyntaxNode): string | undefined {
  if (call.type !== "call_expression") return undefined;
  let fn = call.childForFieldName("function");
  if (fn?.type === "generic_function") fn = fn.childForFieldName("function");
  if (!fn) return undefined;
  if (fn.type === "identifier") return fn.text;
  if (fn.type === "scoped_identifier") return fn.childForFieldName("name")?.text;
  return undefined;
}

function enclosingFn(n: SyntaxNode): SyntaxNode | undefined {
  for (let p = n.parent; p; p = p.parent) if (p.type === "function_item") return p;
  return undefined;
}

// ------------------------------------------------------------------ per-service index (cross-file routing)

interface Use {
  file: SitterFile;
  kind: "call" | "service" | "configure" | "routes";
  node: SyntaxNode;
}
interface ServiceIndex {
  files: Map<string, SitterFile>;
  fns: Map<string, { file: SitterFile; node: SyntaxNode }[]>;
  uses: Map<string, Use[]>;
  /** trait short names implemented as `impl x_server::Short for T` in the service. */
  grpcImpls: Set<string>;
  includeProto: string[];
}
const indexCache = new WeakMap<ExtractContext, Map<string, ServiceIndex>>();

function serviceIndex(ctx: ExtractContext, service: string): ServiceIndex {
  let byService = indexCache.get(ctx);
  if (!byService) indexCache.set(ctx, (byService = new Map()));
  const hit = byService.get(service);
  if (hit) return hit;
  const idx: ServiceIndex = { files: new Map(), fns: new Map(), uses: new Map(), grpcImpls: new Set(), includeProto: [] };
  byService.set(service, idx);
  const push = <T>(m: Map<string, T[]>, k: string, v: T) => {
    const l = m.get(k) ?? [];
    l.push(v);
    m.set(k, l);
  };
  for (const abs of ctx.files) {
    if (!abs.endsWith(".rs") || ctx.serviceOf(abs) !== service) continue;
    let src: string;
    try {
      src = ctx.readText(abs);
    } catch {
      continue;
    }
    const tree = macroParser.parse(src);
    if (!tree) continue;
    const file = new SitterFile(ctx, abs, ctx.relPath(abs), src, "rs", tree, hooks);
    idx.files.set(abs, file);
    file.walk((n) => {
      if (n.type === "function_item") {
        const nm = n.childForFieldName("name")?.text;
        if (nm) push(idx.fns, nm, { file, node: n });
      } else if (n.type === "call_expression") {
        const nm = calleeName(n);
        if (nm) push(idx.uses, nm, { file, kind: "call", node: n });
        const fn = n.childForFieldName("function");
        const m = fn?.type === "field_expression" ? fn.childForFieldName("field")?.text : undefined;
        if (m === "service" || m === "configure") {
          const a = named(n.childForFieldName("arguments"))[0];
          const an = a && (a.type === "identifier" ? a.text : a.type === "scoped_identifier" ? a.childForFieldName("name")?.text : undefined);
          if (an) push(idx.uses, an, { file, kind: m, node: n });
        }
      } else if (n.type === "macro_invocation") {
        const nm = macroName(n)?.text.split("::").pop();
        if (nm === "routes") {
          for (const t of named(named(n).filter((c) => c.type === "token_tree").pop())) if (t.type === "identifier") push(idx.uses, t.text, { file, kind: "routes", node: n });
        } else if (nm === "include_proto") {
          const lit = named(named(n).filter((c) => c.type === "token_tree").pop()).find((c) => c.type === "string_literal");
          const pkg = lit ? file.stringLiteral(lit) : undefined;
          if (pkg && !idx.includeProto.includes(pkg)) idx.includeProto.push(pkg);
        }
      } else if (n.type === "impl_item") {
        const tr = n.childForFieldName("trait");
        const segs = tr ? tr.text.replace(/<[\s\S]*$/, "").split("::") : [];
        if (segs.length >= 2 && /_server$/.test(segs[segs.length - 2])) idx.grpcImpls.add(segs[segs.length - 1]);
        else if (segs.length === 1) idx.grpcImpls.add(`?${segs[0]}`); // resolved against imports per file
      }
    });
  }
  idx.includeProto.sort();
  return idx;
}

// ------------------------------------------------------------------ extractor

type Sem = { kind: "grpcClient"; short: string };
interface Entry {
  fact: LangBindingFact;
  sem?: Sem;
}

registerLanguage({
  id: "rs",
  extensions: [".rs"],
  grammar: "rust",
  hooks,
  extractFile({ file, abs, rel, service, ctx }): LangFileFacts {
    const idx = serviceIndex(ctx, service);
    const f = idx.files.get(abs) ?? file;
    return new RustFile(f, ctx, idx).run({
      file: abs, rel, service, language: "rs",
      imports: [], bindings: [], creations: [], calls: [],
      routes: [], httpCalls: [], producers: [], consumers: [], rpcServers: [], rpcCalls: [],
    });
  },
});

const SCOPE_TYPES = new Set(["function_item", "closure_expression", "source_file"]);
function scopeOf(n: SyntaxNode): SyntaxNode {
  let p = n.parent;
  while (p && !SCOPE_TYPES.has(p.type)) p = p.parent;
  return p ?? n.tree.rootNode;
}

class RustFile {
  /** local name -> full path segments (crate first) */
  private imports = new Map<string, string[]>();
  private scopes = new Map<number, Map<string, { at: number; entry: Entry | null }[]>>();
  private fields = new Map<string, Entry | null>();
  private facts!: LangFileFacts;
  private visiting = new Set<string>();

  constructor(
    private readonly f: SitterFile,
    private readonly ctx: ExtractContext,
    private readonly idx: ServiceIndex,
  ) {}

  run(facts: LangFileFacts): LangFileFacts {
    this.facts = facts;
    const f = this.f;
    for (const u of f.nodesOfType("use_declaration")) {
      const arg = u.childForFieldName("argument");
      if (arg) this.useTree(arg, [], u);
    }
    // pass 1: declarations
    f.walk((n) => {
      switch (n.type) {
        case "let_declaration": {
          const p = n.childForFieldName("pattern");
          const id = p?.type === "identifier" ? p : p?.type === "mut_pattern" ? named(p).find((c) => c.type === "identifier") : undefined;
          if (!id) break;
          const v = n.childForFieldName("value");
          const ty = n.childForFieldName("type");
          let e = v ? this.entryFor(id.text, v, n) : undefined;
          if (!e && ty) e = this.typedEntry(id.text, ty);
          this.setScoped(scopeOf(n), id.text, n.endIndex, e ?? null);
          break;
        }
        case "parameter": {
          const ty = n.childForFieldName("type");
          const fn = n.parent?.parent;
          const p = n.childForFieldName("pattern");
          if (!ty || !fn || !p) break;
          let id: SyntaxNode | undefined = p.type === "identifier" ? p : undefined;
          if (!id && (p.type === "tuple_struct_pattern" || p.type === "mut_pattern")) {
            const ids = named(p).filter((c) => c.type === "identifier");
            id = ids[ids.length - 1];
          }
          if (id) this.setScoped(fn, id.text, fn.startIndex, this.typedEntry(id.text, ty) ?? null);
          break;
        }
        case "field_declaration": {
          const nm = n.childForFieldName("name")?.text;
          const ty = n.childForFieldName("type");
          if (!nm || !ty) break;
          const e = this.typedEntry(`self.${nm}`, ty);
          const prev = this.fields.get(nm);
          if (prev === undefined) this.fields.set(nm, e ?? null);
          else if (prev && (!e || e.fact.module !== prev.fact.module || e.fact.ctorName !== prev.fact.ctorName)) this.fields.set(nm, null);
          break;
        }
      }
    });
    // pass 2: calls, macros, attributes, impls
    f.walk((n) => {
      if (n.type === "call_expression") this.onCall(n);
      else if (n.type === "macro_invocation") this.onMacro(n);
      else if (n.type === "function_item") this.onFnAttributes(n);
      else if (n.type === "impl_item") this.onImpl(n);
    });
    return facts;
  }

  // ---------------------------------------------------------------- imports & paths

  private useTree(n: SyntaxNode, prefix: string[], decl: SyntaxNode) {
    const add = (segs: string[], local: string | undefined) => {
      const s = segs.filter((x) => x !== "" && x !== "self");
      if (!s.length) return;
      if (s[0] === "crate" || s[0] === "super") s.splice(0, 1, "crate");
      const module = crateName(s[0]);
      const loc = this.f.loc(decl);
      if (local === undefined) {
        this.facts.imports.push({ module, kind: "namespace", importedName: "*", loc });
        return;
      }
      if (local === "_") return;
      this.facts.imports.push({ module, kind: s.length === 1 ? "namespace" : "named", local, importedName: s.length === 1 ? "*" : s.slice(1).join("::"), loc });
      this.imports.set(local, [module, ...s.slice(1)]);
    };
    const segsOf = (x: SyntaxNode | null) => (x ? x.text.split("::").map((s) => s.trim()) : []);
    switch (n.type) {
      case "identifier":
      case "scoped_identifier":
      case "crate":
      case "super": {
        const segs = [...prefix, ...segsOf(n)];
        add(segs, segs[segs.length - 1]);
        return;
      }
      case "self":
        add(prefix, prefix[prefix.length - 1]);
        return;
      case "use_as_clause": {
        const segs = [...prefix, ...segsOf(n.childForFieldName("path"))];
        add(segs, n.childForFieldName("alias")?.text);
        return;
      }
      case "scoped_use_list": {
        const p = [...prefix, ...segsOf(n.childForFieldName("path"))];
        const list = n.childForFieldName("list");
        for (const c of named(list)) this.useTree(c, p, decl);
        return;
      }
      case "use_list":
        for (const c of named(n)) this.useTree(c, prefix, decl);
        return;
      case "use_wildcard": {
        const inner = named(n)[0];
        add([...prefix, ...segsOf(inner ?? null)], undefined);
        return;
      }
    }
  }

  /** Full path (crate first) of a chain root that is an import or a crate path, else undefined. */
  private importPath(root: string, path: string[], at: SyntaxNode, rooted: boolean): string[] | undefined {
    if (this.lookupValue(root, at)) return undefined;
    const imp = this.imports.get(root);
    if (imp) return [...imp, ...path];
    // `reqwest::get(..)`, `aws_sdk_s3::Client::new(..)`: a lowercase root used as a path is a crate
    if (rooted && /^[a-z_][a-z0-9_]*$/.test(root) && !LOCAL_ROOTS.has(root) && path.length) return [crateName(root), ...path];
    return undefined;
  }

  // ---------------------------------------------------------------- bindings

  private setScoped(scope: SyntaxNode, name: string, at: number, entry: Entry | null) {
    let m = this.scopes.get(scope.id);
    if (!m) this.scopes.set(scope.id, (m = new Map()));
    const list = m.get(name) ?? [];
    list.push({ at, entry });
    m.set(name, list);
    if (entry) this.facts.bindings.push(entry.fact);
  }

  /** Value binding visible at `node` (null entries shadow outer ones). */
  private lookupValue(name: string, node: SyntaxNode): Entry | null | undefined {
    if (name.startsWith("self.")) {
      const e = this.fields.get(name.slice(5));
      return e ?? undefined;
    }
    for (let s: SyntaxNode | null = node; s; s = s.parent) {
      if (!SCOPE_TYPES.has(s.type)) continue;
      const list = this.scopes.get(s.id)?.get(name);
      if (!list) continue;
      let best: { at: number; entry: Entry | null } | undefined;
      for (const x of list) if (x.at <= node.startIndex && (!best || x.at >= best.at)) best = x;
      if (best) return best.entry;
    }
    return undefined;
  }

  /** Binding entry for a chain (root + path) at `node`: value binding, field, import or crate path. */
  private resolveRoot(root: string, path: string[], node: SyntaxNode, scopedRoot: boolean): { entry: Entry; root: string; path: string[] } | undefined {
    const v = this.lookupValue(root, node);
    if (v) return { entry: v, root, path };
    if (v === null) return undefined;
    // `state.http.get(..)` where `state` is unbound and `http` is a typed struct field
    if (path.length >= 2 && !this.imports.has(root)) {
      const fe = this.fields.get(path[0]);
      if (fe) return { entry: { fact: { ...fe.fact, name: `${root}.${path[0]}` }, sem: fe.sem }, root: `${root}.${path[0]}`, path: path.slice(1) };
    }
    const full = this.importPath(root, path, node, scopedRoot);
    if (!full) return undefined;
    const module = full[0];
    return { entry: { fact: { name: root, module, importedName: this.imports.get(root)?.slice(1).join("::") || "*", ctorArgs: [], origin: "import" } }, root, path: full.slice(1) };
  }

  private typedEntry(name: string, type: SyntaxNode): Entry | undefined {
    let t: SyntaxNode | null = type;
    for (let i = 0; t && i < 10; i++) {
      if (t.type === "reference_type" || t.type === "pointer_type") t = t.childForFieldName("type");
      else if (t.type === "generic_type") {
        const base = t.childForFieldName("type");
        const last = base?.text.split("::").pop() ?? "";
        if (WRAPPERS.has(last)) t = named(t.childForFieldName("type_arguments"))[0] ?? null;
        else {
          t = base;
          break;
        }
      } else break;
    }
    if (!t || (t.type !== "type_identifier" && t.type !== "scoped_type_identifier")) return undefined;
    const segs = t.text.split("::");
    const full = this.importPath(segs[0], segs.slice(1), type, segs.length > 1);
    if (!full || full.length < 2) return undefined;
    const tn = full[full.length - 1];
    const fact: LangBindingFact = { name, module: full[0], importedName: full.slice(1).join("::"), ctorName: tn, ctorArgs: [], origin: "inject" };
    return { fact, sem: this.clientSem(full) };
  }

  /** tonic client stub type in a path (`pb::greeter_client::GreeterClient`). */
  private clientSem(full: string[]): Sem | undefined {
    for (let i = full.length - 1; i >= 1; i--) {
      const m = /^(\w+)Client$/.exec(full[i]);
      if (!m) continue;
      const mod = full[i - 1];
      if (mod === `${snakeCase(m[1])}_client` || lookupProtoService(this.ctx, m[1]).rpcs.size > 0) return { kind: "grpcClient", short: m[1] };
      return undefined;
    }
    return undefined;
  }

  private entryFor(name: string, value: SyntaxNode, stmt: SyntaxNode): Entry | undefined {
    const f = this.f;
    const v = f.unwrap(value);
    if (v.type === "identifier") {
      const src = this.lookupValue(v.text, stmt);
      return src ? { fact: { ...src.fact, name, origin: "alias" }, sem: src.sem } : undefined;
    }
    if (v.type === "struct_expression") {
      const segs = (v.childForFieldName("name")?.text ?? "").replace(/<[\s\S]*$/, "").split("::");
      const full = this.importPath(segs[0], segs.slice(1), stmt, segs.length > 1);
      if (!full || full.length < 2) return undefined;
      const tn = full[full.length - 1];
      const fact: LangBindingFact = { name, module: full[0], importedName: full.slice(1).join("::"), ctorName: tn, ctorArgs: [f.view(v)], origin: "new" };
      this.creation(fact, v, true);
      return { fact, sem: this.clientSem(full) };
    }
    if (v.type !== "call_expression") return undefined;
    const c = f.call(v);
    if (!c?.chain) return undefined;
    const r = this.resolveRoot(c.chain.root, c.chain.path, stmt, this.isScopedRoot(v));
    if (!r) return undefined;
    if (r.entry.fact.origin === "import") {
      const full = [r.entry.fact.module, ...r.path];
      // ctorName: the last capitalised segment (the type), else the first function after the crate
      let ti = -1;
      for (let i = full.length - 1; i >= 1; i--) if (isCap(full[i])) {
        ti = i;
        break;
      }
      const ctorName = ti >= 1 ? full[ti] : full[1];
      if (!ctorName) return undefined;
      // ctorArgs: args of the call right after the type (`Client::new(cfg)`), else of this call
      let ctorCall = v;
      const want = full[ti >= 1 ? ti + 1 : 1];
      for (const cc of this.callsOfChain(v)) if (cc.fnName === want) {
        ctorCall = cc.node;
        break;
      }
      const ctorArgs = (f.call(ctorCall)?.args ?? []).map((a) => f.view(a));
      const fact: LangBindingFact = { name, module: r.entry.fact.module, importedName: ti >= 1 ? full.slice(1, ti + 1).join("::") : ctorName, ctorName, ctorArgs, origin: "factory" };
      this.creation(fact, v, false);
      return { fact, sem: this.clientSem(full.slice(0, ti + 1)) };
    }
    return { fact: { ...r.entry.fact, name, origin: "derived" }, sem: r.entry.sem };
  }

  /** Calls of the chain ending at `top` (innermost first) with their own callee name. */
  private callsOfChain(top: SyntaxNode): { node: SyntaxNode; fnName: string }[] {
    const out: { node: SyntaxNode; fnName: string }[] = [];
    let cur: SyntaxNode | null = this.f.unwrap(top);
    for (let g = 0; cur && g < 50; g++) {
      if (cur.type !== "call_expression") break;
      let fn = cur.childForFieldName("function");
      if (fn?.type === "generic_function") fn = fn.childForFieldName("function");
      if (fn?.type === "field_expression") {
        out.unshift({ node: cur, fnName: fn.childForFieldName("field")?.text ?? "" });
        cur = this.f.unwrap(fn.childForFieldName("value")!);
      } else {
        out.unshift({ node: cur, fnName: fn?.type === "scoped_identifier" ? (fn.childForFieldName("name")?.text ?? "") : (fn?.text ?? "") });
        break;
      }
    }
    return out;
  }

  /** True when the innermost callee of the chain is a `a::b` path (so a lowercase root may be a crate). */
  private isScopedRoot(call: SyntaxNode): boolean {
    let cur: SyntaxNode | null = this.f.unwrap(call);
    for (let g = 0; cur && g < 50; g++) {
      if (cur.type === "call_expression") cur = cur.childForFieldName("function");
      else if (cur.type === "generic_function") cur = cur.childForFieldName("function");
      else if (cur.type === "field_expression") cur = this.f.unwrap(cur.childForFieldName("value")!);
      else return cur.type === "scoped_identifier";
    }
    return false;
  }

  private creation(b: LangBindingFact, node: SyntaxNode, isNew: boolean) {
    this.facts.creations.push({ module: b.module, importedName: b.importedName, ...(b.ctorName !== undefined ? { ctorName: b.ctorName } : {}), args: b.ctorArgs, isNew, loc: this.f.loc(node), binding: b });
  }

  // ---------------------------------------------------------------- calls

  private onCall(n: SyntaxNode) {
    const f = this.f;
    const c = f.call(n);
    this.onRouting(n);
    if (!c?.chain) return;
    const r = this.resolveRoot(c.chain.root, c.chain.path, n, this.isScopedRoot(n));
    if (!r) return;
    const call: LangCallFact = { root: r.root, binding: r.entry.fact, calleePath: r.path, args: c.args.map((a) => f.view(a)), isNew: false, loc: f.loc(n) };
    this.facts.calls.push(call);
    this.semanticCall(r.entry, r.path, c.args, n);
  }

  private onMacro(n: SyntaxNode) {
    const f = this.f;
    const nm = macroName(n);
    if (!nm) return;
    const segs = nm.text.split("::");
    if (segs.length === 1 && /^(?:format|println|print|eprintln|write|writeln|vec|assert|assert_eq|debug_assert|panic|todo|unimplemented|matches|include_str|concat|env|json|info|debug|warn|error|trace|routes)$/.test(segs[0]) && !this.imports.has(segs[0])) return;
    const r = this.resolveRoot(segs[0], segs.slice(1), n, segs.length > 1);
    if (!r) return;
    const { args, kwargs } = macroArgs(f, n);
    const kw = kwargs.length ? Object.fromEntries(kwargs.map(([k, v]) => [k, f.view(v)])) : undefined;
    this.facts.calls.push({ root: r.root, binding: r.entry.fact, calleePath: r.path, args: args.map((a) => f.view(a)), ...(kw ? { kwargs: kw } : {}), isNew: false, loc: f.loc(n) });
  }

  private semanticCall(entry: Entry, path: string[], args: SyntaxNode[], n: SyntaxNode) {
    const b = entry.fact;
    const last = path[path.length - 1];
    // reqwest
    if (b.module === "reqwest") {
      if (b.origin === "import" && (path.join(".") === "get" || path.join(".") === "blocking.get") && args[0]) return this.httpCall("GET", args[0], n);
      const viaValue = b.origin !== "import" || path.length >= 2;
      if (viaValue && HTTP_VERBS[last] && args.length === 1 && last !== "options" && last !== "trace" && last !== "connect") return this.httpCall(HTTP_VERBS[last], args[0], n);
      if (viaValue && last === "request" && args.length === 2) {
        const mt = args[0].text.split("::").pop() ?? "";
        const m = /^[A-Z]+$/.test(mt) ? mt : undefined;
        return this.httpCall(m ?? "ANY", args[1], n, m ? undefined : `HTTP method not statically resolvable (${args[0].text.slice(0, 40)})`);
      }
      return;
    }
    // rdkafka
    if (b.module === "rdkafka") {
      if (path.length >= 2 && (path[path.length - 2] === "FutureRecord" || path[path.length - 2] === "BaseRecord") && last === "to") return this.message("kafka", "producers", args[0] ?? null, n, "rdkafka");
      if (b.origin !== "import" && last === "subscribe" && args[0]) return this.topicList(args[0], n);
      return;
    }
    // lapin
    if (b.module === "lapin" && b.origin !== "import") {
      if (last === "basic_publish" && args.length >= 2) {
        const ex = this.f.stringLiteral(args[0]);
        return this.message("rabbitmq", "producers", ex === "" ? args[1] : args[0], n, "lapin");
      }
      if (last === "basic_consume" && args[0]) return this.message("rabbitmq", "consumers", args[0], n, "lapin");
      return;
    }
    // tonic clients / servers
    if (entry.sem?.kind === "grpcClient" && b.origin !== "import" && path.length === 1) return this.grpcCall(entry.sem.short, last, n);
    if (b.origin === "import" && path.length >= 2 && /^(?:new|with_interceptor)$/.test(last)) {
      const m = /^(\w+)Server$/.exec(path[path.length - 2]);
      if (m && (path[path.length - 3] === `${snakeCase(m[1])}_server` || lookupProtoService(this.ctx, m[1]).rpcs.size) && !this.hasImpl(m[1])) this.grpcServerAll(m[1], n);
    }
  }

  private httpCall(method: string, urlNode: SyntaxNode, n: SyntaxNode, extraReason?: string) {
    const r = this.f.resolve(urlNode);
    const t = toHttpTarget(r, urlNode.text);
    const reasons = [...t.reasons, ...(extraReason ? [extraReason] : [])];
    this.facts.httpCalls.push({
      method,
      path: t.path,
      confidence: t.confidence,
      loc: this.f.loc(n),
      framework: "reqwest",
      ...(reasons.length ? { reason: [...new Set(reasons)].join("; ") } : {}),
      ...(r.evidence?.length ? { evidence: [...r.evidence] } : {}),
    });
  }

  // ---------------------------------------------------------------- messaging

  private message(system: string, dir: "producers" | "consumers", topicNode: SyntaxNode | null, n: SyntaxNode, framework: string) {
    const f = this.f;
    const r = topicNode ? f.resolve(topicNode) : undefined;
    const dynamic = !r || r.problems.length > 0 || !r.text;
    const fact: ProducerFact = { system, topic: dynamic ? null : r!.text, confidence: dynamic ? "dynamic" : r!.notes.length ? "inferred" : "exact", loc: f.loc(n), framework };
    if (dynamic) fact.reason = `${system === "kafka" ? "topic" : "queue"} not statically resolvable (${(topicNode?.text ?? "").slice(0, 60)})${r?.problems.length ? ": " + [...new Set(r.problems)].join("; ") : ""}`;
    else if (r!.notes.length) fact.reason = `${system === "kafka" ? "topic" : "queue"} resolved via ${[...new Set(r!.notes)].join(", ")}`;
    if (r?.evidence?.length) fact.evidence = [...r.evidence];
    this.facts[dir].push(fact);
  }

  /** `&["a", "b"]` / `&[TOPIC]` / a const array -> one consumer per element; otherwise dynamic. */
  private topicList(node: SyntaxNode, n: SyntaxNode) {
    const f = this.f;
    let u = f.unwrap(node);
    if (u.type === "identifier") {
      const init = f.constNode(u.text);
      if (init) u = f.unwrap(init);
    }
    if (u.type === "array_expression" && named(u).length) {
      for (const el of named(u)) this.message("kafka", "consumers", el, n, "rdkafka");
      return;
    }
    this.message("kafka", "consumers", node, n, "rdkafka");
  }

  // ---------------------------------------------------------------- gRPC

  private protoFqn(short: string): { fqn: string; rpcs: Set<string>; reason?: string } {
    const p = lookupProtoService(this.ctx, short);
    if (p.rpcs.size) return p;
    if (this.idx.includeProto.length === 1) return { fqn: `${this.idx.includeProto[0]}.${short}`, rpcs: new Set(), reason: `no .proto for service ${short} in scan; package from tonic::include_proto!("${this.idx.includeProto[0]}")` };
    return { fqn: short, rpcs: new Set(), reason: p.reason };
  }

  private hasImpl(short: string): boolean {
    if (this.idx.grpcImpls.has(short)) return true;
    return this.idx.grpcImpls.has(`?${short}`) && !!this.imports.get(short)?.some((s) => /_server$/.test(s));
  }

  private grpcServerAll(short: string, n: SyntaxNode) {
    const p = this.protoFqn(short);
    const loc = this.f.loc(n);
    const rpcs = [...p.rpcs].sort();
    for (const m of rpcs.length ? rpcs : ["*"]) this.facts.rpcServers.push({ service: p.fqn, method: m, loc, framework: "tonic" });
  }

  private onImpl(n: SyntaxNode) {
    const tr = n.childForFieldName("trait");
    if (!tr) return;
    let segs = tr.text.replace(/<[\s\S]*$/, "").split("::");
    if (segs.length === 1) segs = this.imports.get(segs[0]) ?? segs;
    if (segs.length < 2 || !/_server$/.test(segs[segs.length - 2])) return;
    const short = segs[segs.length - 1];
    const p = this.protoFqn(short);
    const loc = this.f.loc(n);
    const fns = named(n.childForFieldName("body")).filter((c) => c.type === "function_item").map((c) => c.childForFieldName("name")?.text ?? "").filter(Boolean);
    const out = new Set<string>();
    for (const fn of fns) {
      if (p.rpcs.size) {
        const rpc = [...p.rpcs].find((r) => snakeCase(r) === fn);
        if (rpc) out.add(rpc);
      } else if (!/^(?:new|default)$/.test(fn)) out.add(pascalCase(fn));
    }
    if (!out.size) for (const r of p.rpcs) out.add(r);
    for (const m of [...out].sort()) this.facts.rpcServers.push({ service: p.fqn, method: m, loc, framework: "tonic" });
  }

  private grpcCall(short: string, method: string, n: SyntaxNode) {
    const p = this.protoFqn(short);
    const loc = this.f.loc(n);
    if (p.rpcs.size) {
      const rpc = [...p.rpcs].find((r) => snakeCase(r) === method);
      if (!rpc) return;
      this.facts.rpcCalls.push({ service: p.fqn, method: rpc, confidence: p.reason ? "inferred" : "exact", ...(p.reason ? { reason: p.reason } : {}), loc, framework: "tonic" });
      return;
    }
    if (/^(?:clone|connect|new|with_origin|with_interceptor|send_compressed|accept_compressed|max_decoding_message_size|max_encoding_message_size)$/.test(method)) return;
    this.facts.rpcCalls.push({ service: p.fqn, method: pascalCase(method), confidence: "inferred", reason: p.reason ?? `no .proto for service ${short} in scan`, loc, framework: "tonic" });
  }

  // ---------------------------------------------------------------- routing

  /** axum `.route(p, get(h))` / actix `.route(p, web::get().to(h))` / `web::resource(p).route(..)|.to(h)`. */
  private onRouting(n: SyntaxNode) {
    const fn = n.childForFieldName("function");
    if (fn?.type !== "field_expression") return;
    const m = fn.childForFieldName("field")?.text ?? "";
    if (m !== "route" && m !== "to" && m !== "route_service") return;
    const args = named(n.childForFieldName("arguments"));
    const recv = fn.childForFieldName("value")!;
    const { bottom } = chainCalls(recv);
    const resourcePath = calleeName(bottom) === "resource" && bottom.childForFieldName("function")?.text.includes("::") ? named(bottom.childForFieldName("arguments"))[0] : undefined;
    let verbs: string[] = [];
    let pathArg: SyntaxNode | undefined;
    let framework = "axum";
    if (resourcePath && (m === "route" || m === "to") && args.length === 1) {
      // web::resource("/p").route(web::get().to(h)) / .to(h)
      if (m === "route" && this.isResourceInChainDirect(recv)) verbs = [this.actixVerb(args[0]) ?? "ANY"];
      else if (m === "to" && this.isResourceInChainDirect(recv)) verbs = ["ANY"];
      else return;
      framework = "actix-web";
      pathArg = undefined;
    } else if (m === "route" && args.length === 2) {
      const av = this.actixVerb(args[1]);
      if (av) {
        verbs = [av];
        framework = "actix-web";
      } else {
        verbs = this.axumVerbs(args[1]);
        if (!verbs.length) return;
      }
      pathArg = args[0];
    } else if (m === "route_service" && args.length === 2) {
      verbs = ["ANY"];
      pathArg = args[0];
    } else return;
    const prefixes = this.chainPrefixes(this.f, chainTop(n), 0, n);
    const local = pathArg ? this.f.resolve(pathArg) : emptyResolved();
    for (const p of prefixes) for (const v of verbs) this.route(v, joinPrefix(p, local), pathArg ?? resourcePath!, pathArg ?? n, framework);
  }

  /** The receiver chain of a `.route()` / `.to()` call is `web::resource(..)` with only builder calls between. */
  private isResourceInChainDirect(recv: SyntaxNode): boolean {
    const { calls } = chainCalls(recv);
    return calls.every((c) => !/^(?:service|nest|merge|configure)$/.test(c.name));
  }

  /** actix `web::get()` / `web::post().to(h)` / `web::method(Method::X)` -> verb; undefined if not actix. */
  private actixVerb(expr: SyntaxNode): string | undefined {
    const { bottom, calls } = chainCalls(this.f.unwrap(expr));
    const fn = bottom.type === "call_expression" ? bottom.childForFieldName("function") : null;
    if (fn?.type !== "scoped_identifier" || !/(?:^|::)web$/.test(fn.childForFieldName("path")?.text ?? "")) return undefined;
    if (!calls.some((c) => c.name === "to")) return undefined;
    const nm = fn.childForFieldName("name")?.text ?? "";
    if (HTTP_VERBS[nm]) return HTTP_VERBS[nm];
    const mc = calls.find((c) => c.name === "method");
    const mt = (nm === "method" ? named(bottom.childForFieldName("arguments"))[0] : mc?.args[0])?.text.split("::").pop() ?? "";
    return /^[A-Z]+$/.test(mt) ? mt : "ANY";
  }

  /** axum method router: `get(h)`, `routing::get(h).post(h2)`, `on(MethodFilter::GET, h)`, `any(h)`, `get_service(s)`. */
  private axumVerbs(expr: SyntaxNode): string[] {
    const { bottom, calls } = chainCalls(this.f.unwrap(expr));
    const names = [{ name: calleeName(bottom) ?? "", args: named(bottom.childForFieldName("arguments")) }, ...calls];
    const out: string[] = [];
    for (const c of names) {
      const nm = c.name.replace(/_service$/, "");
      if (HTTP_VERBS[nm]) out.push(HTTP_VERBS[nm]);
      else if (nm === "any") out.push("ANY");
      else if (nm === "on" && c.args[0]) {
        const mt = c.args[0].text.split("::").pop() ?? "";
        out.push(/^[A-Z]+$/.test(mt) ? mt : "ANY");
      } else if (c === names[0]) return [];
    }
    return [...new Set(out)];
  }

  /**
   * Prefixes of the router value produced by the chain whose outermost call is `top`: local part of the
   * chain base (`web::scope("/p")`, `web::resource("/p")`, a configure-fn param) joined with where the value
   * flows (`outer`).
   */
  private chainPrefixes(file: SitterFile, top: SyntaxNode, depth: number, upTo?: SyntaxNode): Resolved[] {
    const { bottom, calls } = chainCalls(top);
    const locals = this.localPrefixes(file, bottom, depth);
    // a scope nested by `.service(web::scope(..))` inside the same chain is handled by outer(); here only
    // the chain's own base counts. Calls after `upTo` do not change the prefix.
    void calls;
    void upTo;
    const outers = this.outerPrefixes(file, top, depth);
    const out: Resolved[] = [];
    for (const o of outers) for (const l of locals) out.push(joinPrefix(o, l));
    return dedupe(out);
  }

  private localPrefixes(file: SitterFile, bottom: SyntaxNode, depth: number): Resolved[] {
    const nm = calleeName(bottom);
    const fnText = bottom.type === "call_expression" ? (bottom.childForFieldName("function")?.text ?? "") : "";
    if ((nm === "scope" || nm === "resource") && fnText.includes("::")) {
      const a = named(bottom.childForFieldName("arguments"))[0];
      return [a ? file.resolve(a) : emptyResolved()];
    }
    if (bottom.type === "identifier") {
      // actix configure function parameter: `fn config(cfg: &mut web::ServiceConfig)`
      const fn = enclosingFn(bottom);
      const isParam = fn && named(fn.childForFieldName("parameters")).some((p) => p.type === "parameter" && p.childForFieldName("pattern")?.text === bottom.text && /ServiceConfig/.test(p.childForFieldName("type")?.text ?? ""));
      if (isParam) {
        const fname = fn!.childForFieldName("name")?.text ?? "";
        const uses = (this.idx.uses.get(fname) ?? []).filter((u) => u.kind === "configure");
        if (uses.length && depth < 8) return dedupe(uses.flatMap((u) => this.chainPrefixes(u.file, chainTop(u.node), depth + 1)));
      }
    }
    return [emptyResolved()];
  }

  /** Where the value of expression `top` flows. */
  private outerPrefixes(file: SitterFile, top: SyntaxNode, depth: number): Resolved[] {
    const root = [emptyResolved()];
    if (depth > 8) return root;
    const key = `${file.abs}:${top.startIndex}:${top.endIndex}`;
    if (this.visiting.has(key)) return root;
    this.visiting.add(key);
    try {
      return this.outerPrefixesInner(file, top, depth);
    } finally {
      this.visiting.delete(key);
    }
  }

  private outerPrefixesInner(file: SitterFile, top: SyntaxNode, depth: number): Resolved[] {
    const root = [emptyResolved()];
    const p = top.parent;
    if (!p) return root;
    if (p.type === "arguments" && p.parent?.type === "call_expression") {
      const call = p.parent;
      const fn = call.childForFieldName("function");
      const m = fn?.type === "field_expression" ? fn.childForFieldName("field")?.text : undefined;
      const args = named(p);
      if ((m === "nest" || m === "nest_service") && args[1]?.id === top.id) {
        const base = this.chainPrefixes(file, chainTop(call), depth + 1);
        const seg = file.resolve(args[0]);
        return base.map((b) => joinPrefix(b, seg));
      }
      if (m === "merge" || m === "service" || m === "default_service") return this.chainPrefixes(file, chainTop(call), depth + 1);
      return root;
    }
    if (p.type === "closure_expression") return this.outerPrefixes(file, p, depth + 1);
    if (p.type === "let_declaration") {
      const pat = p.childForFieldName("pattern");
      const id = pat?.type === "identifier" ? pat.text : pat?.type === "mut_pattern" ? named(pat).find((c) => c.type === "identifier")?.text : undefined;
      const scope = scopeOf(p);
      if (!id) return root;
      const out: Resolved[] = [];
      file.walk((n) => {
        if (n.type !== "identifier" || n.text !== id || n.startIndex < p.endIndex) return;
        const par = n.parent;
        if (!par || (par.type === "let_declaration" && par.childForFieldName("pattern")?.id === n.id)) return;
        if (par.type === "field_expression" && par.childForFieldName("field")?.id === n.id) return;
        const t = chainTop(n);
        if (t.id === n.id) out.push(...this.outerPrefixes(file, n, depth + 1));
        else out.push(...this.chainPrefixes(file, t, depth + 1));
      }, scope);
      return out.length ? dedupe(out) : root;
    }
    // tail expression / `return x` of a function -> its call sites
    let blk: SyntaxNode | null = null;
    if (p.type === "block" && named(p)[named(p).length - 1]?.id === top.id) blk = p;
    else if (p.type === "return_expression") for (let q: SyntaxNode | null = p.parent; q; q = q.parent) if (q.type === "function_item") {
      blk = q.childForFieldName("body");
      break;
    }
    if (blk?.parent?.type === "function_item") {
      const name = blk.parent.childForFieldName("name")?.text ?? "";
      const uses = (this.idx.uses.get(name) ?? []).filter((u) => u.kind === "call");
      if (!uses.length) return root;
      return dedupe(uses.flatMap((u) => {
        const t = chainTop(u.node);
        return t.id === u.node.id ? this.outerPrefixes(u.file, u.node, depth + 1) : this.chainPrefixes(u.file, t, depth + 1);
      }));
    }
    if (blk && blk.parent?.type !== "function_item") return root;
    if (p.type === "block") {
      // `{ ...; router }` as a nested block expression
      return this.outerPrefixes(file, p, depth + 1);
    }
    return root;
  }

  /** actix-web / Rocket attribute routes: `#[get("/p")]`, `#[route("/p", method = "GET")]`. */
  private onFnAttributes(fnNode: SyntaxNode) {
    const f = this.f;
    const name = fnNode.childForFieldName("name")?.text;
    if (!name) return;
    const attrs: SyntaxNode[] = [];
    for (let s = fnNode.previousNamedSibling; s && s.type === "attribute_item"; s = s.previousNamedSibling) attrs.unshift(s);
    const rocket = this.isRocket();
    for (const item of attrs) {
      const a = named(item).find((c) => c.type === "attribute");
      if (!a) continue;
      const path = named(a)[0]?.text ?? "";
      const verb = path.split("::").pop() ?? "";
      if (!HTTP_VERBS[verb] && verb !== "route") continue;
      if (path.includes("::") && !/^(?:actix_web|rocket)::/.test(path)) continue;
      const tt = a.childForFieldName("arguments") ?? named(a).find((c) => c.type === "token_tree");
      const lit = named(tt).find((c) => c.type === "string_literal" || c.type === "raw_string_literal");
      if (!lit) continue;
      let methods = HTTP_VERBS[verb] ? [HTTP_VERBS[verb]] : [];
      if (verb === "route") {
        const txt = tt?.text ?? "";
        for (const m of txt.matchAll(/method\s*=\s*"([A-Za-z]+)"/g)) methods.push(m[1].toUpperCase());
        if (!methods.length) methods = ["ANY"];
      }
      const fw = rocket || path.startsWith("rocket::") ? "rocket" : "actix-web";
      const prefixes = this.handlerPrefixes(name);
      const local = f.resolve(lit);
      for (const p of prefixes) for (const m of methods) this.route(m, joinPrefix(p, local), lit, item, fw);
    }
  }

  private isRocket(): boolean {
    for (const segs of this.imports.values()) if (segs[0] === "rocket") return true;
    return /#\[macro_use\]\s*extern\s+crate\s+rocket/.test(this.f.source);
  }

  /** Prefixes of a handler fn from its registrations: `.service(h)` (actix) / `.mount(base, routes![h])` (Rocket). */
  private handlerPrefixes(name: string): Resolved[] {
    const out: Resolved[] = [];
    for (const u of this.idx.uses.get(name) ?? []) {
      if (u.kind === "service") out.push(...this.chainPrefixes(u.file, chainTop(u.node), 1));
      else if (u.kind === "routes") {
        const args = u.node.parent;
        const call = args?.type === "arguments" ? args.parent : null;
        const fn = call?.childForFieldName("function");
        if (call && fn?.type === "field_expression" && fn.childForFieldName("field")?.text === "mount") {
          const base = named(args)[0];
          const seg = base && base.id !== u.node.id ? u.file.resolve(base) : emptyResolved();
          for (const b of this.chainPrefixes(u.file, chainTop(call), 1)) out.push(joinPrefix(b, seg));
        }
      }
    }
    return out.length ? dedupe(out) : [emptyResolved()];
  }

  private route(method: string, full: Resolved, pathNode: SyntaxNode, at: SyntaxNode, framework: string) {
    const r = { ...full, text: routeTemplate(full.text) };
    const t = toHttpTarget(r, pathNode.text, true);
    const fact: RouteFact = {
      method,
      path: t.path,
      confidence: t.confidence,
      loc: this.f.loc(at),
      framework,
      ...(t.reasons.length ? { reason: [...new Set(t.reasons)].join("; ") } : {}),
      ...(full.evidence?.length ? { evidence: [...full.evidence] } : {}),
    };
    if (t.path === null) fact.reason = `server route path not resolvable (${framework}): ${pathNode.text.slice(0, 60)}`;
    this.facts.routes.push(fact);
  }
}

function dedupe(rs: Resolved[]): Resolved[] {
  const seen = new Set<string>();
  return rs.filter((r) => {
    if (seen.has(r.text)) return false;
    seen.add(r.text);
    return true;
  });
}
