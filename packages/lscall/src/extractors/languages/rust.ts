import type { Resolved } from "../ts-shared.js";
import type { ExtractContext } from "../types.js";
import { lookupProtoService } from "./proto-index.js";
import { registerLanguage } from "./registry.js";
import { calleeName, chainCalls, crateName, emptyResolved, isCap, joinPrefix, LOCAL_ROOTS, macroArgs, macroName, pascalCase, routeTemplate, snakeCase } from "./rust-ast.js";
import { hooks, RustProject } from "./rust-project.js";
import { RustRoutes } from "./rust-routes.js";
import { expandFacts, origins, resolveAll } from "./ruby-rust-values.js";
import { rustSdkFacts } from "./rust-sdk.js";
import { toHttpTarget } from "./semantic.js";
import { named, type SitterFile, type SyntaxNode } from "./sitter.js";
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
 *            Prefixes come from ./rust-routes.ts, which follows router values across the files and crates of the
 *            scan. A router whose mount point is not found keeps its own path, marked inferred with the reason.
 *            Routes in test code are skipped.
 *   httpCalls reqwest: `reqwest::get(url)` / `reqwest::blocking::get`, `client.get|post|put|patch|delete|head(url)`,
 *            `client.request(Method::X, url)` on any reqwest-derived value.
 *   kafka    rdkafka: `FutureRecord::to("t")` / `BaseRecord::to("t")` publish, `consumer.subscribe(&["a", "b"])` consumes.
 *   rabbitmq lapin: `channel.basic_publish("exchange", "key", ..)` publishes `queue:rabbitmq:<exchange>`
 *            (default exchange "" -> `<key>`), `channel.basic_consume|basic_get("queue", ..)` consumes `queue:rabbitmq:<queue>`.
 *   others   diesel, sea-orm, Elasticsearch, EventBridge: ./rust-sdk.ts.
 *   gRPC     tonic: `impl foo_server::Foo for X { async fn get_order(..) }` -> one rpcServer per implemented
 *            method (snake_case matched to the proto rpc name; all proto rpcs when none match);
 *            `FooServer::new(x)` without an impl in the service -> all rpcs of the proto.
 *            `let c = FooClient::connect(..)` / `FooClient::new(ch)` (or a param/field typed `FooClient<_>`)
 *            then `c.get_order(req)` -> rpcCall `grpc:<pkg.Foo>/GetOrder`. The proto index
 *            (./proto-index.ts) gives the package; without a proto, `tonic::include_proto!("pkg")` does.
 *
 * A glob import (`use lapin::*`) is only trusted for the types in GLOB_TYPES.
 *
 * A client taken from a pool is the driver's: `bb8::Pool<bb8_tiberius::ConnectionManager>`, `r2d2::Pool<redis::Client>`,
 * `deadpool_redis::Pool`, `deadpool_tiberius::Pool`, also built with `Pool::builder().build(manager)` or `create_pool`.
 *
 * A variable assigned in several branches gives one fact per value it can have, inferred: ./ruby-rust-values.ts.
 *
 * Known gaps: warp filters and utoipa-axum `routes!` are not modelled; `#[path]` modules are not followed.
 */

const WRAPPERS = new Set(["Arc", "Rc", "Box", "Option", "Mutex", "RwLock", "RefCell", "Cell", "Data", "State", "Extension", "Json"]);
/** Types trusted to come from `use <crate>::..::*` (a glob import does not say what it brings in). */
const GLOB_TYPES: Record<string, RegExp> = {
  slack_morphism: /^Slack(?:Client|ClientSession|HyperClient)$/,
  lapin: /^(?:Connection|Channel)$/,
  rdkafka: /^(?:Future|Base)Record$|^(?:Future|Base|Threaded)Producer$|^(?:Stream|Base)Consumer$/,
};
const HTTP_VERBS: Record<string, string> = { get: "GET", post: "POST", put: "PUT", patch: "PATCH", delete: "DELETE", head: "HEAD", options: "OPTIONS", trace: "TRACE", connect: "CONNECT" };

// ------------------------------------------------------------------ extractor

export { snakeCase };

