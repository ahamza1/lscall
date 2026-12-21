import { registerLanguage } from "./registry.js";
import { named, kwargsRecord, type CallInfo, type SitterFile, type SyntaxNode } from "./sitter.js";
import { toHttpTarget } from "./semantic.js";
import type { ArgView, LangBindingFact, LangFileFacts, LanguageExtractInput } from "./index.js";
import { lookupProtoService } from "./proto-index.js";
import type { ExtractContext } from "../types.js";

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
 *             `User.new` / `create` / `find_by` / `first` / `last` give a ctorName "Record" binding.
 *
 * Semantic facts (-> factsToGraph):
 *   routes     Rails `routes.draw do ... end`: get/post/put/patch/delete/match(via:) (`to:` or
 *              `"p" => "c#a"`), resources (7 REST routes, only:/except:/path:/param:), resource
 *              (singular, 6 routes), nested resources (`/users/:user_id/...`), namespace, scope
 *              (string/symbol or path:), member/collection blocks and `on:`, root. update -> PATCH and PUT.
 *              Sinatra (`get "/x" do`) and Hanami (`get "/x", to: ...`) with namespace/scope prefixes.
 *   httpCalls  Net::HTTP (`get|get_response|post|post_form(URI(...))`, `Net::HTTP::Get|Post|...new(uri)`,
 *              `Net::HTTP.new|start(host)` instances' get/post/...), Faraday (`Faraday.new(url:)` +
 *              verbs, `Faraday.get`), HTTParty (`HTTParty.get(url)`; classes `include HTTParty` with
 *              `base_uri` + `get('/x')` / `self.class.get`), RestClient (`RestClient.get`,
 *              `RestClient::Request.execute(method:, url:)`), http.rb (`HTTP.get`), Excon, Typhoeus.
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
 *              queue:rabbitmq:<k>; `ch.queue("q").publish|subscribe|pop`; Sneakers `from_queue "q"`.
 *   rpcServers / rpcCalls
 *              grpc gem: `class S < Pkg::Svc::Service` (methods that are rpcs of Svc, snake_case ->
 *              CamelCase) and `stub = Pkg::Svc::Stub.new(...)` then `stub.say_hello(req)`.
 */

type Resolved = ReturnType<SitterFile["resolve"]>;
type Binding = LangBindingFact;
interface CallParts {
  method: string;
  args: SyntaxNode[];
  kwargs: Map<string, SyntaxNode>;
}

const HTTP_VERBS = new Set(["get", "post", "put", "patch", "delete", "head", "options"]);
const SCOPE_TYPES = new Set(["method", "singleton_method", "class", "module", "singleton_class", "do_block", "block", "lambda"]);
const CLASS_TYPES = new Set(["class", "module", "singleton_class"]);
const isConst = (s: string) => /^[A-Z]/.test(s);
const stripBang = (s: string) => s.replace(/[!?]$/, "");

// ------------------------------------------------------------------ Rails inflection (simple)

const IRREGULAR: Record<string, string> = { person: "people", man: "men", woman: "women", child: "children", mouse: "mice", goose: "geese", tooth: "teeth", foot: "feet", ox: "oxen", move: "moves", sex: "sexes", zombie: "zombies" };
const UNCOUNTABLE = new Set(["equipment", "information", "rice", "money", "species", "series", "fish", "sheep", "jeans", "police", "news", "data", "metadata"]);

/** Rails-like pluralize of a lowercase word (common rules only). */
export function pluralize(w: string): string {
  if (UNCOUNTABLE.has(w)) return w;
  if (IRREGULAR[w]) return IRREGULAR[w];
  if (/(?:quiz)$/.test(w)) return w + "zes";
  if (/(?:matr|vert|ind)(?:ix|ex)$/.test(w)) return w.replace(/(?:ix|ex)$/, "ices");
  if (/(?:[^aeiouy]|qu)y$/.test(w)) return w.slice(0, -1) + "ies";
  if (/(?:x|ch|ss|sh|z)$/.test(w)) return w + "es";
  if (/(?:octop|vir)us$/.test(w)) return w.slice(0, -2) + "i";
  if (/(?:alias|status|bus)$/.test(w)) return w + "es";
  if (/(?:[^f])fe$/.test(w)) return w.slice(0, -2) + "ves";
  if (/(?:[lr])f$/.test(w)) return w.slice(0, -1) + "ves";
  if (/(?:tomat|potat|her|ech)o$/.test(w)) return w + "es";
  if (/(?:[ti])um$/.test(w)) return w.slice(0, -2) + "a";
  if (/sis$/.test(w)) return w.slice(0, -2) + "es";
  if (/s$/.test(w)) return w;
  return w + "s";
}

