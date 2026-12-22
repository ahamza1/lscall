import { registerLanguage } from "./registry.js";
import { named, kwargsRecord, type CallInfo, type SitterFile, type SyntaxNode } from "./sitter.js";
import { toHttpTarget } from "./semantic.js";
import type { LangBindingFact, LangFileFacts, LanguageExtractInput } from "./index.js";
import { lookupProtoService } from "./proto-index.js";
import { canonicalSqlName } from "../../core/canonical.js";
import type { ExtractContext } from "../types.js";
import { camelize, tableize } from "./ruby-inflect.js";
import { concat, lexicalScope, LiteralView, ResolvedView, rubyHooks, RubyProject } from "./ruby-project.js";
import { RubyRoutes } from "./ruby-routes.js";
import { alternatives, expandFacts, isHot, origins, resolveAll } from "./ruby-rust-values.js";
import { accessOf, handleOf, isHandle, isSequelDb, mayHandOut, SEQUEL_CONNECT, SEQUEL_VALUE, staysHandle } from "./ruby-handles.js";
import { readsOther, rubySdkFacts } from "./ruby-sdk.js";

export { pluralize, singularize, tableize, underscore } from "./ruby-inflect.js";

/**
 * Ruby language pack: tree-sitter `ruby` grammar -> LangFileFacts.
 *
 * Generic facts (for rules/ruby.yaml, pack-level `languages: [rb]`):
 *   imports   `require "x"` / `require_relative "x"` (kind require, importedName "default").
 *   modules   Ruby has no import binding: a constant path IS the import. Every call rooted at a
 *             constant path binds to an implicit import whose `module` is the leading constant path
 *             joined with `::` (`Aws::S3::Client.new` -> module "Aws::S3::Client", importedName
 *             "Client"; `Stripe::Charge.create` -> module "Stripe::Charge", calleePath ["create"]).
 *             Rules therefore list `X` and `X::*` as importPrefix.
 *   bindings  `x = Const.new(...)` / `x = Const.factory(...)` (origin factory; ctorName = constant name
 *             for `.new`, else the last callee segment), `y = x.m(...)` derived, aliases; targets are
 *             locals (method/block/class scope), `@ivars` / `@@cvars` (class scope), `$globals` and
 *             CONSTANTS (file scope); `||=` counts as assignment. First block parameter of
 *             `Const.start|new|open(...) do |x|` is bound like `x = Const.new(...)`.
 *   creations every call rooted at a constant path (isNew for `.new`), plus synthetic ones:
 *             - ActiveRecord model classes: module "ActiveRecord", ctorName "Model", arg0 = table name
 *               (`self.table_name =` or the Rails convention: snake_case plural of the class name).
 *             - schema.rb / migrations `create_table "t"`: module "ActiveRecord::Schema", ctorName "create_table".
 *   calls     every call whose chain is rooted at a binding; `key: v` pairs -> kwargs (`kwarg:<key>`).
 *             Trailing `!` / `?` are stripped from calleePath segments (`create!` -> `create`) because
 *             the callPattern grammar has no such characters.
 *             ActiveRecord: a constant naming a model (scan-wide index of `class X < ApplicationRecord`)
 *             binds to module "ActiveRecord", ctorName "Model", ctorArgs [table]; `u = User.find(..)` /
 *             `User.new` / `create` / `find_by` / `first` / `last` give a ctorName "Record" binding. The reads of a
 *             chain with `from(..)` or `find_by_sql(..)` are left out: they do not read the model's table.
 *
 *             Mongo collections, Sequel datasets and Pub/Sub topics are bindings of their own: ./ruby-handles.ts.
 *
 *             A client is also followed through `attr_reader :client`, `def client; @client ||= X.new; end` and a
 *             parameter default (`client: X.new`).
 *
 * A variable assigned in several branches gives one fact per value it can have, inferred; a client that is one of two
 * libraries gives the calls of both: ./ruby-rust-values.ts.
 *
 * Semantic facts (-> factsToGraph):
 *   routes     Rails, Sinatra, Grape, Hanami with the prefixes of mounts in other files: ./ruby-routes.ts.
 *   httpCalls  Net::HTTP (`get|get_response|post|post_form(URI(...))`, `Net::HTTP::Get|Post|...new(uri)`,
 *              `Net::HTTP.new|start(host)` instances' get/post/...), Faraday (`Faraday.new(url:)` +
 *              verbs, `Faraday.get`), HTTParty (`HTTParty.get(url)`; classes `include HTTParty` with
 *              `base_uri` + `get('/x')` / `self.class.get`), RestClient (`RestClient.get`,
 *              `RestClient::Request.execute(method:, url:)`), http.rb (`HTTP.get`), Excon, Typhoeus.
 *              A method given as an argument (`run_request`, `send_request`, `execute(method:)`) that is not known is
 *              reported as ANY, inferred.
 *              `URI(x)` / `URI.parse(x)` / same-file `uri = URI(...)` are followed.
 *   producers / consumers
 *              Sidekiq: classes `include Sidekiq::Job|Worker` consume queue:sidekiq:<sidekiq_options
 *              queue, default "default">; `X.perform_async|perform_in|perform_at|perform_bulk`
 *              (`X.set(queue: q)` overrides) publish. ActiveJob: `< ApplicationJob|ActiveJob::Base`
 *              with `queue_as` -> queue:activejob:<q>; `X.perform_later`. The job queue of another file
 *              comes from a scan-wide regex index; unknown job classes -> "default" (inferred).
 *              Kafka: ruby-kafka / rdkafka / WaterDrop / Karafka `produce|produce_sync|produce_async|
 *              deliver_message(topic: t)`, `subscribe("t", ...)`, `each_message(topic: t)`, Karafka
 *              routing `topic :t do`, Racecar `subscribes_to "t"`.
 *              RabbitMQ (Bunny, same ids as amqplib): `ch.topic|fanout|direct|headers|exchange("x")
 *              .publish` -> queue:rabbitmq:<x>; `ch.default_exchange.publish(m, routing_key: k)` ->
 *              queue:rabbitmq:<k>; `ch.queue|quorum_queue|durable_queue|stream("q").publish|subscribe|pop`,
 *              `basic_publish`, `basic_consume`, `basic_get`; Sneakers `from_queue "q"`.
 *              stomp, EventBridge, Karafka producers in consumers: ./ruby-sdk.ts, which also finds raw SQL on
 *              ActiveRecord models and connections and on Sequel databases.
 *   rpcServers / rpcCalls
 *              grpc gem: `class S < Pkg::Svc::Service` (methods that are rpcs of Svc, snake_case ->
 *              CamelCase) and `stub = Pkg::Svc::Stub.new(...)` then `stub.say_hello(req)`.
 */