type Sem = { kind: "grpcClient"; short: string };
interface Entry {
  fact: LangBindingFact;
  sem?: Sem;
  /** Set for a connection pool: the type `.get()` hands out. */
  pool?: Driver;
}
interface Driver {
  module: string;
  type: string;
}
const TIBERIUS: Driver = { module: "tiberius", type: "Client" };
const REDIS: Driver = { module: "redis", type: "Connection" };
const REDIS_ASYNC: Driver = { module: "redis", type: "MultiplexedConnection" };
/** Connection managers -> the connection they make. */
const MANAGERS: Record<string, Driver> = {
  "bb8_tiberius::ConnectionManager": TIBERIUS,
  "deadpool_tiberius::Manager": TIBERIUS,
  "bb8_redis::RedisConnectionManager": REDIS_ASYNC,
  "deadpool_redis::Manager": REDIS_ASYNC,
  "redis::Client": REDIS,
};
/** Crates whose `Pool` has one kind of connection. */
const POOL_CRATES: Record<string, Driver> = { deadpool_tiberius: TIBERIUS, deadpool_redis: REDIS_ASYNC };
const GENERIC_POOL = /^(?:bb8|r2d2|deadpool)$/;
const POOL_GET = /^(?:get|get_owned|dedicated_connection|get_timeout|timeout_get|try_get)$/;

registerLanguage({
  id: "rs",
  extensions: [".rs"],
  grammar: "rust",
  hooks,
  extractFile({ file, abs, rel, service, ctx }): LangFileFacts {
    const project = RustProject.of(ctx);
    return new RustFile(project.files.get(abs)?.file ?? file, ctx, project, service).run({
      file: abs, rel, service, language: "rs",
      imports: [], bindings: [], creations: [], calls: [],
      routes: [], httpCalls: [], producers: [], consumers: [], rpcServers: [], rpcCalls: [],
    });
  },
});

/** HTTP method of a route or request; `note` says why it is a guess. */
interface Method {
  name: string;
  note?: string;
}
const ANY: Method = { name: "ANY" };
const METHOD = "GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS|TRACE|CONNECT";
const IS_METHOD = new RegExp(`^(?:${METHOD})$`);
const METHOD_PATH = String.raw`(?:(?:\w+::)*(?:Method|MethodFilter)::)?(?:${METHOD})`;
/** `Method::GET`, `MethodFilter::GET.or(MethodFilter::POST)`, `MethodFilter::GET | MethodFilter::POST`. */
const METHOD_EXPR = new RegExp(String.raw`^&?${METHOD_PATH}(?:\.clone\(\)|\.or\(${METHOD_PATH}\)|\|${METHOD_PATH})*$`);