/** Rails-like singularize of a lowercase word (common rules only). */
export function singularize(w: string): string {
  if (UNCOUNTABLE.has(w)) return w;
  for (const [s, p] of Object.entries(IRREGULAR)) if (p === w) return s;
  if (/(?:[^aeiouy]|qu)ies$/.test(w)) return w.slice(0, -3) + "y";
  if (/(?:x|ch|ss|sh|z|alias|status|bus)es$/.test(w)) return w.slice(0, -2);
  if (/(?:[lr])ves$/.test(w)) return w.slice(0, -3) + "f";
  if (/ves$/.test(w)) return w.slice(0, -3) + "fe";
  if (/ss$/.test(w) || /us$/.test(w) || /is$/.test(w)) return w;
  if (/s$/.test(w)) return w.slice(0, -1);
  return w;
}

/** `LineItem` -> `line_item`. */
export function underscore(s: string): string {
  return s
    .replace(/::/g, "/")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .replace(/([a-z\d])([A-Z])/g, "$1_$2")
    .toLowerCase();
}

/** Rails `tableize` of a (last-segment) class name: `LineItem` -> `line_items`. */
export function tableize(cls: string): string {
  const u = underscore(cls.split("::").pop() ?? cls);
  const parts = u.split("_");
  parts[parts.length - 1] = pluralize(parts[parts.length - 1]);
  return parts.join("_");
}

const camelize = (snake: string) => snake.split("_").filter(Boolean).map((p) => p[0].toUpperCase() + p.slice(1)).join("");

// ------------------------------------------------------------------ scan-wide index (models, jobs)

interface ModelInfo {
  table: string;
  /** true when table_name was set explicitly. */
  explicit: boolean;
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
}
const indexCache = new WeakMap<ExtractContext, RubyIndex>();

const QUEUE_LIT = String.raw`(?::(\w+)|["']([\w.:-]+)["'])`;

/**
 * Regex index over every `.rb` file of the scan (class-level facts other files need): ActiveRecord
 * models (incl. STI subclasses of models, abstract classes excluded) and Sidekiq / ActiveJob job queues.
 */