type Resolved = ReturnType<SitterFile["resolve"]>;
type Binding = LangBindingFact;
interface Reached {
  binding: Binding;
  path: string[];
  root: string;
}
interface CallParts {
  method: string;
  args: SyntaxNode[];
  kwargs: Map<string, SyntaxNode>;
}

const PG_MODULE = /^PG(?:::Connection)?$/;
const PG_CONNECT = /^(?:connect|open|async_connect)$/;
/** Module functions other than `new` that return a client. */
const connects = (module: string, method: string) => (PG_MODULE.test(module) && PG_CONNECT.test(method)) || (module === "Sequel" && SEQUEL_CONNECT.test(method));
const HTTP_VERBS = new Set(["get", "post", "put", "patch", "delete", "head", "options"]);
const SCOPE_TYPES = new Set(["method", "singleton_method", "class", "module", "singleton_class", "do_block", "block", "lambda"]);
const CLASS_TYPES = new Set(["class", "module", "singleton_class"]);
const isConst = (s: string) => /^[A-Z]/.test(s);
const stripBang = (s: string) => s.replace(/[!?]$/, "");

// ------------------------------------------------------------------ scan-wide index (models, jobs)

interface ModelInfo {
  table: string;
  /** true when table_name was set explicitly. */
  explicit: boolean;
  /** How table_name was resolved when it is no literal. */
  note?: string;
  /** Why table_name is not known. */
  problem?: string;
}
interface JobInfo {
  system: "sidekiq" | "activejob";
  /** null when queue_as / sidekiq_options queue is not a literal. */
  queue: string | null;
  explicit: boolean;
  file: string;
}
interface RubyIndex {
  models: Map<string, ModelInfo>;
  jobs: Map<string, JobInfo>;
  /** Abstract classes models inherit from. */
  bases: Set<string>;
  /** `<service> <NAME>` of constants that hold a Sequel database wherever the service assigns them. */
  sequel: Set<string>;
}
const indexCache = new WeakMap<ExtractContext, RubyIndex>();

const QUEUE_LIT = String.raw`(?::(\w+)|["']([\w.:-]+)["'])`;

/**
 * Regex index over every `.rb` file of the scan (class-level facts other files need): ActiveRecord
 * models (incl. STI subclasses of models, abstract classes excluded) and Sidekiq / ActiveJob job queues.
 */
function rubyIndex(ctx: ExtractContext, project: RubyProject): RubyIndex {
  let idx = indexCache.get(ctx);
  if (idx) return idx;
  idx = { models: new Map(), jobs: new Map(), bases: new Set(), sequel: new Set() };
  const classes: { name: string; sup?: string; body: string; file: string }[] = [];
  const notSequel = new Set<string>();
  for (const abs of ctx.files) {
    if (!abs.endsWith(".rb")) continue;
    let text: string;
    try {
      text = ctx.readText(abs);
    } catch {
      continue;
    }
    if (/\bSequel\b/.test(text)) for (const m of text.matchAll(/^[ \t]*([A-Z]\w*)[ \t]*(?:\|\|)?=[ \t]*(\S.*)$/gm)) if (SEQUEL_VALUE.test(m[2])) idx.sequel.add(`${ctx.serviceOf(abs)} ${m[1]}`);
    const re = /^[ \t]*class[ \t]+([A-Z][\w:]*)(?:[ \t]*<[ \t]*([A-Z][\w:]*))?/gm;
    const hits = [...text.matchAll(re)];
    hits.forEach((m, i) => {
      const end = i + 1 < hits.length ? hits[i + 1].index! : text.length;
      classes.push({ name: m[1].split("::").pop()!, sup: m[2], body: text.slice(m.index!, end), file: abs });
    });
  }
  if (idx.sequel.size) {
    for (const abs of ctx.files) {
      if (!abs.endsWith(".rb")) continue;
      for (const m of project.text(abs).matchAll(/^[ \t]*([A-Z]\w*)[ \t]*(?:\|\|)?=[ \t]*([^\s=~>].*)$/gm)) if (!SEQUEL_VALUE.test(m[2])) notSequel.add(`${ctx.serviceOf(abs)} ${m[1]}`);
    }
    for (const k of notSequel) idx.sequel.delete(k);
  }
  /** `self.table_name = "sales.orders"`: a literal, a constant, or not known. */
  const ownTable = (c: { name: string; body: string; file: string }): ModelInfo | undefined => {
    if (!/\bself\.table_name\s*=[^=~]/.test(c.body)) return undefined;
    const f = project.file(c.file);
    const at = (f?.nodesOfType("assignment") ?? []).find((n) => n.childForFieldName("left")?.text === "self.table_name" && lexicalScope(n).pop() === c.name);
    const value = at?.childForFieldName("right");
    if (!f || !value) return undefined;
    const r = f.resolve(value);
    if (r.problems.length || !r.text) return { table: "", explicit: true, problem: `table_name of ${c.name} not statically resolvable: ${value.text.slice(0, 60)}` };
    return { table: canonicalSqlName(r.text), explicit: true, ...(r.notes.length ? { note: r.notes.join("; ") } : {}) };
  };
  const AR_BASES = /^(?:::)?(?:ApplicationRecord|ActiveRecord::Base|PrimaryRecord|\w+Record)$/;
  for (let changed = true, guard = 0; changed && guard < 10; guard++) {
    changed = false;
    for (const c of classes) {
      if (!c.sup || idx.models.has(c.name)) continue;
      const supLast = c.sup.split("::").pop()!;
      const parent = idx.models.get(supLast);
      const isBase = AR_BASES.test(c.sup) && !/self\.abstract_class\s*=\s*true/.test(c.body) && c.name !== "ApplicationRecord";
      if (!isBase && !parent) continue;
      if (/self\.abstract_class\s*=\s*true/.test(c.body)) {
        idx.bases.add(c.name);
        continue;
      }
      idx.models.set(c.name, ownTable(c) ?? parent ?? { table: tableize(c.name), explicit: false });
      changed = true;
    }
  }
  for (const c of classes) {
    const sidekiq = /\binclude\s+(?:::)?Sidekiq::(?:Job|Worker)\b/.test(c.body);
    const aj = !!c.sup && /^(?:::)?(?:ApplicationJob|ActiveJob::Base)$/.test(c.sup);
    if (!sidekiq && !aj) continue;
    if (sidekiq) {
      const opt = /\bsidekiq_options\b[^\n]*/.exec(c.body)?.[0];
      const q = opt ? new RegExp(String.raw`(?:\bqueue:\s*|["']queue["']\s*=>\s*)${QUEUE_LIT}`).exec(opt) : null;
      const hasQ = !!opt && /queue/.test(opt);
      idx.jobs.set(c.name, { system: "sidekiq", queue: q ? (q[1] ?? q[2]) : hasQ ? null : "default", explicit: !!q, file: c.file });
    } else {
      const line = /\bqueue_as\b[^\n]*/.exec(c.body)?.[0];
      const q = line ? new RegExp(String.raw`queue_as\s*\(?\s*${QUEUE_LIT}`).exec(line) : null;
      idx.jobs.set(c.name, { system: "activejob", queue: q ? (q[1] ?? q[2]) : line ? null : "default", explicit: !!q, file: c.file });
    }
  }
  indexCache.set(ctx, idx);
  return idx;
}