const managerOf = (path: string[] | undefined): Driver | undefined => {
  const k = path ? `${path[0]}::${path[path.length - 1]}` : "";
  return Object.hasOwn(MANAGERS, k) ? MANAGERS[k] : undefined;
};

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
  /** Crates of GLOB_TYPES imported with `*`. */
  private globs: string[] = [];
  private fields = new Map<string, Entry | null>();
  /** `AppState.db` -> what the field holds, and `fn id + parameter` -> its struct: for `State(state): State<AppState>`. */
  private structFields = new Map<string, Entry>();
  private paramTypes = new Map<string, string>();
  private facts!: LangFileFacts;
  private readonly routes: RustRoutes;
  private readonly includeProto: string[];

  constructor(
    private readonly f: SitterFile,
    private readonly ctx: ExtractContext,
    private readonly project: RustProject,
    private readonly service: string,
  ) {
    this.routes = RustRoutes.of(ctx);
    this.includeProto = project.includeProto.get(service) ?? [];
  }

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
        case "assignment_expression": {
          // `let c; c = Client::new(..);`
          const l = n.childForFieldName("left");
          const v = n.childForFieldName("right");
          if (l?.type !== "identifier" || !v || this.lookupValue(l.text, n) !== null) break;
          const e = this.entryFor(l.text, v, n);
          if (e) this.setScoped(scopeOf(n), l.text, n.endIndex, e);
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
          const e = id && this.typedEntry(id.text, ty);
          if (id) this.setScoped(fn, id.text, fn.startIndex, e ?? null);
          const struct = /(\w+)>*$/.exec(ty.text)?.[1];
          if (id && !e && struct) this.paramTypes.set(`${fn.id}:${id.text}`, struct);
          break;
        }
        case "field_declaration": {
          const nm = n.childForFieldName("name")?.text;
          const ty = n.childForFieldName("type");
          if (!nm || !ty) break;
          const e = this.typedEntry(`self.${nm}`, ty);
          const struct = n.parent?.parent?.childForFieldName("name")?.text;
          if (e && struct) this.structFields.set(`${struct}.${nm}`, e);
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
    const rs = this.project.files.get(f.abs);
    if (rs) rustSdkFacts(this.project, rs, facts);
    expandFacts(f, facts);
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
        if (Object.hasOwn(GLOB_TYPES, module)) this.globs.push(module);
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
    const glob = isCap(root) ? this.globs.find((g) => GLOB_TYPES[g].test(root)) : undefined;
    if (glob) return [glob, root, ...path];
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
    if (v) return this.fromPool(v, root, path) ?? { entry: v, root, path };
    if (v === null) {
      // `State(state): State<AppState>`: a parameter whose struct is declared in this file
      const fn = scopeOf(node);
      const own = path.length >= 2 && this.scopes.get(fn.id)?.get(root)?.length === 1 ? this.structFields.get(`${this.paramTypes.get(`${fn.id}:${root}`)}.${path[0]}`) : undefined;
      if (!own) return undefined;
      const name = `${root}.${path[0]}`;
      return this.fromPool(own, name, path.slice(1)) ?? { entry: { ...own, fact: { ...own.fact, name } }, root: name, path: path.slice(1) };
    }
    // `state.http.get(..)` where `state` is unbound and `http` is a typed struct field
    if (path.length >= 2 && !this.imports.has(root)) {
      const fe = this.fields.get(path[0]);
      const name = `${root}.${path[0]}`;
      if (fe) return this.fromPool(fe, name, path.slice(1)) ?? { entry: { ...fe, fact: { ...fe.fact, name } }, root: name, path: path.slice(1) };
    }
    const full = this.importPath(root, path, node, scopedRoot);
    if (!full) return undefined;
    const module = full[0];
    return { entry: { fact: { name: root, module, importedName: this.imports.get(root)?.slice(1).join("::") || "*", ctorArgs: [], origin: "import" } }, root, path: full.slice(1) };
  }

  /** `pool.get()`: the connection, with the rest of the path. */
  private fromPool(e: Entry, root: string, path: string[]): { entry: Entry; root: string; path: string[] } | undefined {
    if (!e.pool || !POOL_GET.test(path[0] ?? "")) return undefined;
    return { entry: { fact: { name: root, module: e.pool.module, importedName: e.pool.type, ctorName: e.pool.type, ctorArgs: [], origin: "inject" } }, root, path: path.slice(1) };
  }

  /** Connection type of a pool type: `bb8::Pool<bb8_tiberius::ConnectionManager>`. */
  private poolOf(type: SyntaxNode, full: string[], pathOf: (t: SyntaxNode) => string[] | undefined): Driver | undefined {
    if (full[full.length - 1] !== "Pool") return undefined;
    if (Object.hasOwn(POOL_CRATES, full[0])) return POOL_CRATES[full[0]];
    const arg = GENERIC_POOL.test(full[0]) && type.type === "generic_type" ? named(type.childForFieldName("type_arguments")).find((a) => a.type !== "lifetime") : undefined;
    return arg ? managerOf(pathOf(arg)) : undefined;
  }

  /** `type DbPool = bb8::Pool<..>`, possibly of another module. */
  private aliasedPool(name: string, segs: string[], type: SyntaxNode): Entry | undefined {
    const rs = this.project.files.get(this.f.abs);
    const alias = rs && this.project.alias(rs, type, segs);
    if (!alias) return undefined;
    const pathOf = (t: SyntaxNode) => {
      const p = (t.type === "generic_type" ? (t.childForFieldName("type")?.text ?? "") : t.text).split("::").map((s) => s.trim());
      const full = [...(alias.rs.uses.get(p[0])?.segs ?? [p[0]]), ...p.slice(1)];
      return [crateName(full[0]), ...full.slice(1)];
    };
    const full = pathOf(alias.node);
    const pool = this.poolOf(alias.node, full, pathOf);
    return pool && { fact: { name, module: full[0], importedName: "Pool", ctorName: "Pool", ctorArgs: [], origin: "inject" }, pool };
  }

  private typedEntry(name: string, type: SyntaxNode): Entry | undefined {
    let t: SyntaxNode | null = type;
    let generic: SyntaxNode | undefined;
    for (let i = 0; t && i < 10; i++) {
      if (t.type === "reference_type" || t.type === "pointer_type") t = t.childForFieldName("type");
      else if (t.type === "generic_type") {
        const base = t.childForFieldName("type");
        const last = base?.text.split("::").pop() ?? "";
        if (WRAPPERS.has(last)) t = named(t.childForFieldName("type_arguments"))[0] ?? null;
        else {
          generic = t;
          t = base;
          break;
        }
      } else break;
    }
    if (!t || (t.type !== "type_identifier" && t.type !== "scoped_type_identifier")) return undefined;
    const segs = t.text.split("::");
    const pathOf = (x: SyntaxNode) => {
      const p = x.text.replace(/<[\s\S]*$/, "").split("::");
      return this.importPath(p[0], p.slice(1), type, p.length > 1);
    };
    const full = pathOf(t);
    const aliased = this.aliasedPool(name, segs, type);
    if (aliased) return aliased;
    if (!full || full.length < 2) return undefined;
    const pool = this.poolOf(generic ?? t, full, pathOf);
    const tn = full[full.length - 1];
    const fact: LangBindingFact = { name, module: full[0], importedName: full.slice(1).join("::"), ctorName: tn, ctorArgs: [], origin: "inject" };
    return { fact, sem: this.clientSem(full), ...(pool ? { pool } : {}) };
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
      return src ? { ...src, fact: { ...src.fact, name, origin: "alias" } } : undefined;
    }
    if (v.type === "match_expression" && /\b(?:Ok|Some)\s*\(/.test(v.text)) {
      // `let c = match Client::connect(..).await { Ok(c) => c, .. }`
      const scrutinee = v.childForFieldName("value");
      return scrutinee ? this.entryFor(name, scrutinee, stmt) : undefined;
    }
    if (v.type === "if_expression" || v.type === "match_expression") {
      // both branches make the same type
      for (const o of origins(f, v)) {
        const e = o.node.id === v.id ? undefined : this.entryFor(name, o.node, stmt);
        if (e) return e;
      }
      return undefined;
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
      const pool = this.builtPool(full, v, stmt);
      return { fact, sem: this.clientSem(full.slice(0, ti + 1)), ...(pool ? { pool } : {}) };
    }
    const built = r.path[r.path.length - 1] === "create_pool" ? POOL_CRATES[r.entry.fact.module] : undefined;
    return { ...r.entry, fact: { ...r.entry.fact, name, origin: "derived" }, ...(built ? { pool: built } : {}) };
  }

  /** `Pool::builder().build(manager)`, `Pool::new(manager)`, `Config::from_url(..).create_pool(..)`. */
  private builtPool(full: string[], v: SyntaxNode, stmt: SyntaxNode): Driver | undefined {
    if (full[full.length - 1] === "create_pool") return Object.hasOwn(POOL_CRATES, full[0]) ? POOL_CRATES[full[0]] : undefined;
    if (!GENERIC_POOL.test(full[0]) || full[1] !== "Pool") return undefined;
    const last = this.callsOfChain(v).filter((c) => /^(?:build|build_unchecked|new)$/.test(c.fnName)).pop();
    const arg = last && named(last.node.childForFieldName("arguments"))[0];
    const u = arg && this.f.unwrap(arg);
    if (!u) return undefined;
    const creations = this.facts.creations.length;
    const e = this.entryFor("manager", u, stmt);
    this.facts.creations.length = creations; // looked at, not declared
    return e && managerOf([e.fact.module, e.fact.ctorName ?? ""]);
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
    if (!r || (!r.path.length && r.entry.fact.origin === "inject")) return; // `pool.get()` alone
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
        for (const m of this.methods(args[0])) this.httpCall(m.name, args[1], n, m.note);
        return;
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
        const ex = this.f.resolve(args[0]);
        return this.message("rabbitmq", "producers", ex.text === "" && !ex.problems.length ? args[1] : args[0], n, "lapin");
      }
      if ((last === "basic_consume" || last === "basic_get") && args[0]) return this.message("rabbitmq", "consumers", args[0], n, "lapin");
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
    for (const r of resolveAll(this.f, [urlNode], () => this.f.resolve(urlNode))) this.httpTarget(method, urlNode, r, n, extraReason);
  }

  private httpTarget(method: string, urlNode: SyntaxNode, r: Resolved, n: SyntaxNode, extraReason?: string) {
    const t = toHttpTarget(extraReason ? { ...r, notes: [...r.notes, extraReason] } : r, urlNode.text);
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
    for (const r of topicNode ? resolveAll(this.f, [topicNode], () => this.f.resolve(topicNode)) : [undefined]) this.messageValue(system, dir, topicNode, r, n, framework);
  }

  private messageValue(system: string, dir: "producers" | "consumers", topicNode: SyntaxNode | null, r: Resolved | undefined, n: SyntaxNode, framework: string) {
    const f = this.f;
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
    for (const o of origins(f, node)) {
      let u = f.unwrap(o.node);
      const init = u.type === "identifier" && /^[A-Z]/.test(u.text) ? f.constNode(u.text) : undefined;
      if (init) u = f.unwrap(init);
      const list = u.type === "array_expression" ? named(u) : [];
      for (const el of list.length ? list : [node]) this.message("kafka", "consumers", el, n, "rdkafka");
    }
  }

  // ---------------------------------------------------------------- gRPC

  private protoFqn(short: string): { fqn: string; rpcs: Set<string>; reason?: string } {
    const p = lookupProtoService(this.ctx, short);
    if (p.rpcs.size) return p;
    if (this.includeProto.length === 1) return { fqn: `${this.includeProto[0]}.${short}`, rpcs: new Set(), reason: `no .proto for service ${short} in scan; package from tonic::include_proto!("${this.includeProto[0]}")` };
    return { fqn: short, rpcs: new Set(), reason: p.reason };
  }

  private hasImpl(short: string): boolean {
    const impls = this.project.grpcImpls.get(this.service);
    if (impls?.has(short)) return true;
    return !!impls?.has(`?${short}`) && !!this.imports.get(short)?.some((s) => /_server$/.test(s));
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
    if (m !== "route" && m !== "to" && m !== "route_service" && !HTTP_VERBS[m]) return;
    const args = named(n.childForFieldName("arguments"));
    const recv = fn.childForFieldName("value")!;
    const { bottom } = chainCalls(recv);
    const resourcePath = calleeName(bottom) === "resource" && bottom.childForFieldName("function")?.text.includes("::") ? named(bottom.childForFieldName("arguments"))[0] : undefined;
    let verbs: Method[] = [];
    let pathArg: SyntaxNode | undefined;
    let framework = "axum";
    if (HTTP_VERBS[m]) {
      // web::resource("/p").get(h).post(h2)
      if (!resourcePath || args.length !== 1 || !this.isResourceInChainDirect(recv)) return;
      verbs = [{ name: HTTP_VERBS[m] }];
      framework = "actix-web";
    } else if (resourcePath && (m === "route" || m === "to") && args.length === 1) {
      // web::resource("/p").route(web::get().to(h)) / .to(h)
      if (m === "route" && this.isResourceInChainDirect(recv)) verbs = this.actixVerb(args[0]) ?? [ANY];
      else if (m === "to" && this.isResourceInChainDirect(recv)) verbs = [ANY];
      else return;
      framework = "actix-web";
      pathArg = undefined;
    } else if (m === "route" && args.length === 2) {
      const av = this.actixVerb(args[1]);
      if (av) {
        verbs = av;
        framework = "actix-web";
      } else {
        verbs = this.axumVerbs(args[1]);
        if (!verbs.length) return;
      }
      pathArg = args[0];
    } else if (m === "route_service" && args.length === 2) {
      verbs = [ANY];
      pathArg = args[0];
    } else return;
    if (this.routes.isTest(this.f.abs, n)) return;
    const prefixes = this.routes.ofChain(this.f.abs, n);
    const locals = pathArg ? resolveAll(this.f, [pathArg], () => this.f.resolve(pathArg)) : [emptyResolved()];
    for (const p of prefixes) for (const local of locals) for (const v of verbs) this.route(v, joinPrefix(p, local), pathArg ?? resourcePath!, pathArg ?? n, framework);
  }

  /** The receiver chain of a `.route()` / `.to()` call is `web::resource(..)` with only builder calls between. */
  private isResourceInChainDirect(recv: SyntaxNode): boolean {
    const { calls } = chainCalls(recv);
    return calls.every((c) => !/^(?:service|nest|merge|configure)$/.test(c.name));
  }

  /** Methods an expression names, one per value it can have; ANY with a note when it is not known. */
  private methods(expr: SyntaxNode | undefined): Method[] {
    const what = expr?.text.replace(/\s+/g, " ").slice(0, 40);
    const unknown: Method = { name: "ANY", note: `HTTP method not statically resolvable${what ? ` (${what})` : ""}` };
    if (!expr) return [unknown];
    const out = origins(this.f, expr).flatMap((o): Method[] => {
      let n = this.f.unwrap(o.node);
      let note = o.note ?? (o.node.id === expr.id ? undefined : `const ${what}`);
      const constant = n.type === "identifier" && !IS_METHOD.test(n.text) ? this.f.constNode(n.text) : undefined;
      if (constant && /^[A-Z]/.test(n.text)) [n, note] = [this.f.unwrap(constant), `const ${n.text}`];
      const text = n.text.replace(/\s+/g, "");
      const custom = /(?:^|::)Method::from_bytes\(b"([A-Z]+)"\)$/.exec(text)?.[1];
      const names = custom ? [custom] : METHOD_EXPR.test(text) ? [...text.matchAll(new RegExp(String.raw`\b(?:${METHOD})\b`, "g"))].map((m) => m[0]) : [];
      return names.length ? names.map((name) => ({ name, ...(note ? { note } : {}) })) : [unknown];
    });
    return out.filter((m, i) => out.findIndex((x) => x.name === m.name) === i);
  }

  /** actix `web::get()` / `web::post().to(h)` / `web::method(Method::X)` -> verb; undefined if not actix. */
  private actixVerb(expr: SyntaxNode): Method[] | undefined {
    const { bottom, calls } = chainCalls(this.f.unwrap(expr));
    const fn = bottom.type === "call_expression" ? bottom.childForFieldName("function") : null;
    if (fn?.type !== "scoped_identifier" || !/(?:^|::)web$/.test(fn.childForFieldName("path")?.text ?? "")) return undefined;
    if (!calls.some((c) => c.name === "to")) return undefined;
    const nm = fn.childForFieldName("name")?.text ?? "";
    if (HTTP_VERBS[nm]) return [{ name: HTTP_VERBS[nm] }];
    const mc = calls.find((c) => c.name === "method");
    if (nm !== "method" && !mc) return [ANY];
    return this.methods(nm === "method" ? named(bottom.childForFieldName("arguments"))[0] : mc?.args[0]);
  }

  /** axum method router: `get(h)`, `routing::get(h).post(h2)`, `on(MethodFilter::GET, h)`, `any(h)`, `get_service(s)`. */
  private axumVerbs(expr: SyntaxNode): Method[] {
    const { bottom, calls } = chainCalls(this.f.unwrap(expr));
    const names = [{ name: calleeName(bottom) ?? "", args: named(bottom.childForFieldName("arguments")) }, ...calls];
    const out: Method[] = [];
    for (const c of names) {
      const nm = c.name.replace(/_service$/, "");
      if (HTTP_VERBS[nm]) out.push({ name: HTTP_VERBS[nm] });
      else if (nm === "any") out.push(ANY);
      else if (nm === "on" && c.args[0]) out.push(...this.methods(c.args[0]));
      else if (c === names[0]) return [];
    }
    return out.filter((m, i) => out.findIndex((x) => x.name === m.name) === i);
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
      let methods: Method[] = HTTP_VERBS[verb] ? [{ name: HTTP_VERBS[verb] }] : [];
      if (verb === "route") {
        const txt = tt?.text ?? "";
        // actix-web `method = "GET"`, Rocket `route(GET, uri = "/p")` and `method = GET`
        const given = [...txt.matchAll(/\bmethod\s*=\s*("?)([\w:]+)\1/g)].map((m) => ({ quoted: !!m[1], text: m[2] }));
        const first = /^\(\s*([\w:]+)\s*,/.exec(txt)?.[1];
        if (first) given.push({ quoted: false, text: first });
        for (const g of given) {
          const name = g.quoted ? g.text.toUpperCase() : g.text.split("::").pop()!;
          methods.push(g.quoted || IS_METHOD.test(name) ? { name } : { name: "ANY", note: `HTTP method not statically resolvable (${g.text})` });
        }
        if (!methods.length) methods = [ANY];
      }
      const fw = rocket || path.startsWith("rocket::") ? "rocket" : "actix-web";
      const prefixes = this.routes.ofHandler(f.abs, fnNode);
      const local = f.resolve(lit);
      for (const p of prefixes) for (const m of methods) this.route(m, joinPrefix(p, local), lit, item, fw);
    }
  }

  private isRocket(): boolean {
    for (const segs of this.imports.values()) if (segs[0] === "rocket") return true;
    return /#\[macro_use\]\s*extern\s+crate\s+rocket/.test(this.f.source);
  }

  private route(method: Method, at0: Resolved, pathNode: SyntaxNode, at: SyntaxNode, framework: string) {
    const full = method.note ? { ...at0, notes: [...at0.notes, method.note] } : at0;
    const r = { ...full, text: routeTemplate(full.text) };
    const t = toHttpTarget(r, pathNode.text, true);
    if (t.confidence === "exact" && full.problems.length) Object.assign(t, { confidence: "inferred", reasons: [...full.problems] });
    const fact: RouteFact = {
      method: method.name,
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