function rubyIndex(ctx: ExtractContext): RubyIndex {
  let idx = indexCache.get(ctx);
  if (idx) return idx;
  idx = { models: new Map(), jobs: new Map() };
  const classes: { name: string; sup?: string; body: string; file: string }[] = [];
  for (const abs of ctx.files) {
    if (!abs.endsWith(".rb")) continue;
    let text: string;
    try {
      text = ctx.readText(abs);
    } catch {
      continue;
    }
    const re = /^[ \t]*class[ \t]+([A-Z][\w:]*)(?:[ \t]*<[ \t]*([A-Z][\w:]*))?/gm;
    const hits = [...text.matchAll(re)];
    hits.forEach((m, i) => {
      const end = i + 1 < hits.length ? hits[i + 1].index! : text.length;
      classes.push({ name: m[1].split("::").pop()!, sup: m[2], body: text.slice(m.index!, end), file: abs });
    });
  }
  const AR_BASES = /^(?:::)?(?:ApplicationRecord|ActiveRecord::Base|PrimaryRecord|\w+Record)$/;
  const modelBases = new Set<string>();
  for (let changed = true, guard = 0; changed && guard < 10; guard++) {
    changed = false;
    for (const c of classes) {
      if (!c.sup || idx.models.has(c.name)) continue;
      const supLast = c.sup.split("::").pop()!;
      const parent = idx.models.get(supLast);
      const isBase = AR_BASES.test(c.sup) && !/self\.abstract_class\s*=\s*true/.test(c.body) && c.name !== "ApplicationRecord";
      if (!isBase && !parent) continue;
      if (/self\.abstract_class\s*=\s*true/.test(c.body)) {
        modelBases.add(c.name);
        continue;
      }
      const tn = /self\.table_name\s*=\s*["'](\w+(?:\.\w+)?)["']/.exec(c.body);
      idx.models.set(c.name, tn ? { table: tn[1].toLowerCase(), explicit: true } : parent ? parent : { table: tableize(c.name), explicit: false });
      changed = true;
    }
  }
  void modelBases;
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

// ------------------------------------------------------------------ synthetic ArgView

/** ArgView over a computed string (convention-derived table names). `note` makes it inferred. */
class LiteralView implements ArgView {
  constructor(
    private readonly value: string,
    private readonly note?: string,
  ) {}
  get text(): string {
    return JSON.stringify(this.value);
  }
  get bareText(): string {
    return this.text;
  }
  isStringLike(): boolean {
    return true;
  }
  resolveString(): Resolved {
    return { text: this.value, notes: this.note ? [this.note] : [], problems: [], evidence: [] };
  }
  envName(): undefined {
    return undefined;
  }
  prop(): "opaque" {
    return "opaque";
  }
  asNew(): undefined {
    return undefined;
  }
  keyword(): undefined {
    return undefined;
  }
}

function concat(a: Resolved, b: Resolved): Resolved {
  let text = a.text + b.text;
  if (a.text && b.text && !a.text.endsWith("/") && !b.text.startsWith("/") && !b.text.startsWith("?")) text = `${a.text}/${b.text}`;
  return { text, notes: [...a.notes, ...b.notes], problems: [...a.problems, ...b.problems], evidence: [...(a.evidence ?? []), ...(b.evidence ?? [])] };
}
const lit = (text: string): Resolved => ({ text, notes: [], problems: [], evidence: [] });
const isAbsUrl = (s: string) => /^[a-z][a-z0-9+.-]*:\/\//i.test(s);

// ------------------------------------------------------------------ extractor

function extractRuby({ file, abs, rel, service, ctx }: LanguageExtractInput): LangFileFacts {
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
  const idx = rubyIndex(ctx);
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
  const lookup = (name: string, at: SyntaxNode): Binding | undefined => {
    for (let p: SyntaxNode | null = at; p; p = p.parent) {
      const m = scopes.get(p.id);
      if (m && m.has(name)) return m.get(name) ?? undefined;
    }
    return undefined;
  };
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
      const view = new LiteralView(model.table, model.explicit ? undefined : `Rails table name convention (${last} -> ${model.table})`);
      b = { name: path, module: "ActiveRecord", importedName: last, ctorName: "Model", ctorArgs: [view], origin: "import" };
    } else b = { name: path, module: path, importedName: last, ctorArgs: [], origin: "import" };
    constBindings.set(path, b);
    return b;
  };
  const isModel = (b: Binding | undefined) => !!b && b.module === "ActiveRecord" && b.ctorName === "Model";

  /** Resolve a chain to its binding: leading constant segments form the implicit import. */
  const resolveChain = (expr: SyntaxNode): { binding: Binding; path: string[]; root: string } | undefined => {
    const ch = file.chain(expr);
    if (!ch) return undefined;
    const segs = [ch.root, ...ch.path];
    if (isConst(ch.root.replace(/^::/, ""))) {
      let k = 1;
      while (k < segs.length && isConst(segs[k])) k++;
      const name = segs.slice(0, k).join("::").replace(/^::/, "");
      const b = lookup(name, ch.rootNode) ?? constBinding(name);
      return { binding: b, path: segs.slice(k), root: name };
    }
    const b = lookup(ch.root, ch.rootNode);
    return b ? { binding: b, path: ch.path, root: ch.root } : undefined;
  };

  const RECORD_FACTORIES = new Set(["new", "find", "find_by", "create", "first", "last", "find_or_create_by", "find_or_initialize_by", "build", "take", "sole", "find_sole_by"]);

  /** Binding produced by an initializer expression. */
  const analyzeInit = (name: string, init: SyntaxNode): Binding | undefined => {
    const e = file.unwrap(init);
    if (e.type === "call") {
      const c = file.call(e);
      if (!c?.chain) return undefined;
      const r = resolveChain(e);
      if (!r) return undefined;
      const src = r.binding;
      if (isModel(src)) {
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
    const b = analyzeInit(name, init);
    if (!b) {
      setScoped(scope, name, null);
      return;
    }
    setScoped(scope, name, b);
    facts.bindings.push(b);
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
        if (!blk || !m || !/^(?:start|new|open)$/.test(m)) return;
        const r = resolveChain(n);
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

  // pass 2: call facts + creations
  const callNodes = file.nodesOfType("call");
  const resolved = new Map<number, { info: CallInfo; binding: Binding; path: string[]; root: string }>();
  const inlineFactories = new Map<number, Binding>();
  for (const n of callNodes) {
    const info = file.call(n);
    if (!info?.chain) continue;
    let r = resolveChain(n);
    if (!r) continue;
    // `Const.new(...).m(...)`: the call continues on an inline factory binding
    const ni = r.binding.origin === "import" && !isModel(r.binding) ? r.path.indexOf("new") : -1;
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
    resolved.set(n.id, { info, ...r });
    const path = r.path.map(stripBang);
    facts.calls.push({
      root: r.root,
      binding: r.binding,
      calleePath: path,
      args: info.args.map((a) => file.view(a)),
      ...(info.kwargs.length ? { kwargs: kwargsRecord(file, info) } : {}),
      isNew: info.isNew,
      loc: file.loc(n),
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

  // ActiveRecord model classes (synthetic creation) and schema.rb / migration tables
  for (const cls of file.nodesOfType("class")) {
    const name = cls.childForFieldName("name")?.text.split("::").pop();
    const m = name ? idx.models.get(name) : undefined;
    if (!name || !m) continue;
    const sup = cls.childForFieldName("superclass");
    if (!sup) continue;
    const view = new LiteralView(m.table, m.explicit ? undefined : `Rails table name convention (${name} -> ${m.table})`);
    facts.creations.push({ module: "ActiveRecord", importedName: name, ctorName: "Model", args: [view], isNew: false, loc: file.loc(cls) });
  }
  if (/(?:^|\/)db\/(?:schema\.rb$|migrate\/)/.test(rel) || /ActiveRecord::(?:Schema|Migration)/.test(src)) {
    for (const n of callNodes) {
      if (n.childForFieldName("receiver") || n.childForFieldName("method")?.text !== "create_table") continue;
      const a = named(n.childForFieldName("arguments"))[0];
      if (!a || a.type === "pair") continue;
      facts.creations.push({ module: "ActiveRecord::Schema", importedName: "create_table", ctorName: "create_table", args: [file.view(a)], isNew: false, loc: file.loc(n) });
    }
  }
  facts.creations.sort((a, b) => a.loc.line - b.loc.line || a.loc.column - b.loc.column);

  // ------------------------------------------------------------ helpers for semantics
  const valueOf = (node: SyntaxNode) => {
    const r = file.resolve(node);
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
    const v = valueOf(node);
    facts[kind].push({ system, topic: v.topic, confidence: v.confidence, reason: v.reason, evidence: v.evidence, loc: file.loc(at), framework });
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
      if (u.type === "identifier") {
        const init = file.constNode(u.text);
        if (init && file.unwrap(init).type === "call") {
          const r = resolveUrl(init, depth + 1);
          if (r.problems.length === 0) return { ...r, notes: [`const ${u.text}`, ...r.notes] };
        }
      }
    }
    return file.resolve(node);
  };
  const httpCall = (method: string, urlNode: SyntaxNode | undefined, at: SyntaxNode, framework: string, base?: Resolved) => {
    if (!urlNode) {
      if (base && base.text) {
        const t = toHttpTarget(base, base.text);
        facts.httpCalls.push({ method, path: t.path, confidence: t.confidence, reason: t.reasons.join("; ") || undefined, evidence: base.evidence?.length ? base.evidence : undefined, loc: file.loc(at), framework });
        return;
      }
      facts.httpCalls.push({ method, path: null, confidence: "dynamic", reason: `${framework}: request without URL`, loc: file.loc(at), framework });
      return;
    }
    const ur = resolveUrl(urlNode);
    const full = base && !isAbsUrl(ur.text) ? concat(base, ur) : ur;
    const t = toHttpTarget(full, urlNode.text);
    facts.httpCalls.push({ method, path: t.path, confidence: t.confidence, reason: t.reasons.join("; ") || undefined, evidence: full.evidence?.length ? full.evidence : undefined, loc: file.loc(at), framework });
  };
  const handledHttp = new Set<number>();

  // ------------------------------------------------------------ Rails routes
  const routeAt = (method: string, r: Resolved, at: SyntaxNode, framework: string, srcText: string, handler?: string) => {
    const rr = r.text === "" ? { ...r, text: "/" } : r;
    const t = toHttpTarget(rr, srcText, true);
    facts.routes.push({ method, path: t.path, confidence: t.confidence, reason: t.reasons.join("; ") || undefined, evidence: rr.evidence?.length ? rr.evidence : undefined, loc: file.loc(at), framework, ...(handler ? { handler } : {}) });
  };
  const segOf = (node: SyntaxNode): Resolved => file.resolve(node);
  const join = (a: Resolved, b: Resolved | string) => concat(a, typeof b === "string" ? lit(b) : b);
  const ROUTE_OPTS = new Set(["to", "as", "via", "on", "constraints", "defaults", "controller", "action", "format", "path", "module", "only", "except", "param", "shallow", "concerns", "anchor", "shallow_path", "shallow_prefix", "path_names"]);
  interface RCtx {
    prefix: Resolved;
    member?: Resolved;
    collection?: Resolved;
    /** Controller modules from `namespace` / `scope module:` (`["api", "v1"]`). */
    modules: string[];
    /** Controller path of the enclosing resources block (`users`), for member/collection/nested verbs. */
    controller?: string;
  }
  /** Rails handler name: (`api`, `v1`) + `users` + `index` -> `Api::V1::UsersController#index`. */
  const handlerOf = (modules: string[], controller: string | undefined, action: string | undefined): string | undefined => {
    if (!controller || !action || !/^[\w/]+$/.test(controller) || !/^\w+$/.test(action)) return undefined;
    return [...modules, ...controller.split("/")].map(camelize).join("::") + "Controller#" + action;
  };
  /** `to: "c#a"` / `"p" => "c#a"` -> [controller, action]. */
  const target = (v: SyntaxNode | undefined): [string, string] | undefined => {
    const s = v ? file.stringLiteral(v) : undefined;
    const m = s ? /^([\w/]+)#(\w+)$/.exec(s) : null;
    return m ? [m[1], m[2]] : undefined;
  };
  const routeStatements = (body: SyntaxNode | undefined, rc: RCtx) => {
    for (const st of named(body)) {
      if (st.type !== "call") {
        // if/unless/begin bodies
        if (!/^(?:method|class|module|singleton_method)$/.test(st.type)) routeStatements(st, rc);
        continue;
      }
      if (st.childForFieldName("receiver")) continue;
      railsRoute(st, rc);
    }
  };
  const railsRoute = (n: SyntaxNode, rc: RCtx) => {
    const c = file.call(n);
    if (!c) return;
    const m = methodOf(n);
    const opts = new Map(c.kwargs);
    const body = blockBody(n);
    if (HTTP_VERBS.has(m) || m === "match") {
      let pathNode: SyntaxNode | undefined = c.args[0];
      let pathRes: Resolved | undefined = pathNode ? segOf(pathNode) : undefined;
      let tgt = target(opts.get("to"));
      if (!pathNode) {
        const hashStyle = c.kwargs.find(([k]) => !ROUTE_OPTS.has(k));
        if (hashStyle) {
          pathRes = lit(hashStyle[0]);
          tgt ??= target(hashStyle[1]);
        }
      }
      // handler: explicit `c#a`, else controller:/action: options, else the enclosing resource + symbol path
      const ctrlOpt = opts.get("controller") ? file.stringLiteral(opts.get("controller")!) : undefined;
      const actOpt = opts.get("action") ? file.stringLiteral(opts.get("action")!) : undefined;
      const symAction = pathNode && file.unwrap(pathNode).type === "simple_symbol" ? file.stringLiteral(pathNode) : undefined;
      const handler = tgt ? handlerOf(rc.modules, tgt[0], tgt[1]) : handlerOf(rc.modules, ctrlOpt ?? rc.controller, actOpt ?? symAction);
      if (!pathRes) {
        routeAt(m === "match" ? "ANY" : m.toUpperCase(), rc.prefix, n, "rails", n.text.slice(0, 80), handler);
        return;
      }
      const on = opts.get("on") ? file.stringLiteral(opts.get("on")!) : undefined;
      const base = on === "member" && rc.member ? rc.member : on === "collection" && rc.collection ? rc.collection : rc.prefix;
      const full = join(base, pathRes);
      let methods = [m.toUpperCase()];
      if (m === "match") {
        const via = strings(opts.get("via")).map((v) => v.toUpperCase());
        methods = !via.length || via.includes("ALL") ? ["ANY"] : via;
      }
      for (const mm of methods) routeAt(mm, full, n, "rails", (pathNode ?? n).text, handler);
      return;
    }
    if (m === "root") {
      const tgt = target(c.args[0]) ?? target(opts.get("to"));
      routeAt("GET", rc.prefix, n, "rails", n.text.slice(0, 80), tgt ? handlerOf(rc.modules, tgt[0], tgt[1]) : undefined);
      return;
    }
    if (m === "resources" || m === "resource") {
      const plural = m === "resources";
      const names = c.args.map((a) => file.stringLiteral(a)).filter((s): s is string => !!s);
      const only = opts.has("only") ? new Set(strings(opts.get("only"))) : undefined;
      const except = new Set(strings(opts.get("except")));
      const param = (opts.get("param") && file.stringLiteral(opts.get("param")!)) || "id";
      const pathOpt = opts.get("path");
      const ctrlOpt = opts.get("controller") ? file.stringLiteral(opts.get("controller")!) : undefined;
      for (const name of names) {
        // singular `resource :profile` is served by the plural ProfilesController (Rails convention)
        const controller = ctrlOpt ?? (plural ? name : pluralize(name));
        const base = join(rc.prefix, pathOpt ? segOf(pathOpt) : lit(name));
        const memberP = plural ? join(base, `:${param}`) : base;
        const nestedP = plural ? join(base, `:${singularize(name)}_${param}`) : base;
        const want = (a: string) => (!only || only.has(a)) && !except.has(a);
        const acts: [string, string, Resolved][] = plural
          ? [["index", "GET", base], ["create", "POST", base], ["new", "GET", join(base, "new")], ["edit", "GET", join(memberP, "edit")], ["show", "GET", memberP], ["update", "PATCH", memberP], ["update", "PUT", memberP], ["destroy", "DELETE", memberP]]
          : [["create", "POST", base], ["new", "GET", join(base, "new")], ["edit", "GET", join(base, "edit")], ["show", "GET", base], ["update", "PATCH", base], ["update", "PUT", base], ["destroy", "DELETE", base]];
        for (const [a, verb, p] of acts) if (want(a)) routeAt(verb, p, n, "rails", n.text.split("\n")[0].slice(0, 80), handlerOf(rc.modules, controller, a));
        if (body) routeStatements(body, { prefix: nestedP, member: memberP, collection: base, modules: rc.modules, controller });
      }
      return;
    }
    if (!body) return;
    if (m === "member" && rc.member) return routeStatements(body, { prefix: rc.member, modules: rc.modules, controller: rc.controller });
    if (m === "collection" && rc.collection) return routeStatements(body, { prefix: rc.collection, modules: rc.modules, controller: rc.controller });
    if (m === "namespace") {
      const p = opts.get("path") ?? c.args[0];
      const mod = (opts.get("module") && file.stringLiteral(opts.get("module")!)) || (c.args[0] && file.stringLiteral(c.args[0]));
      return routeStatements(body, { prefix: p ? join(rc.prefix, segOf(p)) : rc.prefix, modules: mod ? [...rc.modules, ...mod.split("/")] : rc.modules });
    }
    if (m === "scope") {
      const p = c.args[0] ?? opts.get("path");
      const mod = opts.get("module") ? file.stringLiteral(opts.get("module")!) : undefined;
      return routeStatements(body, { ...rc, prefix: p ? join(rc.prefix, segOf(p)) : rc.prefix, modules: mod ? [...rc.modules, ...mod.split("/")] : rc.modules });
    }
    if (m === "controller" && c.args[0]) {
      const ctrl = file.stringLiteral(c.args[0]);
      return routeStatements(body, { ...rc, controller: ctrl ?? rc.controller });
    }
    if (m === "draw" || m === "concern" || m === "mount") return;
    // constraints / defaults / controller / with_options / ... : same prefix
    routeStatements(body, rc);
  };
  const drawBlocks: SyntaxNode[] = [];
  for (const n of callNodes) {
    if (methodOf(n) !== "draw" || !n.childForFieldName("block")) continue;
    const recv = n.childForFieldName("receiver");
    if (!recv || !/\broutes$/.test(recv.text)) continue;
    drawBlocks.push(n);
    if (/Karafka/.test(src)) continue; // Karafka routing, handled below
    routeStatements(blockBody(n), { prefix: lit(""), modules: [] });
  }
  const inDraw = (n: SyntaxNode) => drawBlocks.some((d) => n.startIndex >= d.startIndex && n.endIndex <= d.endIndex);

  // ------------------------------------------------------------ Sinatra / Hanami routes
  const sinatra = /\bSinatra\b|require\s*\(?\s*["']sinatra/.test(src);
  const hanami = /\bHanami::(?:Routes|Router|API)\b/.test(src);
  if (sinatra || hanami) {
    for (const n of callNodes) {
      if (n.childForFieldName("receiver") || inDraw(n)) continue;
      const m = methodOf(n);
      if (!HTTP_VERBS.has(m)) continue;
      const c = file.call(n);
      const pathNode = c?.args[0];
      if (!c || !pathNode) continue;
      const isSinatra = sinatra && !!n.childForFieldName("block");
      const isHanami = hanami && !!kw(c, "to");
      if (!isSinatra && !isHanami) continue;
      let prefix = lit("");
      const pre: SyntaxNode[] = [];
      for (let p = n.parent; p; p = p.parent) {
        if ((p.type === "do_block" || p.type === "block") && p.parent?.type === "call" && !p.parent.childForFieldName("receiver") && /^(?:namespace|scope|slice)$/.test(methodOf(p.parent))) {
          const a = argsOf(p.parent)[0];
          if (a && methodOf(p.parent) !== "slice") pre.unshift(a);
          else if (methodOf(p.parent) === "slice") {
            const at = kw(file.call(p.parent)!, "at");
            if (at) pre.unshift(at);
          }
        }
      }
      for (const a of pre) prefix = join(prefix, segOf(a));
      routeAt(m.toUpperCase(), join(prefix, segOf(pathNode)), n, isSinatra ? "sinatra" : "hanami", pathNode.text);
    }
  }

  // ------------------------------------------------------------ HTTParty classes
  for (const cls of file.nodesOfType("class")) {
    const body = cls.childForFieldName("body");
    const stmts = named(body);
    const incl = stmts.some((s) => s.type === "call" && methodOf(s) === "include" && !s.childForFieldName("receiver") && argsOf(s).some((a) => a.text === "HTTParty"));
    if (!incl) continue;
    const clsName = cls.childForFieldName("name")?.text ?? "";
    const bu = stmts.find((s) => s.type === "call" && methodOf(s) === "base_uri" && !s.childForFieldName("receiver"));
    const baseNode = bu ? argsOf(bu)[0] : undefined;
    const base = baseNode ? file.resolve(baseNode) : undefined;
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
      httpCall(m.toUpperCase(), argsOf(n)[0], n, "httparty", base);
    }
  }

  // ------------------------------------------------------------ calls: http clients, kafka, bunny, grpc
  const MODULE_CLIENTS: Record<string, string> = { HTTParty: "httparty", RestClient: "rest-client", Faraday: "faraday", HTTP: "http.rb", Excon: "excon", Typhoeus: "typhoeus", HTTPX: "httpx" };
  const KAFKA_MOD = /^(?:Kafka|Rdkafka|WaterDrop|Karafka)(?:::|$)/;
  const KAFKA_PRODUCE = new Set(["produce", "produce_sync", "produce_async", "deliver_message", "deliver_message_async"]);

  for (const n of callNodes) {
    const r = resolved.get(n.id);
    if (!r || handledHttp.has(n.id)) continue;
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
    }
    if (mod === "RestClient::Request" && last === "execute") {
      const mNode = kw(c, "method");
      httpCall((mNode && file.stringLiteral(mNode)) || "ANY", kw(c, "url"), n, "rest-client");
      continue;
    }
    if (mod === "Typhoeus::Request" && last === "new" && c.args[0]) {
      const mNode = kw(c, "method");
      httpCall((mNode && file.stringLiteral(mNode)) || "GET", c.args[0], n, "typhoeus");
      continue;
    }
    // --- Faraday connection: conn = Faraday.new(url: base); conn.get("/x")
    if (mod === "Faraday" && b.origin !== "import" && b.ctorName === "Faraday" && path.length === 1 && HTTP_VERBS.has(last)) {
      const ct = ctorOf.get(b);
      const baseNode = ct?.kwargs.get("url") ?? ct?.args[0];
      const base = baseNode && file.unwrap(baseNode).type !== "hash" ? resolveUrl(baseNode) : undefined;
      httpCall(last.toUpperCase(), c.args[0] ?? kw(c, "url"), n, "faraday", base);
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

  // --- Bunny (RabbitMQ): publish / subscribe / pop on exchanges & queues
  const viaFor = (recv: SyntaxNode): CallParts | undefined => {
    const u = file.unwrap(recv);
    if (u.type === "call") {
      const r = resolveChain(u);
      if (!r || !/^Bunny(?:::|$)/.test(r.binding.module)) return undefined;
      return partsOf(file.call(u)!);
    }
    const r = resolveChain(u);
    if (!r || r.path.length || !/^Bunny(?:::|$)/.test(r.binding.module)) return undefined;
    return viaOf.get(r.binding);
  };
  for (const n of callNodes) {
    const m = methodOf(n);
    if (!/^(?:publish|subscribe|pop|basic_publish)$/.test(m)) continue;
    const recv = n.childForFieldName("receiver");
    const via = recv ? viaFor(recv) : undefined;
    if (!via) continue;
    const c = file.call(n)!;
    const vm = via.method;
    if (m === "publish" && /^(?:topic|fanout|direct|headers|exchange)$/.test(vm)) message("producers", "rabbitmq", via.args[0], n, "bunny");
    else if (m === "publish" && vm === "default_exchange") message("producers", "rabbitmq", kw(c, "routing_key"), n, "bunny");
    else if (vm === "queue") message(m === "publish" ? "producers" : "consumers", "rabbitmq", via.args[0], n, "bunny");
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

  const byLoc = (a: { loc: { line: number; column: number } }, b: { loc: { line: number; column: number } }) => a.loc.line - b.loc.line || a.loc.column - b.loc.column;
  for (const k of ["routes", "httpCalls", "producers", "consumers", "rpcCalls"] as const) (facts[k] as { loc: { line: number; column: number } }[]).sort(byLoc);
  return facts;
}

registerLanguage({ id: "rb", extensions: [".rb"], grammar: "ruby", extractFile: extractRuby });