const tableView = (model: string, m: ModelInfo) => new LiteralView(m.table, m.explicit ? m.note : `Rails table name convention (${model} -> ${m.table})`, m.problem);

const isAbsUrl = (s: string) => /^[a-z][a-z0-9+.-]*:\/\//i.test(s);

// ------------------------------------------------------------------ extractor

function extractRuby({ file, tree, abs, rel, service, ctx }: LanguageExtractInput): LangFileFacts {
  const project = RubyProject.of(ctx, tree); // rubyHooks looks it up
  const facts: LangFileFacts = {
    file: abs,
    rel,
    service,
    language: "rb",
    imports: [],
    bindings: [],
    creations: [],
    calls: [],
    routes: [],
    httpCalls: [],
    producers: [],
    consumers: [],
    rpcServers: [],
    rpcCalls: [],
  };
  const idx = rubyIndex(ctx, project);
  const src = file.source;

  // ------------------------------------------------------------ scopes & bindings
  const scopes = new Map<number, Map<string, Binding | null>>();
  const ctorOf = new Map<Binding, CallParts>();
  /** Derived bindings: the call that produced them (`ch.queue("q")` -> { method: "queue", args }). */
  const viaOf = new Map<Binding, CallParts>();
  const scopeNode = (n: SyntaxNode, kind: "local" | "class" | "file"): SyntaxNode => {
    if (kind === "file") return file.root;
    for (let p = n.parent; p; p = p.parent) if (kind === "class" ? CLASS_TYPES.has(p.type) : SCOPE_TYPES.has(p.type)) return p;
    return file.root;
  };
  const setScoped = (scope: SyntaxNode, name: string, b: Binding | null) => {
    let m = scopes.get(scope.id);
    if (!m) scopes.set(scope.id, (m = new Map()));
    m.set(name, b);
  };
  /** Binding made from an initializer expression, by node: tells which clients a variable can hold at a use. */
  const madeFrom = new Map<number, Binding>();
  const lookupAll = (name: string, at: SyntaxNode): Binding[] => {
    if (/^[@$a-z_]/.test(name) && at.text === name && isHot(file, at)) {
      const from = (alternatives(file, at) ?? []).flatMap((v) => (v.length === 1 && v[0] ? [madeFrom.get(v[0].id)] : [])).filter((b): b is Binding => !!b);
      if (from.length) return [...new Set(from)];
    }
    const b = lookupLast(name, at);
    return b ? [b] : [];
  };
  const lookup = (name: string, at: SyntaxNode): Binding | undefined => lookupAll(name, at)[0];
  const lookupLast = (name: string, at: SyntaxNode): Binding | undefined => {
    for (let p: SyntaxNode | null = at; p; p = p.parent) {
      const m = scopes.get(p.id);
      if (m && m.has(name)) return m.get(name) ?? undefined;
    }
    return undefined;
  };
  /** Names read through `attr_reader` / `attr_accessor`: `client` is `@client`. */
  const attrs = new Set([...src.matchAll(/^[ \t]*attr_(?:reader|accessor)\b(.*)$/gm)].flatMap((m) => [...m[1].matchAll(/:(\w+)/g)].map((x) => x[1])));
  const partsOf = (c: CallInfo): CallParts => ({
    method: c.chain?.path[c.chain.path.length - 1] ?? c.chain?.root ?? "",
    args: c.args,
    kwargs: new Map(c.kwargs.filter(([k], i, a) => a.findIndex(([x]) => x === k) === i)),
  });

  // implicit constant "imports" (one binding object per constant path) and ActiveRecord models
  const constBindings = new Map<string, Binding>();
  const constBinding = (path: string): Binding => {
    let b = constBindings.get(path);
    if (b) return b;
    const last = path.split("::").pop()!;
    const model = idx.models.get(last);
    if (model && !/^(?:ActiveRecord|ApplicationRecord)$/.test(path)) {
      const view = tableView(last, model);
      b = { name: path, module: "ActiveRecord", importedName: last, ctorName: "Model", ctorArgs: [view], origin: "import" };
    } else if (idx.sequel.has(`${service} ${last}`)) b = { name: path, module: "Sequel", importedName: "Sequel", ctorName: "connect", ctorArgs: [], origin: "factory" };
    else b = { name: path, module: path, importedName: last, ctorArgs: [], origin: "import" };
    constBindings.set(path, b);
    return b;
  };
  const isRecordClass = (name: string) => {
    const n = name.replace(/^::/, "");
    return n === "ActiveRecord::Base" || n === "ApplicationRecord" || idx.models.has(n.split("::").pop()!) || idx.bases.has(n.split("::").pop()!);
  };
  const isModel = (b: Binding | undefined) => !!b && b.module === "ActiveRecord" && b.ctorName === "Model";

  /** Resolve a chain to its binding: leading constant segments form the implicit import. */
  const resolveChain = (expr: SyntaxNode) => resolveChains(expr)[0] as Reached | undefined;
  const resolveChains = (expr: SyntaxNode): Reached[] => {
    // the outermost link that hands out a resource object: `client[:users].find(..)`
    const after: string[] = [];
    for (let n = file.unwrap(expr), a = accessOf(file, n); a; n = file.unwrap(a.receiver), a = accessOf(file, n)) {
      const { method, receiver, args } = a;
      if (args.length && mayHandOut(method)) {
        const from = resolveChains(receiver);
        const all = from.flatMap((h) => handleOf(file, { ...h, via: viaOf.get(h.binding)?.method }, method, args, n.text) ?? []);
        if (all.length) return staysHandle(all[0], after.slice(0, -1)) ? all.map((binding, i) => ({ binding, path: after, root: i ? `${binding.name}~${i}` : binding.name })) : [];
        // the links further in were tried by that call; an element of anything else is not followed
        return from.flatMap((h) => {
          const path = [...h.path, stripBang(method), ...after];
          return (method === "[]" && !isHandle(h.binding)) || !staysHandle(h.binding, path.slice(0, -1)) ? [] : [{ ...h, path }];
        });
      }
      after.unshift(stripBang(method));
    }
    const ch = file.chain(expr);
    if (!ch) return [];
    const segs = [ch.root, ...ch.path];
    if (isConst(ch.root.replace(/^::/, ""))) {
      let k = 1;
      while (k < segs.length && isConst(segs[k])) k++;
      const name = segs.slice(0, k).join("::").replace(/^::/, "");
      const b = lookup(name, ch.rootNode) ?? constBinding(name);
      return [{ binding: b, path: segs.slice(k), root: name }];
    }
    const all = lookupAll(ch.root, ch.rootNode);
    const own = !all.length && attrs.has(ch.root) ? lookup(`@${ch.root}`, ch.rootNode) : undefined;
    // the calls on each client are chains of their own for the rule matcher
    return (own ? [own] : all).map((binding, i) => ({ binding, path: ch.path, root: i ? `${ch.root}~${i}` : ch.root }));
  };

  const RECORD_FACTORIES = new Set(["new", "find", "find_by", "create", "first", "last", "find_or_create_by", "find_or_initialize_by", "build", "take", "sole", "find_sole_by"]);

  /** Binding produced by an initializer expression. */
  const analyzeInit = (name: string, init: SyntaxNode): Binding | undefined => {
    const e = file.unwrap(init);
    if (e.type === "element_reference") {
      const r = resolveChain(e);
      return r && !r.path.length ? { ...r.binding, name } : undefined;
    }
    if (e.type === "call") {
      const c = file.call(e);
      if (!c) return undefined;
      const r = resolveChain(e);
      if (!r) return undefined;
      const src = r.binding;
      if (!r.path.length && src.origin === "factory" && accessOf(file, e)) return { ...src, name };
      if (!staysHandle(src, r.path)) return undefined;
      if (isModel(src)) {
        if (r.path.length === 1 && r.path[0] === "connection") return { name, module: "ActiveRecord::Base", importedName: "Base", ctorName: "connection", ctorArgs: [], origin: "factory" };
        if (r.path.length === 1 && RECORD_FACTORIES.has(stripBang(r.path[0]))) return { name, module: "ActiveRecord", importedName: src.importedName, ctorName: "Record", ctorArgs: src.ctorArgs, origin: "derived" };
        return undefined;
      }
      if (src.origin === "import") {
        if (!r.path.length) return undefined; // `URI("...")`-style constant call
        const last = r.path[r.path.length - 1];
        const b: Binding = {
          name,
          module: src.module,
          importedName: src.importedName,
          ctorName: last === "new" ? src.importedName : last,
          ctorArgs: c.args.map((a) => file.view(a)),
          ...(c.kwargs.length ? { ctorKwargs: kwargsRecord(file, c) } : {}),
          origin: "factory",
        };
        ctorOf.set(b, partsOf(c));
        return b;
      }
      const b: Binding = { ...src, name, origin: "derived" };
      const ct = ctorOf.get(src);
      if (ct) ctorOf.set(b, ct);
      viaOf.set(b, partsOf(c));
      return b;
    }
    if (/^(?:identifier|constant|scope_resolution|instance_variable|class_variable|global_variable)$/.test(e.type)) {
      const r = resolveChain(e);
      if (!r || r.path.length) return undefined;
      const b: Binding = { ...r.binding, name, origin: r.binding.origin === "import" ? "import" : "alias" };
      const ct = ctorOf.get(r.binding);
      if (ct) ctorOf.set(b, ct);
      const via = viaOf.get(r.binding);
      if (via) viaOf.set(b, via);
      return b;
    }
    return undefined;
  };

  const bindTarget = (target: SyntaxNode, init: SyntaxNode) => {
    const t = target.type;
    const kind = t === "identifier" ? "local" : t === "instance_variable" || t === "class_variable" ? "class" : t === "constant" || t === "global_variable" ? "file" : undefined;
    if (!kind) return;
    const name = target.text;
    const scope = scopeNode(target, kind);
    let last: Binding | null = null;
    for (const o of origins(file, init)) {
      const b = analyzeInit(name, o.node);
      if (!b) continue;
      madeFrom.set(o.node.id, b);
      facts.bindings.push(b);
      last = b;
    }
    setScoped(scope, name, last);
  };

  // pass 1: imports, assignments, block parameters (document order)
  file.walk((n) => {
    switch (n.type) {
      case "assignment":
      case "operator_assignment": {
        const l = n.childForFieldName("left");
        const r = n.childForFieldName("right");
        if (l && r) bindTarget(l, r);
        return;
      }
      case "optional_parameter":
      case "keyword_parameter": {
        // `def initialize(client: Twilio::REST::Client.new)`
        const nm = n.childForFieldName("name");
        const v = n.childForFieldName("value");
        if (nm && v) bindTarget(nm, v);
        return;
      }
      case "call": {
        const m = n.childForFieldName("method")?.text;
        if (!n.childForFieldName("receiver") && (m === "require" || m === "require_relative")) {
          const a = named(n.childForFieldName("arguments"))[0];
          const s = a ? file.stringLiteral(a) : undefined;
          if (s) facts.imports.push({ module: s, kind: "require", importedName: "default", loc: file.loc(n) });
          return;
        }
        // `Net::HTTP.start(host) do |http|`, `Faraday.new(url) do |f|`: first block param ~ factory binding
        const blk = n.childForFieldName("block");
        if (blk && m === "with_connection" && /^(?:::)?[A-Z]\w*(?:::\w+)*(?:\.connection_pool)?$/.test(n.childForFieldName("receiver")?.text ?? "")) {
          const p = named(blk.childForFieldName("parameters"))[0];
          if (p?.type === "identifier" && isRecordClass(n.childForFieldName("receiver")!.text.replace(/\..*$/, ""))) setScoped(blk, p.text, { name: p.text, module: "ActiveRecord::Base", importedName: "Base", ctorName: "connection", ctorArgs: [], origin: "factory" });
          return;
        }
        if (!blk || !m || !/^(?:start|new|open|connect|transaction)$/.test(m)) return;
        const r = resolveChain(n);
        const p0 = named(blk.childForFieldName("parameters"))[0];
        if (r && m === "transaction") {
          // `conn.transaction { |c| c.exec(..) }` hands out the connection itself
          if (/^PG(?:::|$)/.test(r.binding.module) && p0?.type === "identifier") setScoped(blk, p0.text, { ...r.binding, name: p0.text });
          return;
        }
        if (m === "connect" && !connects(r?.binding.module ?? "", m)) return;
        if (!r || r.binding.origin !== "import" || isModel(r.binding) || r.path.length !== 1) return;
        const p = named(blk.childForFieldName("parameters"))[0];
        if (p?.type !== "identifier") return;
        const c = file.call(n)!;
        const b: Binding = { name: p.text, module: r.binding.module, importedName: r.binding.importedName, ctorName: r.binding.importedName, ctorArgs: c.args.map((a) => file.view(a)), ...(c.kwargs.length ? { ctorKwargs: kwargsRecord(file, c) } : {}), origin: "factory" };
        ctorOf.set(b, partsOf(c));
        setScoped(blk, p.text, b);
        facts.bindings.push(b);
        return;
      }
    }
  });

  // `def client; @client ||= X.new; end`: calls on `client` are calls on that value
  for (const n of file.nodesOfType(["method", "singleton_method"])) {
    const name = n.childForFieldName("name")?.text;
    const body = n.childForFieldName("body");
    const st = body?.type === "body_statement" ? named(body) : body ? [body] : [];
    if (!name || st.length !== 1 || n.childForFieldName("parameters")) continue;
    const value = /^(?:assignment|operator_assignment)$/.test(st[0].type) ? st[0].childForFieldName("right") : st[0];
    const b = value ? analyzeInit(name, value) : undefined;
    if (b && b.origin === "factory") setScoped(scopeNode(n, "class"), name, b);
  }

  // pass 2: call facts + creations
  const callNodes = file.nodesOfType("call");
  const resolved = new Map<number, ({ info: CallInfo } & Reached)[]>();
  const inlineFactories = new Map<number, Binding>();
  for (const n of callNodes) {
    const info = file.call(n);
    if (!info) continue;
    const reached = resolveChains(n);
    for (let [i, r] of reached.entries()) {
      const names = reached.length > 1 ? r.binding.ctorArgs[0] : undefined;
      const picked = !!names && isHandle(r.binding);
      if (picked) {
        // `t = x ? ps.topic("a") : ps.topic("b")`: one resource per branch
        const v = names.resolveString(ctx);
        r = { ...r, binding: { ...r.binding, ctorArgs: [new ResolvedView(names.text, { ...v, notes: [...v.notes, `one of ${reached.length} values of ${r.root.replace(/~\d+$/, "")}`] })] } };
      }
      // `Const.new(...).m(...)`: the call continues on an inline factory binding
      const ni = r.binding.origin === "import" && !isModel(r.binding) ? r.path.findIndex((s) => s === "new" || connects(r.binding.module, s)) : -1;
      if (ni >= 0 && ni < r.path.length - 1) {
        let inner: SyntaxNode | null = n;
        for (let k = r.path.length - 1; k > ni && inner; k--) inner = inner.childForFieldName("receiver");
        const ic = inner && inner.type === "call" ? file.call(inner) : undefined;
        if (ic) {
          let b = inlineFactories.get(inner!.id);
          if (!b) {
            b = { name: inner!.text.slice(0, 60), module: r.binding.module, importedName: r.binding.importedName, ctorName: r.binding.importedName, ctorArgs: ic.args.map((a) => file.view(a)), ...(ic.kwargs.length ? { ctorKwargs: kwargsRecord(file, ic) } : {}), origin: "factory" };
            ctorOf.set(b, partsOf(ic));
            inlineFactories.set(inner!.id, b);
          }
          r = { binding: b, path: r.path.slice(ni + 1), root: r.root };
        }
      }
      resolved.set(n.id, [...(resolved.get(n.id) ?? []), { info, ...r }]);
      const path = r.path.map(stripBang);
      if (isModel(r.binding) && readsOther(file, n)) continue;
      facts.calls.push({
        root: r.root,
        binding: r.binding,
        calleePath: path,
        args: info.args.map((a) => file.view(a)),
        ...(info.kwargs.length ? { kwargs: kwargsRecord(file, info) } : {}),
        isNew: info.isNew,
        // the rule matcher keeps one edge per place
        loc: picked ? { ...file.loc(n), column: file.loc(n).column + i } : file.loc(n),
      });
      if (r.binding.origin === "import" && !isModel(r.binding) && path.length) {
        const b = r.binding;
        const last = path[path.length - 1];
        facts.creations.push({
          module: b.module,
          importedName: b.importedName,
          ctorName: last === "new" ? b.importedName : last,
          args: info.args.map((a) => file.view(a)),
          ...(info.kwargs.length ? { kwargs: kwargsRecord(file, info) } : {}),
          isNew: last === "new",
          loc: file.loc(n),
        });
      }
    }
  }

  // ActiveRecord model classes (synthetic creation) and schema.rb / migration tables
  for (const cls of file.nodesOfType("class")) {
    const name = cls.childForFieldName("name")?.text.split("::").pop();
    const m = name ? idx.models.get(name) : undefined;
    if (!name || !m) continue;
    const sup = cls.childForFieldName("superclass");
    if (!sup) continue;
    facts.creations.push({ module: "ActiveRecord", importedName: name, ctorName: "Model", args: [tableView(name, m)], isNew: false, loc: file.loc(cls) });
  }
  if (/(?:^|\/)db\/(?:schema\.rb$|migrate\/)/.test(rel) || /ActiveRecord::(?:Schema|Migration)/.test(src)) {
    for (const n of callNodes) {
      if (n.childForFieldName("receiver") || n.childForFieldName("method")?.text !== "create_table") continue;
      const a = named(n.childForFieldName("arguments"))[0];
      if (!a || a.type === "pair") continue;
      facts.creations.push({ module: "ActiveRecord::Schema", importedName: "create_table", ctorName: "create_table", args: [file.view(a)], isNew: false, loc: file.loc(n) });
    }
  }

  // ------------------------------------------------------------ helpers for semantics
  const valueOf = (node: SyntaxNode, r: Resolved) => {
    const dyn = r.problems.length > 0 || r.text.includes("${") || r.text === "";
    const reasons = [...r.notes, ...r.problems];
    return {
      topic: dyn ? null : r.text,
      confidence: dyn ? ("dynamic" as const) : r.notes.length ? ("inferred" as const) : ("exact" as const),
      reason: dyn ? `topic not statically resolvable: ${node.text.slice(0, 80)}${reasons.length ? ` (${reasons.join("; ")})` : ""}` : reasons.join("; ") || undefined,
      evidence: r.evidence && r.evidence.length ? r.evidence : undefined,
    };
  };
  const message = (kind: "producers" | "consumers", system: string, node: SyntaxNode | undefined, at: SyntaxNode, framework: string) => {
    if (!node) {
      facts[kind].push({ system, topic: null, confidence: "dynamic", reason: `${system} topic argument missing`, loc: file.loc(at), framework });
      return;
    }
    for (const r of resolveAll(file, [node], () => file.resolve(node))) {
      const v = valueOf(node, r);
      facts[kind].push({ system, topic: v.topic, confidence: v.confidence, reason: v.reason, evidence: v.evidence, loc: file.loc(at), framework });
    }
  };
  const kw = (c: CallInfo, name: string) => c.kwargs.find(([k]) => k === name)?.[1];
  const methodOf = (n: SyntaxNode) => n.childForFieldName("method")?.text ?? "";
  const argsOf = (n: SyntaxNode) => file.call(n)?.args ?? [];
  const blockBody = (n: SyntaxNode): SyntaxNode | undefined => n.childForFieldName("block")?.childForFieldName("body") ?? undefined;
  const strings = (node: SyntaxNode | undefined): string[] => {
    if (!node) return [];
    const u = file.unwrap(node);
    if (u.type === "array" || u.type === "symbol_array" || u.type === "string_array") {
      return named(u).map((e) => (e.type === "bare_symbol" || e.type === "bare_string" ? e.text : file.stringLiteral(e))).filter((s): s is string => !!s);
    }
    const s = file.stringLiteral(u);
    return s !== undefined ? [s] : [];
  };

  /** URL resolution following `URI(x)`, `URI.parse(x)`, `URI.join(a, b)`, `uri.path` and same-file locals. */
  const resolveUrl = (node: SyntaxNode, depth = 0): Resolved => {
    const u = file.unwrap(node);
    if (depth < 4) {
      if (u.type === "call") {
        const c = file.call(u);
        const txt = c?.chain ? [c.chain.root, ...c.chain.path].join(".") : "";
        if ((txt === "URI" || txt === "URI.parse" || txt === "Kernel.URI") && c!.args[0]) return resolveUrl(c!.args[0], depth + 1);
        if (txt === "URI.join" && c!.args.length) return c!.args.map((a) => resolveUrl(a, depth + 1)).reduce(concat);
        const recv = u.childForFieldName("receiver");
        if (recv && !c?.args.length && /^(?:path|request_uri|to_s)$/.test(methodOf(u))) return resolveUrl(recv, depth + 1);
      }
      if (u.type === "identifier" || u.type === "instance_variable") {
        const from = origins(file, u);
        if (from.length === 1 && from[0].node.id !== u.id && file.unwrap(from[0].node).type === "call") {
          const r = resolveUrl(from[0].node, depth + 1);
          if (r.problems.length === 0) return { ...r, notes: [`const ${u.text}`, ...r.notes] };
        }
      }
    }
    return file.resolve(node);
  };
  /** Request with a method given as an argument: one per value it can have, ANY for one that is not known. */
  const httpRequest = (methodNode: SyntaxNode | undefined, urlNode: SyntaxNode | undefined, at: SyntaxNode, framework: string, baseNode?: SyntaxNode) => {
    for (const r of methodNode ? resolveAll(file, [methodNode], () => file.resolve(methodNode)) : [undefined]) {
      const known = !!r && !r.problems.length && /^[A-Za-z]+$/.test(r.text);
      const from = facts.httpCalls.length;
      httpCall(known ? r.text.toUpperCase() : "ANY", urlNode, at, framework, baseNode);
      const why = known ? r.notes : [`HTTP method not statically resolvable${methodNode ? `: ${methodNode.text.slice(0, 60)}` : ""}`];
      if (!why.length) continue;
      for (const h of facts.httpCalls.slice(from)) {
        h.reason = [h.reason, ...why].filter(Boolean).join("; ");
        if (h.confidence === "exact") h.confidence = "inferred";
      }
    }
  };
  const httpCall = (method: string, urlNode: SyntaxNode | undefined, at: SyntaxNode, framework: string, baseNode?: SyntaxNode) => {
    const baseOf = () => (baseNode ? resolveUrl(baseNode) : undefined);
    const base = baseNode && !urlNode ? baseOf() : undefined;
    if (!urlNode) {
      if (base && base.text) {
        const t = toHttpTarget(base, base.text);
        facts.httpCalls.push({ method, path: t.path, confidence: t.confidence, reason: t.reasons.join("; ") || undefined, evidence: base.evidence?.length ? base.evidence : undefined, loc: file.loc(at), framework });
        return;
      }
      facts.httpCalls.push({ method, path: null, confidence: "dynamic", reason: `${framework}: request without URL`, loc: file.loc(at), framework });
      return;
    }
    const url = () => {
      const ur = resolveUrl(urlNode);
      const before = isAbsUrl(ur.text) ? undefined : baseOf();
      return before ? concat(before, ur) : ur;
    };
    for (const full of resolveAll(file, baseNode ? [baseNode, urlNode] : [urlNode], url)) {
      const t = toHttpTarget(full, urlNode.text);
      facts.httpCalls.push({ method, path: t.path, confidence: t.confidence, reason: t.reasons.join("; ") || undefined, evidence: full.evidence?.length ? full.evidence : undefined, loc: file.loc(at), framework });
    }
  };
  const handledHttp = new Set<number>();

  // ------------------------------------------------------------ routes
  facts.routes.push(...RubyRoutes.of(ctx, tree).routesOf(abs));
  // Karafka routing uses the same `routes.draw do` form
  const drawBlocks = callNodes.filter((n) => methodOf(n) === "draw" && n.childForFieldName("block") && /\broutes$/.test(n.childForFieldName("receiver")?.text ?? ""));
  const inDraw = (n: SyntaxNode) => drawBlocks.some((d) => n.startIndex >= d.startIndex && n.endIndex <= d.endIndex);

  // ------------------------------------------------------------ HTTParty classes
  for (const cls of file.nodesOfType("class")) {
    const body = cls.childForFieldName("body");
    const stmts = named(body);
    const incl = stmts.some((s) => s.type === "call" && methodOf(s) === "include" && !s.childForFieldName("receiver") && argsOf(s).some((a) => a.text === "HTTParty"));
    if (!incl) continue;
    const clsName = cls.childForFieldName("name")?.text ?? "";
    const bu = stmts.find((s) => s.type === "call" && methodOf(s) === "base_uri" && !s.childForFieldName("receiver"));
    const baseNode = bu ? argsOf(bu)[0] : undefined;
    for (const n of file.nodesOfType("call", cls)) {
      const m = methodOf(n);
      if (!HTTP_VERBS.has(m)) continue;
      const recv = n.childForFieldName("receiver");
      if (recv && !(recv.type === "self" || recv.text === "self.class" || recv.text === clsName)) continue;
      // skip calls inside nested classes that are not this one
      let owner: SyntaxNode | null = n.parent;
      while (owner && owner.type !== "class") owner = owner.parent;
      if (owner?.id !== cls.id) continue;
      handledHttp.add(n.id);
      httpCall(m.toUpperCase(), argsOf(n)[0], n, "httparty", baseNode);
    }
  }

  // ------------------------------------------------------------ calls: http clients, kafka, bunny, grpc
  const MODULE_CLIENTS: Record<string, string> = { HTTParty: "httparty", RestClient: "rest-client", Faraday: "faraday", HTTP: "http.rb", Excon: "excon", Typhoeus: "typhoeus", HTTPX: "httpx" };
  const KAFKA_MOD = /^(?:Kafka|Rdkafka|WaterDrop|Karafka)(?:::|$)/;
  const KAFKA_PRODUCE = new Set(["produce", "produce_sync", "produce_async", "deliver_message", "deliver_message_async"]);

  for (const n of callNodes) {
    if (handledHttp.has(n.id)) continue;
    for (const r of resolved.get(n.id) ?? []) {
      const { info: c, binding: b } = r;
      const path = r.path.map(stripBang);
      const last = path[path.length - 1];
      const mod = b.module;

      // --- module-level HTTP clients: HTTParty.get(url), RestClient.post(url, body), HTTP.headers(..).get(url)
      const client = MODULE_CLIENTS[mod];
      if (client && b.origin === "import") {
        if ((path.length === 1 || (client === "http.rb" && path.length > 1)) && HTTP_VERBS.has(last)) {
          httpCall(last.toUpperCase(), c.args[0] ?? kw(c, "url"), n, client);
          continue;
        }
        if (client === "http.rb" && last === "request" && c.args.length >= 2) {
          httpRequest(c.args[0], c.args[1], n, client);
          continue;
        }
      }
      if (mod === "RestClient::Request" && last === "execute") {
        httpRequest(kw(c, "method"), kw(c, "url"), n, "rest-client");
        continue;
      }
      if (mod === "Typhoeus::Request" && last === "new" && c.args[0]) {
        const mNode = kw(c, "method");
        if (mNode) httpRequest(mNode, c.args[0], n, "typhoeus");
        else httpCall("GET", c.args[0], n, "typhoeus");
        continue;
      }
      // --- Faraday connection: conn = Faraday.new(url: base); conn.get("/x")
      if (mod === "Faraday" && b.origin !== "import" && b.ctorName === "Faraday" && path.length === 1 && (HTTP_VERBS.has(last) || (last === "run_request" && c.args.length >= 2))) {
        const ct = ctorOf.get(b);
        const baseNode = ct?.kwargs.get("url") ?? ct?.args[0];
        const base = baseNode && file.unwrap(baseNode).type !== "hash" ? baseNode : undefined;
        if (last === "run_request") httpRequest(c.args[0], c.args[1], n, "faraday", base);
        else httpCall(last.toUpperCase(), c.args[0] ?? kw(c, "url"), n, "faraday", base);
        continue;
      }
      // --- Net::HTTP
      if (mod === "Net::HTTP" && b.origin === "import" && path.length === 1) {
        const fn = path[0];
        const method = /^(?:get|get_response|get_print)$/.test(fn) ? "GET" : /^(?:post|post_form)$/.test(fn) ? "POST" : undefined;
        if (method) {
          // Net::HTTP.get(URI(url)) | Net::HTTP.get("host", "/path")
          const a0 = c.args[0];
          const hostForm = method === "GET" && c.args.length >= 2 && !!a0 && file.unwrap(a0).type === "string" && !isAbsUrl(file.stringLiteral(a0) ?? "");
          httpCall(method, hostForm ? c.args[1] : a0, n, "net-http");
          continue;
        }
      }
      if (/^Net::HTTP::(?:Get|Post|Put|Patch|Delete|Head|Options)$/.test(mod) && b.origin === "import" && last === "new" && path.length === 1) {
        httpCall(b.importedName.toUpperCase(), c.args[0], n, "net-http");
        continue;
      }
      if (mod === "Net::HTTP" && b.origin !== "import" && b.ctorName === "HTTP" && path.length === 1 && HTTP_VERBS.has(last)) {
        httpCall(last.toUpperCase(), c.args[0], n, "net-http");
        continue;
      }

      if (mod === "Net::HTTP" && b.origin !== "import" && b.ctorName === "HTTP" && path.length === 1 && last === "send_request" && c.args.length >= 2) {
      httpRequest(c.args[0], c.args[1], n, "net-http");
      continue;
    }

    // --- Kafka (ruby-kafka, rdkafka, WaterDrop, Karafka.producer)
      if (KAFKA_MOD.test(mod) && path.length >= 1) {
        const fw = mod.startsWith("Rdkafka") ? "rdkafka" : mod.startsWith("WaterDrop") || mod.startsWith("Karafka") ? "waterdrop" : "ruby-kafka";
        if (KAFKA_PRODUCE.has(last)) {
          message("producers", "kafka", kw(c, "topic"), n, fw);
          continue;
        }
        if (last === "subscribe" && b.origin !== "import") {
          const topics = c.args.filter((a) => file.unwrap(a).type !== "hash");
          if (!topics.length) message("consumers", "kafka", undefined, n, fw);
          for (const t of topics) message("consumers", "kafka", t, n, fw);
          continue;
        }
        if (last === "each_message" || last === "each_batch") {
          const t = kw(c, "topic");
          if (t) {
            message("consumers", "kafka", t, n, fw);
            continue;
          }
        }
      }

      // --- Sneakers.publish(msg, to_queue: "q")
      if (mod === "Sneakers" && last === "publish") {
        message("producers", "rabbitmq", kw(c, "to_queue"), n, "sneakers");
        continue;
      }

      // --- gRPC client: stub = Pkg::Svc::Stub.new(...); stub.say_hello(req)
      if (b.origin !== "import" && b.ctorName === "Stub" && /::Stub$/.test(mod) && path.length === 1) {
        const segs = mod.split("::");
        const short = segs[segs.length - 2];
        if (!short) continue;
        const rpc = camelize(path[0]);
        const p = lookupProtoService(ctx, short);
        if (p.rpcs.size && !p.rpcs.has(rpc)) continue;
        const reason = p.reason ?? (p.rpcs.size ? undefined : `rpc ${rpc} not confirmed by a .proto`);
        facts.rpcCalls.push({ service: p.fqn, method: rpc, confidence: reason ? "inferred" : "exact", ...(reason ? { reason } : {}), loc: file.loc(n), framework: "grpc" });
        continue;
      }
    }
  }

  // --- Bunny (RabbitMQ): publish / subscribe / pop on exchanges & queues
  const BUNNY = /^Bunny(?:::|$)/;
  const isDefaultExchange = (a: SyntaxNode | undefined) => !!a && file.stringLiteral(a) === "";
  for (const n of callNodes) {
    // channel.basic_publish(payload, exchange, routing_key) / basic_consume(queue, ..) / basic_get(queue)
    const r = resolved.get(n.id)?.[0];
    if (!r || !/^Bunny(?:::|$)/.test(r.binding.module)) continue;
    const last = r.path[r.path.length - 1];
    const a = r.info.args;
    if (last === "basic_publish" && a.length >= 3) message("producers", "rabbitmq", isDefaultExchange(a[1]) ? a[2] : a[1], n, "bunny");
    else if ((last === "basic_consume" || last === "basic_get") && a[0]) message("consumers", "rabbitmq", a[0], n, "bunny");
  }
  const viaFor = (recv: SyntaxNode): CallParts[] => {
    const u = file.unwrap(recv);
    const all = resolveChains(u).filter((r) => BUNNY.test(r.binding.module));
    if (u.type === "call") return all.length ? [partsOf(file.call(u)!)] : [];
    return all.flatMap((r) => (r.path.length ? [] : (viaOf.get(r.binding) ?? [])));
  };
  for (const n of callNodes) {
    const m = methodOf(n);
    if (!/^(?:publish|subscribe|pop)$/.test(m)) continue;
    const recv = n.childForFieldName("receiver");
    const c = file.call(n)!;
    const key = kw(c, "routing_key") ?? kw(c, "key");
    for (const via of recv ? viaFor(recv) : []) {
      const vm = via.method;
      if (m === "publish" && /^(?:topic|fanout|direct|headers|exchange)$/.test(vm)) message("producers", "rabbitmq", isDefaultExchange(via.args[0]) ? key : via.args[0], n, "bunny");
      else if (m === "publish" && vm === "default_exchange") message("producers", "rabbitmq", key, n, "bunny");
      else if (/^(?:(?:quorum_|durable_)?queue|stream)$/.test(vm)) message(m === "publish" ? "producers" : "consumers", "rabbitmq", via.args[0], n, "bunny");
    }
  }

  // --- receiverless class DSLs: Sneakers from_queue, Racecar subscribes_to, Karafka routing `topic :x`
  for (const n of callNodes) {
    if (n.childForFieldName("receiver")) continue;
    const m = methodOf(n);
    if (m === "from_queue" && /Sneakers/.test(src)) message("consumers", "rabbitmq", argsOf(n)[0], n, "sneakers");
    else if (m === "subscribes_to" && /Racecar/.test(src)) for (const a of argsOf(n).filter((x) => file.unwrap(x).type !== "hash")) message("consumers", "kafka", a, n, "racecar");
    else if (m === "topic" && /Karafka/.test(src) && inDraw(n) && n.childForFieldName("block")) message("consumers", "kafka", argsOf(n)[0], n, "karafka");
  }

  // ------------------------------------------------------------ Sidekiq / ActiveJob
  for (const cls of file.nodesOfType("class")) {
    const name = cls.childForFieldName("name")?.text.split("::").pop();
    const j = name ? idx.jobs.get(name) : undefined;
    if (!j || j.file !== abs) continue;
    const system = j.system;
    facts.consumers.push(
      j.queue === null
        ? { system, topic: null, confidence: "dynamic", reason: `${system} queue of ${name} not statically resolvable`, loc: file.loc(cls), framework: system }
        : { system, topic: j.queue, confidence: "exact", loc: file.loc(cls), framework: system },
    );
  }
  const ENQ_SIDEKIQ = new Set(["perform_async", "perform_in", "perform_at", "perform_bulk"]);
  for (const n of callNodes) {
    const m = stripBang(methodOf(n));
    const sk = ENQ_SIDEKIQ.has(m);
    if (!sk && m !== "perform_later") continue;
    let recv = n.childForFieldName("receiver");
    let override: SyntaxNode | undefined;
    if (recv?.type === "call" && methodOf(recv) === "set") {
      override = kw(file.call(recv)!, "queue");
      recv = recv.childForFieldName("receiver");
    }
    if (!recv || (recv.type !== "constant" && recv.type !== "scope_resolution")) continue;
    const cls = recv.text.split("::").pop()!;
    const j = idx.jobs.get(cls);
    const system = sk ? "sidekiq" : "activejob";
    if (override) {
      message("producers", system, override, n, system);
      continue;
    }
    if (j && j.system === system) {
      facts.producers.push(
        j.queue === null
          ? { system, topic: null, confidence: "dynamic", reason: `${system} queue of ${cls} not statically resolvable`, loc: file.loc(n), framework: system }
          : { system, topic: j.queue, confidence: "exact", loc: file.loc(n), framework: system },
      );
    } else {
      facts.producers.push({ system, topic: "default", confidence: "inferred", reason: `${system} job class ${cls} not found in the scan; default queue assumed`, loc: file.loc(n), framework: system });
    }
  }

  // ------------------------------------------------------------ gRPC servers: class S < Pkg::Svc::Service
  const served = new Set<string>();
  for (const cls of file.nodesOfType("class")) {
    const sup = named(cls.childForFieldName("superclass"))[0];
    if (!sup || !/::Service$/.test(sup.text)) continue;
    const segs = sup.text.replace(/^::/, "").split("::");
    const short = segs[segs.length - 2];
    if (!short) continue;
    const p = lookupProtoService(ctx, short);
    const methods = named(cls.childForFieldName("body"))
      .filter((d) => d.type === "method")
      .map((d) => camelize(d.childForFieldName("name")?.text ?? ""));
    for (const m of methods.filter((x) => p.rpcs.has(x))) {
      const key = `${p.fqn}/${m}`;
      if (served.has(key)) continue;
      served.add(key);
      facts.rpcServers.push({ service: p.fqn, method: m, loc: file.loc(cls), framework: "grpc" });
    }
  }

  rubySdkFacts({
    file,
    facts,
    calls: callNodes.flatMap((n) => (resolved.get(n.id) ?? []).map((r) => ({ node: n, binding: r.binding, path: r.path.map(stripBang), via: viaOf.get(r.binding) }))),
    isRecordClass,
    lookup,
    isSequel: (n) => resolveChains(n).some((r) => isSequelDb({ ...r, via: viaOf.get(r.binding)?.method })),
  });

  expandFacts(file, facts);
  const byLoc = (a: { loc: { line: number; column: number } }, b: { loc: { line: number; column: number } }) => a.loc.line - b.loc.line || a.loc.column - b.loc.column;
  for (const k of ["creations", "routes", "httpCalls", "producers", "consumers", "rpcCalls"] as const) (facts[k] as { loc: { line: number; column: number } }[]).sort(byLoc);
  return facts;
}

registerLanguage({ id: "rb", extensions: [".rb"], grammar: "ruby", hooks: rubyHooks, extractFile: extractRuby });
