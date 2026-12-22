import { registerLanguage } from "./registry.js";
import { named, kwargsRecord, type CallInfo, type SitterFile, type SyntaxNode } from "./sitter.js";
import { toHttpTarget } from "./semantic.js";
import type { ArgView, LangBindingFact, LangCallFact, LangCreationFact, LangFileFacts, LanguageExtractInput } from "./index.js";
import { canonicalSqlName } from "../../core/canonical.js";
import type { ExtractContext } from "../types.js";
import { lookupProtoService } from "./proto-index.js";
import { DjangoUrls } from "./python-django.js";
import { concat, RouterMounts, type Framework, type Prefix } from "./python-mounts.js";
import { LiteralView, nodesOf, PickedView, PyProject, pyHooks, type PyVal } from "./python-project.js";
import { ormFacts, qualifiedTable, tableOf } from "./python-orm.js";
import { CeleryTasks } from "./python-celery.js";
import { endpointFacts, sdkFacts, valueOf as valueIn, type NamedValue } from "./python-sdk.js";

/**
 * Python language pack (Phase 3, M2): tree-sitter `python` grammar -> LangFileFacts.
 *
 * Generic facts (for rules/python.yaml, pack-level `languages: [py]`):
 *   imports   `import a.b [as c]` (kind namespace), `from m import x [as y]` (kind named; relative
 *             imports keep their dots: `.tasks`), `from m import *` (namespace, importedName "*").
 *   bindings  TS-equivalent semantics (see ts-facts.ts): (a) imported names, (c) `x = Imported(...)` /
 *             `x = mod.factory(...)` (origin factory; ctorName = last callee segment or imported name),
 *             (d) `y = x.method(...)` / `y = x.attr` derived (inherits module/ctorName/ctorArgs/kwargs),
 *             aliases, access aliases (`db = client["shop"]`, `ex = ch.default_exchange`: calls through
 *             them resolve to the accessed binding with the access path prepended);
 *             targets are plain names, `self.x` / `cls.x` (class scope), `with X(...) as y`
 *             items and annotated assignments. Scopes: module / class / function (lexical-lite: a
 *             non-bound assignment shadows an outer binding of the same name in that scope).
 *             `import a.b.c` binds both `a` (module "a") and the dotted chain `a.b.c` (module "a.b.c");
 *             calls through `a.b.c.f()` resolve to the longest bound dotted prefix (calleePath ["f"]).
 *             Clients that are not created in the file are bound like local ones (python-project.ts): imported from
 *             the module that creates them (`from .clients import s3`), returned by a factory (`get_conn()`), or an
 *             annotated parameter / class field (`cur: pyodbc.Cursor`, origin "inject", no ctorArgs).
 *   creations every call rooted at an *import* binding (Python has no `new`: assigned or not), plus a
 *             synthetic creation per ORM model `__tablename__ = "t"` class attribute
 *             (module "sqlalchemy", ctorName "__tablename__", args [the value]) so rules can map
 *             model tables to db:sql:<t> with `on: new` (no assignment-level rule grammar exists).
 *             SQLModel `table=True` classes, `select(Car)`, `session.add(obj)`, ... -> python-orm.ts.
 *   calls     every call whose callee chain is rooted at a binding (kwargs -> `kwarg:<name>`), plus calls on a
 *             client created in the same expression (`WebClient(token=t).chat_postMessage(...)`).
 *   Django    model classes from a project-wide regex index (djangoIndex): a model declared in the file
 *             or imported from its models module (`from .models import Order`, `from orders.models
 *             import Order`; a unique name from any *models* module) is a model-class binding (origin
 *             "class", module "django.db.models", ctorName "Model", className, classProps.db_table =
 *             Meta.db_table or the `<app_label>_<model>` convention as a LiteralView with a note);
 *             synthetic creations `__django_model__` (declaration) and `__django_create_model__`
 *             (migrations.CreateModel, module "django.db.migrations").
 *
 * Semantic facts (-> factsToGraph):
 *   routes     FastAPI `@app.get/post/...("/p")`, `@app.api_route(p, methods=[...])`, `add_api_route`; Flask
 *              `@app.route(p, methods=[...])` (default GET), `@bp.get(...)`, `add_url_rule`; aiohttp.web
 *              `app.router.add_get(...)`, `app.add_routes([web.get(...)])`, `@routes.get(...)`. The full prefix comes from
 *              every mount of the router in the scan (python-mounts.ts; one route per mount). Django
 *              `path()/re_path()/url()` -> method ANY under every `include()` of the URLconf, and DRF
 *              `router.register(...)` (python-django.ts). A prefix that cannot be resolved makes the route `inferred`.
 *   httpCalls  requests / httpx module functions (`requests.post(url)`, `httpx.request("POST", url)`,
 *              `from requests import get`), clients `httpx.Client|AsyncClient(base_url=...)` and
 *              `requests.Session()` (incl. `with ... as c`): base_url + path joined, env/const aware.
 *              aiohttp `ClientSession(base_url)` get|post|...|request and `aiohttp.request(...)`.
 *   producers  confluent-kafka `Producer.produce(topic)`, aiokafka `AIOKafkaProducer.send|send_and_wait`,
 *              kafka-python `KafkaProducer.send`; celery `task.delay()/apply_async()` (same-file task
 *              name, else the imported function name — inferred), `app.send_task("name")` (ids: python-celery.ts).
 *   httpCalls  (also) locust: `self.client.get|post|...|request(...)` in HttpUser / FastHttpUser /
 *              TaskSet subclasses, and `l.client.<verb>(...)` where `l` is the first parameter of a
 *              module-level task function in a file importing locust.
 *   rpcServers grpcio `add_<X>Servicer_to_server(...)` (every rpc of proto service X) and classes
 *              subclassing `<X>Servicer` (their methods that are rpcs of X); X from a `*_pb2_grpc` module.
 *   rpcCalls   `s = <X>Stub(channel)` (from a `*_pb2_grpc` module, incl. `self.s`) then `s.M(...)`:
 *              exact when M is an rpc of the proto service X, dropped when the proto lacks M.
 *   producers/consumers (also) redis-py `publish|spublish|xadd` / `subscribe|psubscribe|ssubscribe`
 *              (every positional channel), `xread(streams)` / `xreadgroup(g, c, streams)` dict keys ->
 *              queue:redis:<name>; aio-pika `ex = await ch.declare_exchange("x")` + `ex.publish(...)`,
 *              `q = await ch.declare_queue("q")` + `q.consume|iterator()` -> queue:rabbitmq:<x|q>.
 *   consumers  `Consumer.subscribe([...])` (confluent / aiokafka / kafka-python), `AIOKafkaConsumer("t")`,
 *              `KafkaConsumer("t")`; celery `@app.task(name=)` / `@shared_task` -> queue:celery:<name>
 *              (function name when no `name=`).
 *   routes     (also) flask_restful `api.add_resource(Resource, "/a", "/b")`: one per HTTP verb of the class.
 *   python-sdk.ts: stomp.py (producers / consumers), LiteLLM (synthetic creations).
 *
 * Branches (python-flow.ts): a router, name, topic, URL or SQL text that `if` / `match` / `try` or a conditional
 * expression decides gives one `inferred` fact per possible value; overwritten values do not count. Text that `+=` always
 * extends is joined; an extension in a branch is left out, unless SQL text lacks its table without it.
 *
 * An HTTP method that cannot be resolved (`methods=[m]`, `requests.request(m, url)`) is ANY, `inferred`.
 *
 * String values: constants imported from other modules of the scan and pydantic settings attributes resolve like local
 * constants (`inferred`), through the `pyHooks` resolution hook.
 */

type Resolved = ReturnType<SitterFile["resolve"]>;
type Binding = LangBindingFact;
interface Method {
  name: string;
  /** Why the method is not certain. */
  why?: string;
}
interface Ctor {
  /** File holding the constructor call (another module for imported clients). */
  file: SitterFile;
  args: SyntaxNode[];
  kwargs: Map<string, SyntaxNode>;
}

const HTTP_VERBS = new Set(["get", "post", "put", "patch", "delete", "head", "options"]);
const mod = (b: Binding | undefined, re: RegExp) => !!b && re.test(b.module);
const RE = {
  celery: /^celery(?:\.|$)/,
  httpx: /^httpx(?:\.|$)/,
  requests: /^requests(?:\.|$)/,
  confluent: /^confluent_kafka(?:\.|$)/,
  aiokafka: /^aiokafka(?:\.|$)/,
  kafkaPy: /^kafka(?:\.|$)/,
  locust: /^locust(?:\.|$)/,
  aioPika: /^aio_pika(?:\.|$)/,
  redis: /^redis(?:\.|$)/,
};

// ------------------------------------------------------------------ Django model index (project-wide)

/** Module that a file imports `name` from. */
function importedFrom(text: string, name: string): string | undefined {
  for (const m of text.matchAll(/^[ \t]*from[ \t]+([\w.]+)[ \t]+import[ \t]+(\([^)]*\)|[^\n]*)/gm)) {
    const names = m[2].replace(/#[^\n]*|[()\\]/g, "").split(",").map((x) => x.trim().split(/\s+as\s+/).pop());
    if (names.includes(name)) return m[1];
  }
  return undefined;
}

interface DjangoModel {
  name: string;
  table: string;
  /** true when Meta.db_table is declared (else the `<app_label>_<model>` convention). */
  explicit: boolean;
  app: string;
  file: string;
}
const djangoCache = new WeakMap<ExtractContext, Map<string, DjangoModel[]>>();

/** Django app label of a file: the folder holding models.py / the models/ (or migrations/) package. */
function djangoApp(abs: string): string {
  const parts = abs.split(/[\\/]/);
  parts.pop();
  if (parts.length && (parts[parts.length - 1] === "models" || parts[parts.length - 1] === "migrations")) parts.pop();
  return parts[parts.length - 1] ?? "";
}
/** Django quotes a table name as a whole, so `sales"."inv` is how it names a table in a schema. */
const sqlName = (table: string) => canonicalSqlName(table.replace(/"/g, ""));
const djangoTableView = (m: DjangoModel) => new LiteralView(m.table, m.explicit ? [] : [`Django table name convention (${m.app}.${m.name} -> ${m.table})`]);

/**
 * Regex index over every `.py` file of the scan: Django model classes (`class X(models.Model)`, and
 * subclasses of models / abstract models found anywhere in the scan, by simple name). Abstract models
 * (`Meta.abstract = True`) are bases only; proxy models (`Meta.proxy = True`) use their parent's table.
 * Table = `Meta.db_table`, else `<app_label>_<modelname lowercased>` (app_label = `Meta.app_label`, else
 * the folder holding models.py / the models/ package).
 */
/** `Model` / `models.Model` in this file is Django's and not, say, peewee's. */
function isDjangoModel(base: string, text: string): boolean {
  if (base === "Model") {
    const from = importedFrom(text, "Model");
    return from ? from.startsWith("django.db.models") : importedFrom(text, "*") === "django.db.models";
  }
  return base.startsWith("django.") || /^django\.db/.test(importedFrom(text, "models") ?? "django.db");
}
function djangoIndex(ctx: ExtractContext): Map<string, DjangoModel[]> {
  let idx = djangoCache.get(ctx);
  if (idx) return idx;
  idx = new Map();
  const classes: { name: string; bases: string[]; body: string; file: string; djangoModels: boolean }[] = [];
  const project = PyProject.of(ctx);
  for (const abs of ctx.files) {
    const text = project.text(abs);
    if (text === undefined || !/\bclass\s+\w+\s*\(/.test(text)) continue;
    const djangoModels = /^\s*(?:from\s+django\.db(?:\.models)?\s+import\b|import\s+django\.db)/m.test(text);
    const hits = [...text.matchAll(/^class[ \t]+(\w+)[ \t]*\(([^)]*)\)[ \t]*:/gm)];
    hits.forEach((m, i) => {
      const end = i + 1 < hits.length ? hits[i + 1].index! : text.length;
      const bases = m[2].split(",").map((s) => s.trim()).filter((s) => s && !s.includes("="));
      classes.push({ name: m[1], bases, body: text.slice(m.index!, end), file: abs, djangoModels });
    });
  }
  const known = new Map<string, { table?: string; explicit: boolean; abstract: boolean }>();
  for (let changed = true, guard = 0; changed && guard < 10; guard++) {
    changed = false;
    for (const c of classes) {
      if (known.has(`${c.file}\u0000${c.name}`)) continue;
      const direct = c.djangoModels && c.bases.some((b) => /^(?:models\.|django\.db\.models\.)?Model$/.test(b) && isDjangoModel(b, project.text(c.file) ?? ""));
      const parentName = c.bases.map((b) => b.split(".").pop()!).find((b) => [...known.entries()].some(([k]) => k.endsWith(`\u0000${b}`)));
      if (!direct && !parentName) continue;
      const meta = /\n[ \t]+class[ \t]+Meta\b[^\n]*:([\s\S]*?)(?=\n[ \t]{0,4}(?:def|class|@)\b|\n\S|$)/.exec(c.body)?.[1] ?? "";
      const abstract = /\babstract\s*=\s*True\b/.test(meta);
      const proxy = /\bproxy\s*=\s*True\b/.test(meta);
      const dbTable = /\bdb_table\s*=\s*(["'])((?:(?!\1).)+)\1/.exec(meta)?.[2];
      const appLabel = /\bapp_label\s*=\s*["']([^"']+)["']/.exec(meta)?.[1] ?? djangoApp(c.file);
      const parent = parentName ? [...known.entries()].find(([k]) => k.endsWith(`\u0000${parentName}`))?.[1] : undefined;
      let table: string | undefined;
      let explicit = false;
      if (abstract) table = undefined;
      else if (dbTable) [table, explicit] = [sqlName(dbTable).toLowerCase(), true];
      else if (proxy && parent?.table) [table, explicit] = [parent.table, parent.explicit];
      else table = `${appLabel}_${c.name.toLowerCase()}`;
      known.set(`${c.file}\u0000${c.name}`, { table, explicit, abstract });
      changed = true;
      if (table) {
        const list = idx.get(c.name) ?? [];
        list.push({ name: c.name, table, explicit, app: appLabel, file: c.file });
        idx.set(c.name, list);
      }
    }
  }
  djangoCache.set(ctx, idx);
  return idx;
}

function extractPython(input: LanguageExtractInput): LangFileFacts {
  const { abs, rel, service, ctx } = input;
  const project = PyProject.of(ctx);
  const module = project.adopt(input);
  const file = module.file; // may be the tree already parsed for another module
  const facts: LangFileFacts = {
    file: abs,
    rel,
    service,
    language: "py",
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

  // ------------------------------------------------------------ scopes & bindings
  const scopes = new Map<number, Map<string, Binding | null>>();
  const ctorOf = new Map<Binding, Ctor>();
  const scopeNode = (n: SyntaxNode, forSelf = false): SyntaxNode => (forSelf ? module.classOf(n) : module.bodyOf(n)) ?? module.root;
  const setScoped = (scope: SyntaxNode, name: string, b: Binding | null) => {
    let m = scopes.get(scope.id);
    if (!m) scopes.set(scope.id, (m = new Map()));
    m.set(name, b);
  };
  const lookup = (name: string, at: SyntaxNode): Binding | undefined => {
    for (const id of module.scopeIds(at)) {
      const m = scopes.get(id);
      if (m && m.has(name)) return m.get(name) ?? undefined;
    }
    return undefined;
  };
  /**
   * Access aliases: `db = client["shop"]`, `users = db.users`, `ex = channel.default_exchange` (a
   * member / string-subscript access on a non-import binding, no call) are transparent: calls through
   * them resolve to the accessed binding with the access path prepended (`users.find()` ->
   * client, ["shop","users","find"]), so rules can read the collection / exchange from the path.
   */
  const accessOf = new Map<Binding, { base: Binding; prefix: string[] }>();
  /** Resolve a callee/expression chain to its binding (longest dotted-import prefix first). */
  const resolveChain = (expr: SyntaxNode): { binding: Binding; path: string[]; root: string } | undefined => {
    const ch = file.chain(expr);
    if (!ch) return undefined;
    for (let k = ch.path.length; k >= 0; k--) {
      const key = [ch.root, ...ch.path.slice(0, k)].join(".");
      if (k > 0 && !key.includes(".")) continue;
      const b = lookup(key, ch.rootNode);
      if (!b) continue;
      const acc = accessOf.get(b);
      if (acc) return { binding: acc.base, path: [...acc.prefix, ...ch.path.slice(k)], root: key };
      return { binding: b, path: ch.path.slice(k), root: key };
    }
    return undefined;
  };
  /** aio-pika `ex = await ch.declare_exchange("x")` / `q = await ch.declare_queue("q")` (name node per binding). */
  const amqpRes = new Map<Binding, { kind: "exchange" | "queue"; name: SyntaxNode | undefined }>();
  const ctorFromCall = (c: CallInfo, from: SitterFile = file): Ctor => ({ file: from, args: c.args, kwargs: new Map(c.kwargs.filter(([k], i, a) => a.findIndex(([x]) => x === k) === i)) });

  /** The call a rule fact was made for. */
  const nodeOf = new Map<LangCallFact | LangCreationFact, SyntaxNode>();
  const placed = <T extends LangCallFact | LangCreationFact>(n: SyntaxNode, f: T): T => (nodeOf.set(f, n), f);
  /**
   * Rule facts for the other values of an argument that a branch decides (`t = "a"; if x: t = "b"; q.send(t)`). The rule
   * engine keeps one match per rule and position, so each copy sits at the argument that varies. The calls of one
   * chain are copied together, because captures read from chain links.
   */
  const branchCopies = () => {
    const chains = new Map<number, (LangCallFact | LangCreationFact)[]>();
    // rules match packages: calls into modules of the scan need no copies
    const external = (f: LangCallFact | LangCreationFact) => {
      const m = "calleePath" in f ? f.binding.module : f.module;
      return !m.startsWith(".") && !project.resolveModule(abs, m);
    };
    for (const [f, n] of nodeOf) if (external(f)) chains.set(n.startIndex, [...(chains.get(n.startIndex) ?? []), f]);
    const used = new Set<number>();
    for (const chain of chains.values()) {
      const inputs = new Map<number, SyntaxNode>();
      for (const f of chain) {
        const c = module.call(nodeOf.get(f)!);
        const ctor = "calleePath" in f ? ctorOf.get(f.binding) : undefined;
        for (const a of [...(c?.args ?? []), ...(c?.kwargs ?? []).map(([, v]) => v), ...(ctor?.file === file ? [...ctor.args, ...ctor.kwargs.values()] : [])]) inputs.set(a.id, a);
      }
      const varying = [...inputs.values()].flatMap((a) => project.varying(module, a));
      if (!varying.length) continue;
      const results = project.alternatives(() => varying.forEach((v) => file.resolve(v)));
      results.slice(1).forEach(({ picks, at }) => {
        const spot = [...varying, ...(at?.tree === file.tree ? [at] : []), ...inputs.values()].find((x) => !used.has(x.startIndex));
        if (!spot) return;
        used.add(spot.startIndex);
        const loc = file.loc(spot);
        const pick = (v: ArgView) => new PickedView(project, picks, v);
        const record = (r: Record<string, ArgView> | undefined) => r && Object.fromEntries(Object.entries(r).map(([k, v]) => [k, pick(v)]));
        for (const f of chain) {
          const kwargs = f.kwargs ? { kwargs: record(f.kwargs) } : {};
          if ("calleePath" in f) facts.calls.push({ ...f, args: f.args.map(pick), ...kwargs, loc, binding: { ...f.binding, ctorArgs: f.binding.ctorArgs.map(pick), ...(f.binding.ctorKwargs ? { ctorKwargs: record(f.binding.ctorKwargs) } : {}) } });
          else facts.creations.push({ ...f, args: f.args.map(pick), ...kwargs, loc });
        }
      });
      const first = results[0].picks;
      if (results.length < 2) continue;
      for (const f of chain) {
        f.args = f.args.map((v) => new PickedView(project, first, v));
        if (f.kwargs) f.kwargs = Object.fromEntries(Object.entries(f.kwargs).map(([k, v]) => [k, new PickedView(project, first, v)]));
        if ("calleePath" in f) f.binding = { ...f.binding, ctorArgs: f.binding.ctorArgs.map((v) => new PickedView(project, first, v)) };
      }
    }
  };
  /**
   * `put_events(Entries=[{"EventBusName": b}, ...])`: the bus as a keyword `EventBusName` of its own, one call per
   * distinct bus (captures cannot index lists).
   */
  const eventBuses = () => {
    for (const f of [...facts.calls]) {
      const entries = f.calleePath[f.calleePath.length - 1] === "put_events" && /^(?:aio)?boto3$/.test(f.binding.module) ? module.call(nodeOf.get(f) ?? module.root)?.kwargs.find(([k]) => k === "Entries")?.[1] : undefined;
      if (!entries) continue;
      const buses = new Map<string, { view?: ArgView; at?: SyntaxNode }>();
      const items = project.listItems(module, entries);
      if (!items) buses.set("", { view: new LiteralView(entries.text, [], ["the entries are not statically known"]) });
      for (const i of items ?? []) {
        const v = project.eval(i.mod, i.node);
        const e = v?.k === "expr" ? v : i;
        const o = e.mod.file.objectEntries(e.node);
        const bus = o?.entries.get("EventBusName");
        const view = bus ? e.mod.file.view(bus) : !o || o.spread ? new LiteralView(i.node.text, [], ["the event bus of an entry is not statically known"]) : undefined;
        if (!buses.has(bus?.text ?? view?.text ?? "")) buses.set(bus?.text ?? view?.text ?? "", { ...(view ? { view } : {}), ...(i.mod === module ? { at: i.node } : {}) });
      }
      const { kwargs } = f;
      [...buses.values()].forEach(({ view, at }, i) => {
        const own = { ...kwargs, ...(view ? { EventBusName: view } : {}) };
        if (i === 0) f.kwargs = own;
        else facts.calls.push({ ...f, kwargs: own, loc: at ? file.loc(at) : f.loc });
      });
    }
  };
  const creationNodes = new Set<number>();
  const pushCreation = (b: Binding, call: CallInfo) => {
    creationNodes.add(call.node.id);
    facts.creations.push(placed(call.node, {
      module: b.module,
      importedName: b.importedName,
      ...(b.ctorName !== undefined ? { ctorName: b.ctorName } : {}),
      args: b.ctorArgs,
      ...(b.ctorKwargs ? { kwargs: b.ctorKwargs } : {}),
      isNew: false,
      loc: file.loc(call.node),
      binding: b,
    }));
  };

  /**
   * Binding for a client that is not created here: imported from the module of the scan that creates it
   * (`from .clients import s3`), or a parameter / field annotated with an SDK class.
   */
  const instanceBinding = (name: string, vals: PyVal[]): Binding | undefined => {
    const v = vals[0]; // of the clients a branch chooses between, the last one
    if (!v || (vals.length > 1 && !vals.every((x) => x.maybe)) || v.k !== "obj") return undefined;
    const b: Binding = {
      name,
      module: v.module,
      importedName: v.name,
      ctorName: v.fq.slice(v.fq.lastIndexOf(".") + 1),
      ctorArgs: v.call ? v.call.args.map((a) => v.mod.file.view(a)) : [],
      ...(v.call?.kwargs.length ? { ctorKwargs: kwargsRecord(v.mod.file, v.call) } : {}),
      origin: v.call ? "alias" : "inject",
    };
    if (v.call) ctorOf.set(b, ctorFromCall(v.call, v.mod.file));
    return b;
  };
  const madeAt = new Map<number, Binding | undefined>();
  /** The object created by the innermost call of a callee chain, and the segments after that call. */
  const createdInChain = (fn: SyntaxNode): { binding: Binding; path: string[] } | undefined => {
    let inner: SyntaxNode | undefined;
    let path: string[] = [];
    const segs: string[] = [];
    for (let next: SyntaxNode | null = fn; next; ) {
      const cur = file.unwrap(next);
      if (cur.type === "call") {
        [inner, path] = [cur, [...segs]];
        next = cur.childForFieldName("function");
      } else if (cur.type === "attribute" || cur.type === "subscript") {
        const sub = cur.childForFieldName(cur.type);
        const seg = cur.type === "attribute" ? sub?.text : sub ? file.stringLiteral(sub) : undefined;
        if (seg === undefined) return undefined;
        segs.unshift(seg);
        next = cur.childForFieldName(cur.type === "attribute" ? "object" : "value");
      } else break;
    }
    if (!inner) return undefined;
    if (!madeAt.has(inner.id)) madeAt.set(inner.id, analyzeInit("", inner)?.b);
    const binding = madeAt.get(inner.id);
    return binding && path.length ? { binding, path } : undefined;
  };
  /** Clients made by a factory function or method of the scan: `conn = get_conn()`, `with self.db() as c`. */
  const fromFactory = (name: string, call: SyntaxNode, r: ReturnType<typeof resolveChain>, c: CallInfo): Binding | undefined => {
    if (r && (r.binding.origin !== "import" || !project.resolveModule(abs, r.binding.module))) return undefined;
    const made = instanceBinding(name, project.evalQuick(module, call));
    if (made) return made;
    const fn = c.node.childForFieldName("function");
    const inner = fn ? createdInChain(fn) : undefined; // `cur = get_conn().cursor()`
    if (!inner || inner.binding.origin === "import") return undefined;
    const b: Binding = { ...inner.binding, name, origin: "derived" };
    const ct = ctorOf.get(inner.binding);
    if (ct) ctorOf.set(b, ct);
    return b;
  };

  /** Binding produced by an initializer expression (TS analyzeInit equivalent). */
  const analyzeInit = (name: string, init: SyntaxNode): { b: Binding; call?: CallInfo } | undefined => {
    const e = file.unwrap(init);
    if (e.type === "call") {
      const c = module.call(e);
      const fn = e.childForFieldName("function");
      const r = fn ? resolveChain(fn) : undefined;
      if (!c) return undefined;
      const made = fromFactory(name, e, r, c);
      if (made) return { b: made };
      if (!r) return undefined;
      const src = r.binding;
      if (src.origin === "import" && src.module === "contextlib" && c.args.length === 1 && /(?:^|\.)closing$/.test(fn!.text)) return analyzeInit(name, c.args[0]);
      if (src.origin === "import") {
        const ctorName = r.path.length ? r.path[r.path.length - 1] : src.importedName === "*" ? r.root.split(".").pop()! : src.importedName;
        const b: Binding = {
          name,
          module: src.module,
          importedName: src.importedName,
          ctorName,
          ctorArgs: c.args.map((a) => file.view(a)),
          ...(c.kwargs.length ? { ctorKwargs: kwargsRecord(file, c) } : {}),
          origin: "factory",
        };
        ctorOf.set(b, ctorFromCall(c));
        return { b, call: c };
      }
      const b: Binding = { ...src, name, origin: "derived" };
      const ct = ctorOf.get(src);
      if (ct) ctorOf.set(b, ct);
      const last = r.path[r.path.length - 1];
      if (mod(src, RE.aioPika) && /^(?:declare|get)_(?:exchange|queue)$/.test(last ?? "")) {
        amqpRes.set(b, { kind: last.endsWith("exchange") ? "exchange" : "queue", name: c.args[0] ?? c.kwargs.find(([k]) => k === "name")?.[1] });
      }
      return { b };
    }
    if (e.type === "identifier" || e.type === "attribute" || e.type === "subscript") {
      const r = resolveChain(e);
      if (!r) return undefined;
      const src = r.binding;
      if (e.type === "subscript" && src.origin === "import") return undefined; // os.environ["X"] is a value, not a client
      let b: Binding;
      if (r.path.length === 0) b = { ...src, name, origin: src.origin === "import" ? "import" : "alias" };
      else if (src.origin === "import") b = { name, module: src.module, importedName: r.path[r.path.length - 1], ctorArgs: [], origin: "import" };
      else {
        b = { ...src, name, origin: "derived" };
        accessOf.set(b, { base: src, prefix: r.path });
      }
      const ct = ctorOf.get(src);
      if (ct && b.origin !== "import") ctorOf.set(b, ct);
      return { b };
    }
    return undefined;
  };

  const bindTarget = (target: SyntaxNode, init: SyntaxNode) => {
    let name: string;
    let scope: SyntaxNode;
    if (target.type === "identifier") {
      name = target.text;
      scope = scopeNode(target);
    } else if (target.type === "attribute") {
      const obj = target.childForFieldName("object");
      const attr = target.childForFieldName("attribute");
      if (obj?.type !== "identifier" || !attr || (obj.text !== "self" && obj.text !== "cls")) return;
      name = `${obj.text}.${attr.text}`;
      scope = scopeNode(target, true);
    } else return;
    const a = analyzeInit(name, init);
    if (!a) {
      // `client = None` before or after a branch that creates it
      if (!name.includes(".") && !(file.unwrap(init).type === "none" && scopes.get(scope.id)?.get(name))) setScoped(scope, name, null);
      return;
    }
    setScoped(scope, name, a.b);
    facts.bindings.push(a.b);
    if (a.call) pushCreation(a.b, a.call);
  };

  // ------------------------------------------------------------ Django models
  const djModels = djangoIndex(ctx);
  const fileDir = abs.split(/[\\/]/).slice(0, -1).join("/");
  /** The Django model a `from <module> import <name>` refers to (path match, else a unique name from a *models* module). */
  const modelFor = (name: string, module: string): DjangoModel | undefined => {
    const list = djModels.get(name);
    if (!list) return undefined;
    let modPath: string;
    if (module.startsWith(".")) {
      const dots = /^\.+/.exec(module)![0].length;
      const up = fileDir.split("/").slice(0, fileDir.split("/").length - (dots - 1));
      modPath = [...up, ...module.slice(dots).split(".").filter(Boolean)].join("/");
    } else modPath = module.replace(/\./g, "/");
    const norm = (f: string) => f.replace(/\\/g, "/");
    const hits = list.filter((m) => {
      const f = norm(m.file).replace(/\.py$/, "");
      const dir = f.split("/").slice(0, -1).join("/");
      return module.startsWith(".") ? f === modPath || dir === modPath : f.endsWith("/" + modPath) || dir.endsWith("/" + modPath);
    });
    if (hits.length === 1) return hits[0];
    if (!hits.length && list.length === 1 && /models/.test(module)) return list[0];
    return undefined;
  };
  const modelBinding = (name: string, m: DjangoModel): Binding => ({
    name,
    module: "django.db.models",
    importedName: m.name,
    ctorName: "Model",
    ctorArgs: [],
    origin: "class",
    className: m.name,
    classProps: { db_table: djangoTableView(m) },
  });

  const importBinding = (n: SyntaxNode, name: string, module: string, importedName: string) => {
    const m = /^[A-Z]/.test(importedName) ? modelFor(importedName, module) : undefined;
    const shared = m || importedName === "*" ? undefined : instanceBinding(name, project.quick(() => project.evalImport(abs, module, importedName)));
    const b: Binding = m ? modelBinding(name, m) : shared ?? { name, module, importedName, ctorArgs: [], origin: "import" };
    setScoped(scopeNode(n), name, b);
    facts.bindings.push(b);
  };

  /** `__tablename__`, below the schema of the class when it has one. */
  const declaredTable = (at: SyntaxNode, name: SyntaxNode): ArgView => {
    const cls = module.classOf(at);
    const table = cls && /schema/.test(project.text(abs) ?? "") ? tableOf(project, { mod: module, node: cls }) : undefined;
    return table?.text.includes(".") || table?.notes.some((x) => x.startsWith("table schema")) ? table : file.view(name);
  };

  // pass 1: imports, bindings, ORM tables (document order)
  const bind = (n: SyntaxNode): void => {
    switch (n.type) {
      case "import_statement": {
        for (const d of n.childrenForFieldName("name")) {
          if (!d) continue;
          const module = (d.type === "aliased_import" ? d.childForFieldName("name") : d)?.text ?? "";
          if (!module) continue;
          if (d.type === "aliased_import") {
            const local = d.childForFieldName("alias")?.text ?? module;
            facts.imports.push({ module, kind: "namespace", local, importedName: "*", loc: file.loc(n) });
            importBinding(n, local, module, "*");
          } else {
            const first = module.split(".")[0];
            facts.imports.push({ module, kind: "namespace", local: first, importedName: "*", loc: file.loc(n) });
            if (module.includes(".")) {
              importBinding(n, module, module, "*");
              if (!lookup(first, n)) importBinding(n, first, first, "*");
            } else importBinding(n, first, first, "*");
          }
        }
        return;
      }
      case "import_from_statement": {
        const module = n.childForFieldName("module_name")?.text ?? "";
        if (!module) return;
        if (named(n).some((c) => c.type === "wildcard_import")) {
          facts.imports.push({ module, kind: "namespace", importedName: "*", loc: file.loc(n) });
          return;
        }
        for (const d of n.childrenForFieldName("name")) {
          if (!d) continue;
          const imported = (d.type === "aliased_import" ? d.childForFieldName("name") : d)?.text ?? "";
          const local = d.type === "aliased_import" ? (d.childForFieldName("alias")?.text ?? imported) : imported;
          if (!imported) continue;
          facts.imports.push({ module, kind: "named", local, importedName: imported, loc: file.loc(n) });
          importBinding(n, local, module, imported);
        }
        return;
      }
      case "assignment": {
        const left = n.childForFieldName("left");
        const right = n.childForFieldName("right");
        const type = n.childForFieldName("type");
        if (left?.type === "identifier" && type && scopeNode(n).type === "class_definition") {
          // annotated field (dataclass / DI): `client: httpx.AsyncClient`
          const b = instanceBinding(`self.${left.text}`, project.evalType(module, type));
          if (b) {
            setScoped(scopeNode(n), b.name, b);
            facts.bindings.push(b);
          }
        }
        if (!left || !right) return;
        if (left.type === "identifier" && left.text === "__tablename__" && scopeNode(n).type === "class_definition") {
          facts.creations.push({ module: "sqlalchemy", importedName: "__tablename__", ctorName: "__tablename__", args: [declaredTable(n, right)], isNew: false, loc: file.loc(n) });
        }
        if (right.type === "assignment") return; // chained a = b = x: handled via inner node
        bindTarget(left, right);
        return;
      }
      case "function_definition": {
        // annotated parameters: `def save(cur: pyodbc.Cursor)`, `client: Annotated[S3Client, Depends(...)]`
        for (const p of named(n.childForFieldName("parameters"))) {
          const type = p.childForFieldName("type");
          const id = p.type === "typed_parameter" ? p.namedChild(0) : p.childForFieldName("name");
          if (!type || id?.type !== "identifier") continue;
          const b = instanceBinding(id.text, project.evalType(module, type));
          if (!b) continue;
          setScoped(n, id.text, b);
          facts.bindings.push(b);
        }
        return;
      }
      case "class_definition": {
        // a Django model declared in this file: bind its name (module scope) + one synthetic creation
        const name = n.childForFieldName("name")?.text;
        const m = name && scopeNode(n).id === module.root.id ? djModels.get(name)?.find((x) => x.file === abs) : undefined;
        if (m && name) {
          const b = modelBinding(name, m);
          setScoped(module.root, name, b);
          facts.bindings.push(b);
          facts.creations.push({ module: "django.db.models", importedName: name, ctorName: "__django_model__", args: [djangoTableView(m)], isNew: false, loc: file.loc(n) });
        }
        return;
      }
      case "with_item": {
        const v = n.childForFieldName("value");
        if (v?.type !== "as_pattern") return;
        const value = v.namedChild(0);
        const alias = v.childForFieldName("alias");
        const target = alias?.namedChild(0) ?? alias;
        if (value && target) bindTarget(target, value);
        return;
      }
    }
  };
  module.binders.forEach(bind);

  // unassigned calls rooted at an import binding are creations too (`Table("t", md)`, `text("SELECT ...")`)
  const callNodes = module.calls;
  const resolved = new Map<number, { info: CallInfo; binding: Binding; path: string[]; root: string }>();
  for (const n of callNodes) {
    const info = module.call(n);
    const fn = n.childForFieldName("function");
    if (!info || !fn) continue;
    let r = resolveChain(fn);
    // `WebClient(token=t).chat_postMessage(...)`, `get_conn().execute(...)`: a call on a client made in the same expression
    const made = !r || r.binding.origin === "import" ? createdInChain(fn) : undefined;
    if (made && made.binding.origin !== "import") r = { ...made, root: `${fn.text.slice(0, fn.text.indexOf("(") + 1)})` };
    if (!r) continue;
    const args = info.args.map((a) => file.view(a));
    const kwargs = info.kwargs.length ? { kwargs: kwargsRecord(file, info) } : {};
    resolved.set(n.id, { info, ...r });
    facts.calls.push(placed(n, { root: r.root, binding: r.binding, calleePath: r.path, args, ...kwargs, isNew: false, loc: file.loc(n) }));
    if (r.binding.origin === "import" && !creationNodes.has(n.id)) {
      const b = r.binding;
      const ctorName = r.path.length ? r.path[r.path.length - 1] : b.importedName === "*" ? r.root.split(".").pop()! : b.importedName;
      facts.creations.push(placed(n, { module: b.module, importedName: b.importedName, ctorName, args, ...kwargs, isNew: false, loc: file.loc(n) }));
    }
  }
  for (const c of facts.creations) {
    const statement = c.module === "pandas" && /^read_sql/.test(c.ctorName ?? "") ? module.call(nodeOf.get(c)!)?.args[0] : undefined;
    if (statement && project.evalAll(module, statement).some((v) => v.k === "obj" || v.k === "class")) c.args = []; // select(...) and text(...) have facts of their own
    // Table("stock", metadata, schema="wh"), MetaData(schema="wh")
    if (c.ctorName !== "Table" || !/^sqlalchemy(?:\.|$)/.test(c.module) || !c.args[0]) continue;
    const n = nodeOf.get(c);
    const info = n && module.call(n);
    if (info?.args[0] && file.stringLiteral(info.args[0]) !== undefined) c.args = [qualifiedTable(project, module, info) ?? c.args[0], ...c.args.slice(1)];
  }
  branchCopies();
  eventBuses();
  endpointFacts(project, module, facts);

  // Django migrations: migrations.CreateModel(name="Order", fields=[...], options={"db_table": ...})
  for (const n of callNodes) {
    const r = resolved.get(n.id);
    if (!r || !/^django\.db(?:\.migrations)?$/.test(r.binding.module)) continue;
    const isCreate =
      (r.binding.importedName === "migrations" && r.path.length === 1 && r.path[0] === "CreateModel") ||
      (r.binding.module === "django.db.migrations" && (r.path.length ? r.path.join(".") === "CreateModel" : r.binding.importedName === "CreateModel"));
    if (!isCreate) continue;
    const nameNode = r.info.kwargs.find(([k]) => k === "name")?.[1] ?? r.info.args[0];
    const modelName = nameNode ? file.stringLiteral(nameNode) : undefined;
    const optNode = r.info.kwargs.find(([k]) => k === "options")?.[1] ?? r.info.args[2];
    const dbTable = optNode ? file.view(optNode).prop("db_table") : undefined;
    let view: ArgView | undefined;
    if (dbTable && typeof dbTable !== "string") {
      const r = dbTable.resolveString(ctx);
      view = r.problems.length ? dbTable : new LiteralView(sqlName(r.text), r.notes);
    }
    else if (modelName) {
      const app = djangoApp(abs);
      view = new LiteralView(`${app}_${modelName.toLowerCase()}`, [`Django table name convention (${app}.${modelName} -> ${app}_${modelName.toLowerCase()})`]);
    }
    if (view) facts.creations.push({ module: "django.db.migrations", importedName: "CreateModel", ctorName: "__django_create_model__", args: [view], isNew: false, loc: file.loc(n) });
  }
  facts.creations.sort((a, b) => a.loc.line - b.loc.line || a.loc.column - b.loc.column);

  // ------------------------------------------------------------ helpers for semantics
  const kw = (c: CallInfo, name: string) => c.kwargs.find(([k]) => k === name)?.[1];
  const valueOf = (node: SyntaxNode) => valueIn(module, node);
  /** Topic list argument: list/tuple literal (or same-file const) of topics, else a single value. */
  const topicNodes = (node: SyntaxNode | undefined): SyntaxNode[] => {
    if (!node) return [];
    let u = file.unwrap(node);
    if (u.type === "conditional_expression") return [u.namedChild(0), u.namedChild(2)].flatMap((a) => (a ? topicNodes(a) : []));
    if (u.type === "identifier") {
      const c = file.constNode(u.text);
      if (c && /^(?:list|tuple|set)$/.test(file.unwrap(c).type)) u = file.unwrap(c);
    }
    if (u.type === "list" || u.type === "tuple" || u.type === "set") return named(u).filter((x) => x.type !== "comment");
    return [node];
  };
  const message = (kind: "producers" | "consumers", system: string, node: SyntaxNode | undefined, at: SyntaxNode, framework: string, id = (v: NamedValue) => v) => {
    if (!node) {
      facts[kind].push({ system, topic: null, confidence: "dynamic", reason: `${system} topic argument missing`, loc: file.loc(at), framework });
      return;
    }
    for (const { value } of project.alternatives(() => valueOf(node))) {
      const v = id(value);
      facts[kind].push({ system, topic: v.topic, confidence: v.confidence, reason: v.reason, evidence: v.evidence, loc: file.loc(at), framework });
    }
  };

  // ------------------------------------------------------------ app objects, prefixes
  const isCelery = (b?: Binding) => mod(b, RE.celery) && b!.ctorName === "Celery";
  const mounts = RouterMounts.of(project);
  /** Routers / apps an expression denotes (created here, imported, returned by a factory or passed as an argument). */
  const routersAt = (node: SyntaxNode | null | undefined): { v: PyVal; fw: Framework }[] =>
    (node ? project.evalAll(module, node) : []).flatMap((v) => {
      const fw = mounts.framework(v);
      return fw ? [{ v, fw }] : [];
    });
  const pushRoute = (method: string, r: Resolved, uncertain: string | undefined, text: string, at: SyntaxNode, framework: string) => {
    const t = toHttpTarget(r.text === "" ? { ...r, text: "/" } : r, text, true);
    const reasons = uncertain ? [uncertain, ...(t.confidence === "exact" ? [...r.notes, ...r.problems] : t.reasons)] : t.reasons;
    const confidence = uncertain && t.confidence === "exact" ? "inferred" : t.confidence;
    facts.routes.push({ method, path: t.path, confidence, reason: [...new Set(reasons)].join("; ") || undefined, evidence: r.evidence?.length ? r.evidence : undefined, loc: file.loc(at), framework });
  };
  /** A mount prefix that is not fully known makes the route `inferred`, never `exact`. */
  const doubt = (p: Prefix) => p.uncertain ?? (p.r.problems.length ? "mount prefix not statically resolvable" : undefined);
  const overLimit = (method: string, reason: string, at: SyntaxNode, framework: string) => facts.routes.push({ method, path: null, confidence: "dynamic", reason, loc: file.loc(at), framework });
  /** One route per prefix the router is mounted at. */
  const route = ({ name: method, why }: Method, router: { v: PyVal; fw: Framework }, pathNode: SyntaxNode | undefined, at: SyntaxNode) => {
    if (!pathNode) {
      facts.routes.push({ method, path: null, confidence: "dynamic", reason: `${router.fw} route without a path`, loc: file.loc(at), framework: router.fw });
      return;
    }
    for (const p of mounts.prefixes(router.v)) {
      if (p.rest) {
        overLimit(method, p.rest, at, router.fw);
        continue;
      }
      for (const { value } of project.alternatives(() => concat(p.r, file.resolve(pathNode)))) pushRoute(method, value, [doubt(p) ?? router.v.maybe, why].filter(Boolean).join("; ") || undefined, pathNode.text, at, router.fw);
    }
  };
  /** The values of an HTTP method argument: `"*"` is any method; an unknown one is ANY with the reason in `why`. */
  const methodsIn = (node: SyntaxNode | undefined, mod = module): Method[] => {
    const unknown: Method = { name: "ANY", why: "HTTP method not statically resolvable" };
    if (!node) return [unknown];
    const v = project.eval(mod, node); // http.HTTPMethod.GET
    const member = v?.k === "ext" ? /^http\.HTTPMethod\.([A-Z]+)$/.exec(v.fq)?.[1] : undefined;
    if (member) return [{ name: member }];
    return project.alternatives(() => valueIn(mod, node, "HTTP method")).map(({ value: m }) => {
      if (m.topic === null) return unknown;
      return { name: m.topic === "*" ? "ANY" : m.topic.toUpperCase(), ...(m.confidence === "exact" ? {} : { why: m.reason ?? "HTTP method is not a literal" }) };
    });
  };
  /** `methods=[...]` of a route; without one the framework's default, GET. */
  const methodsOf = (node: SyntaxNode | undefined): Method[] => {
    if (!node || file.unwrap(node).type === "none") return [{ name: "GET" }];
    const all = project.listItems(module, node)?.flatMap((i) => methodsIn(i.node, i.mod)) ?? methodsIn(undefined);
    return all.length ? all.filter((m, i) => all.findIndex((x) => x.name === m.name) === i) : [{ name: "GET" }];
  };

  // ------------------------------------------------------------ decorators: routes, celery tasks
  const celeryTasks = CeleryTasks.of(project);
  const taskNames = new Map<string, ReturnType<typeof valueOf>>();
  for (const dd of nodesOf(module.root, "decorated_definition")) {
    const def = dd.childForFieldName("definition");
    const fnName = def?.type === "function_definition" ? def.childForFieldName("name")?.text : undefined;
    for (const dec of named(dd)) {
      if (dec.type !== "decorator") continue;
      const expr = dec.namedChild(0);
      if (!expr) continue;
      const callNode = expr.type === "call" ? expr : undefined;
      const target = callNode?.childForFieldName("function");
      const verb = target?.type === "attribute" ? (target.childForFieldName("attribute")?.text ?? "") : "";
      const dc = HTTP_VERBS.has(verb) || verb === "api_route" || verb === "route" || verb === "view" ? module.call(callNode!) : undefined;
      if (dc) {
        const routers = routersAt(target!.childForFieldName("object"));
        for (const x of routers) {
          const pathNode = dc.args[0] ?? kw(dc, x.fw === "flask" ? "rule" : "path");
          if (HTTP_VERBS.has(verb)) route({ name: verb.toUpperCase() }, x, pathNode, dec);
          else if (verb === (x.fw === "fastapi" ? "api_route" : x.fw === "flask" ? "route" : "")) for (const m of methodsOf(kw(dc, "methods"))) route(m, x, pathNode, dec);
          else if (verb === "view" && x.fw === "aiohttp") route({ name: "ANY" }, x, pathNode, dec);
        }
        if (routers.length) continue;
      }
      const r = callNode ? resolved.get(callNode.id) : resolveChain(expr) ? { ...resolveChain(expr)!, info: undefined } : undefined;
      if (!r) continue;
      const b = r.binding;
      const last = r.path[r.path.length - 1];
      const c = r.info;

      // celery task
      const celeryTask = (isCelery(b) && r.path.length === 1 && last === "task") || (mod(b, RE.celery) && (b.importedName === "shared_task" ? r.path.length === 0 : b.origin === "import" && r.path.length === 1 && last === "shared_task"));
      if (celeryTask && fnName) {
        const nameNode = c ? kw(c, "name") : undefined;
        const v = nameNode ? valueOf(nameNode) : { topic: fnName, confidence: "exact" as const, reason: undefined, evidence: undefined };
        taskNames.set(fnName, v);
        facts.consumers.push({ system: "celery", topic: v.topic, confidence: v.confidence, reason: v.reason, evidence: v.evidence, loc: file.loc(dec), framework: "celery" });
        continue;
      }
    }
  }

  // ------------------------------------------------------------ imperative routes
  const RESTFUL_API = /^flask_rest(?:ful|x|plus)\.(?:\w+\.)*Api$/;
  /** flask_restful `api.add_resource(Orders, "/orders", "/orders/<id>")`: the HTTP verbs that the class defines, on every URL. */
  const resourceRoutes = (n: SyntaxNode, c: CallInfo, obj: SyntaxNode) => {
    const [resource, ...urls] = c.args;
    for (const api of urls.length ? project.evalAll(module, obj) : []) {
      if ((api.k !== "obj" && api.k !== "inst") || !project.typeNames(api).some((t) => RESTFUL_API.test(t))) continue;
      const home = api.k === "obj" ? api.mod : api.callMod;
      const appNode = api.call ? (api.call.args[0] ?? kw(api.call, "app")) : undefined;
      const app = home && appNode ? project.evalAll(home, appNode).find((v) => mounts.framework(v) === "flask") : undefined;
      const prefixNode = api.call && kw(api.call, "prefix");
      const own = home && prefixNode ? home.file.resolve(prefixNode) : undefined;
      const above: Prefix[] = app ? mounts.prefixes(app) : [{ r: { text: "", notes: [], problems: [], evidence: [] }, uncertain: "the app or blueprint of this Api is not known; a prefix may be missing" }];
      const cls = project.eval(module, resource);
      const verbs = cls?.k === "class" ? [...new Set(project.mro(cls).flatMap((k) => [...HTTP_VERBS].filter((v) => k.mod.own(v, k.node).some((s) => s.t === "def"))))] : [];
      const methods: Method[] = verbs.length ? verbs.map((v) => ({ name: v.toUpperCase() })) : [{ name: "ANY", why: "the methods of the resource class are not known" }];
      for (const url of urls) for (const m of methods) for (const p of above) {
        if (p.rest) overLimit(m.name, p.rest, n, "flask");
        else pushRoute(m.name, concat(own ? concat(p.r, own) : p.r, file.resolve(url)), [doubt(p), m.why].filter(Boolean).join("; ") || undefined, url.text, n, "flask");
      }
    }
  };
  const django = DjangoUrls.of(project);
  const mentionsAiohttp = file.source.includes("aiohttp");
  const mentionsDjango = file.source.includes("django");
  /**
   * `app.add_api_route` (FastAPI), `app.add_url_rule` (Flask), `app.router.add_get|add_route|add_view` and
   * `web.get|route|view` in a route list (aiohttp), Django `path|re_path|url` and DRF `router.register`.
   */
  const imperativeRoutes = (n: SyntaxNode) => {
    const fn = n.childForFieldName("function");
    const c = fn ? module.call(n) : undefined;
    if (!fn || !c) return;
    const obj = fn.type === "attribute" ? fn.childForFieldName("object") : undefined;
    const name = obj ? (fn.childForFieldName("attribute")?.text ?? "") : fn.text;
    if (obj && (name === "add_api_route" || name === "add_url_rule")) {
      const fw = name === "add_api_route" ? "fastapi" : "flask";
      for (const x of routersAt(obj)) if (x.fw === fw) for (const m of methodsOf(kw(c, "methods"))) route(m, x, c.args[0] ?? kw(c, fw === "flask" ? "rule" : "path"), n);
      return;
    }
    if (obj && name === "add_resource") return resourceRoutes(n, c, obj);
    if (obj?.type === "attribute" && /^add_(?:get|post|put|patch|delete|head|options|view|route)$/.test(name) && obj.childForFieldName("attribute")?.text === "router") {
      const verb = name.slice(4);
      const methods = verb === "route" ? methodsIn(c.args[0] ?? kw(c, "method")) : [{ name: verb === "view" ? "ANY" : verb.toUpperCase() }];
      for (const x of routersAt(obj.childForFieldName("object"))) if (x.fw === "aiohttp") for (const m of methods) route(m, x, verb === "route" ? (c.args[1] ?? kw(c, "path")) : (c.args[0] ?? kw(c, "path")), n);
      return;
    }
    if (/^(?:get|post|put|patch|delete|head|options|view|route)$/.test(name) && mentionsAiohttp) {
      const f = project.eval(module, fn);
      if (f?.k !== "ext" || !/^aiohttp\.web\w*\.\w+$/.test(f.fq)) return;
      let owner: SyntaxNode | null = n.parent;
      while (owner && !(owner.type === "call" && /\.add_routes$/.test(owner.childForFieldName("function")?.text ?? ""))) owner = owner.parent;
      const apps = routersAt(owner?.childForFieldName("function")?.childForFieldName("object")).filter((x) => x.fw === "aiohttp");
      const methods: Method[] = name === "route" ? methodsIn(c.args[0] ?? kw(c, "method")) : [{ name: name === "view" ? "ANY" : name.toUpperCase() }];
      const pathNode = name === "route" ? (c.args[1] ?? kw(c, "path")) : (c.args[0] ?? kw(c, "path"));
      for (const m of methods) {
        if (apps.length) for (const x of apps) route(m, x, pathNode, n);
        else if (pathNode) pushRoute(m.name, file.resolve(pathNode), m.why, pathNode.text, n, "aiohttp");
      }
      return;
    }
    if (name === "register" && obj && c.args.length + c.kwargs.length > 1) {
      const prefixNode = c.args[0] ?? kw(c, "prefix");
      for (const v of prefixNode ? project.evalAll(module, obj) : []) {
        if (!django.isRouter(v)) continue;
        for (const x of django.registered(module, v, prefixNode!, c.args[1] ?? kw(c, "viewset"))) {
          if (x.rest) {
            overLimit(x.method, x.rest, n, "django-rest-framework");
            continue;
          }
          pushRoute(x.method, x.path, x.uncertain ?? (x.path.problems.length ? "route prefix not statically resolvable" : undefined), prefixNode!.text, n, "django-rest-framework");
        }
      }
      return;
    }
    const url = mentionsDjango && c.args.length + c.kwargs.length > 1 ? django.urlFn(module, n) : undefined;
    if (url && url !== "include") {
      const view = c.args[1] ?? kw(c, "view");
      const u = view ? file.unwrap(view) : undefined;
      // include(...) and `router.urls` are mounts, not views
      if (!u || (u.type === "call" && django.urlFn(module, u) === "include") || (u.type === "attribute" && u.childForFieldName("attribute")?.text === "urls" && django.isRouter(project.eval(module, u.childForFieldName("object")!)))) return;
      for (const p of django.routes(module, n)) if (p.rest) overLimit("ANY", p.rest, n, "django"); else pushRoute("ANY", p.r, doubt(p), (c.args[0] ?? view!).text, n, "django");
    }
  };

  // ------------------------------------------------------------ calls
  const pushHttpCall = (methods: Method[], r: Resolved, text: string, at: SyntaxNode, framework: string) => {
    const t = toHttpTarget(r, text);
    for (const m of methods) {
      const reason = [...t.reasons, ...(m.why ? [m.why] : [])].join("; ") || undefined;
      facts.httpCalls.push({ method: m.name, path: t.path, confidence: m.why && t.confidence === "exact" ? "inferred" : t.confidence, reason, evidence: r.evidence?.length ? r.evidence : undefined, loc: file.loc(at), framework });
    }
  };
  const KAFKA_PRODUCERS: [RegExp, string[], string[], string][] = [
    // module, producer ctor names, send methods, framework
    [RE.confluent, ["Producer", "SerializingProducer", "AIOProducer"], ["produce"], "confluent-kafka"],
    [RE.aiokafka, ["AIOKafkaProducer"], ["send", "send_and_wait", "send_batch"], "aiokafka"],
    [RE.kafkaPy, ["KafkaProducer"], ["send"], "kafka-python"],
  ];
  const KAFKA_CONSUMERS: [RegExp, string[], string][] = [
    [RE.confluent, ["Consumer", "DeserializingConsumer"], "confluent-kafka"],
    [RE.aiokafka, ["AIOKafkaConsumer"], "aiokafka"],
    [RE.kafkaPy, ["KafkaConsumer"], "kafka-python"],
  ];

  for (const n of callNodes) {
    imperativeRoutes(n);
    const r = resolved.get(n.id);
    if (!r) continue;
    const { info: c, binding: b, path } = r;
    const last = path[path.length - 1];

    // --- requests / httpx
    if (mod(b, RE.httpx) || mod(b, RE.requests)) {
      const framework = mod(b, RE.httpx) ? "httpx" : "requests";
      const isClient = b.origin !== "import" && !!b.ctorName && ["Client", "AsyncClient", "Session", "session"].includes(b.ctorName);
      let fname: string | undefined;
      if (b.origin === "import" && path.length === 1) fname = last;
      else if (b.origin === "import" && path.length === 0) fname = b.importedName;
      else if (isClient && path.length === 1) fname = last;
      if (fname && (HTTP_VERBS.has(fname) || fname === "request" || fname === "stream")) {
        let methods: Method[];
        let urlNode: SyntaxNode | undefined;
        if (HTTP_VERBS.has(fname)) {
          methods = [{ name: fname.toUpperCase() }];
          urlNode = c.args[0] ?? kw(c, "url");
        } else {
          methods = methodsIn(c.args[0] ?? kw(c, "method"));
          urlNode = c.kwargs.length && kw(c, "url") ? kw(c, "url") : c.args[1];
        }
        const ctor = isClient ? ctorOf.get(b) : undefined;
        const baseNode = ctor?.kwargs.get("base_url");
        if (!urlNode) {
          facts.httpCalls.push({ method: methods[0].name, path: null, confidence: "dynamic", reason: `${framework}: request without URL`, loc: file.loc(n), framework });
          continue;
        }
        const url = () => {
          const ur = file.resolve(urlNode!);
          return baseNode && !/^[a-z][a-z0-9+.-]*:\/\//i.test(ur.text) ? concat(ctor!.file.resolve(baseNode), ur) : ur;
        };
        for (const { value } of project.alternatives(url)) pushHttpCall(methods, value, urlNode.text, n, framework);
        continue;
      }
    }

    // --- redis-py pub/sub + streams -> queue:redis:<channel|stream> (rules/python.yaml's generic
    // db:redis rule excludes these commands via notCallPattern)
    if (mod(b, RE.redis) && b.origin !== "import" && path.length === 1) {
      const pos = (i: number, k: string) => c.args[i] ?? kw(c, k);
      const streamKeys = (d: SyntaxNode | undefined): SyntaxNode[] => {
        if (!d) return [];
        let u = file.unwrap(d);
        if (u.type === "identifier" && file.constNode(u.text)) u = file.unwrap(file.constNode(u.text)!);
        if (u.type !== "dictionary") return [d];
        return named(u).filter((p) => p.type === "pair").map((p) => p.childForFieldName("key")!).filter(Boolean);
      };
      let sinks: [("producers" | "consumers"), SyntaxNode[]] | undefined;
      if (last === "publish" || last === "spublish") sinks = ["producers", [pos(0, "channel")].filter((x): x is SyntaxNode => !!x)];
      else if (last === "xadd") sinks = ["producers", [pos(0, "name")].filter((x): x is SyntaxNode => !!x)];
      else if (last === "subscribe" || last === "psubscribe" || last === "ssubscribe") sinks = ["consumers", c.args.filter((a) => file.unwrap(a).type !== "list_splat")]; // `ch=handler` kwargs: not modelled
      else if (last === "xread") sinks = ["consumers", streamKeys(pos(0, "streams"))];
      else if (last === "xreadgroup") sinks = ["consumers", streamKeys(pos(2, "streams"))];
      if (sinks) {
        if (!sinks[1].length) message(sinks[0], "redis", undefined, n, "redis-py");
        for (const t of sinks[1]) message(sinks[0], "redis", t, n, "redis-py");
        continue;
      }
    }

    // --- aio-pika: exchange.publish(msg, routing_key=) / queue.consume|iterator() on declared resources
    const res = amqpRes.get(b);
    if (res && path.length === 1) {
      if (res.kind === "exchange" && last === "publish") {
        message("producers", "rabbitmq", res.name, n, "aio-pika");
        continue;
      }
      if (res.kind === "queue" && (last === "consume" || last === "iterator")) {
        message("consumers", "rabbitmq", res.name, n, "aio-pika");
        continue;
      }
    }

    // --- Kafka producers / consumers
    let handled = false;
    for (const [re, ctors, methods, framework] of KAFKA_PRODUCERS) {
      if (b.origin !== "import" && mod(b, re) && ctors.includes(b.ctorName ?? "") && path.length === 1 && methods.includes(last)) {
        message("producers", "kafka", c.args[0] ?? kw(c, "topic"), n, framework);
        handled = true;
      }
    }
    for (const [re, ctors, framework] of KAFKA_CONSUMERS) {
      if (!mod(b, re)) continue;
      const ctorName = b.origin === "import" ? (path.length ? last : b.importedName) : b.ctorName;
      if (!ctorName || !ctors.includes(ctorName)) continue;
      if (b.origin !== "import" && path.length === 1 && last === "subscribe") {
        const arg = c.args[0] ?? kw(c, "topics");
        const nodes = topicNodes(arg);
        if (!nodes.length) message("consumers", "kafka", undefined, n, framework);
        for (const t of nodes) message("consumers", "kafka", t, n, framework);
        handled = true;
      } else if (b.origin === "import" && framework !== "confluent-kafka") {
        // AIOKafkaConsumer("t1", "t2", ...) / KafkaConsumer("t"): positional topics
        for (const a of c.args) if (file.unwrap(a).type !== "dictionary") message("consumers", "kafka", a, n, framework);
        handled = true;
      }
    }
    if (handled) continue;

    // --- celery producers
    const currentApp = mod(b, RE.celery) && b.origin === "import" && (path.length === 1 ? b.importedName === "current_app" : path.length === 2 && path[0] === "current_app");
    if (last === "send_task" && (currentApp || (isCelery(b) && path.length === 1))) {
      message("producers", "celery", c.args[0] ?? kw(c, "name"), n, "celery", (v) => celeryTasks.sent(v));
      continue;
    }
  }

  // ------------------------------------------------------------ aiohttp client
  if (project.imports("aiohttp")) {
    for (const n of callNodes) {
      const fn = n.childForFieldName("function");
      const c = module.call(n);
      const verb = fn?.type === "attribute" ? (fn.childForFieldName("attribute")?.text ?? "") : "";
      if (!c || !fn || (!HTTP_VERBS.has(verb) && verb !== "request")) continue; // ws_connect is not an HTTP call
      const session = project.evalAll(module, fn.childForFieldName("object")!).find((v) => project.typeNames(v).some((t) => /^aiohttp\.(?:client\.)?ClientSession$/.test(t)));
      const f = session ? undefined : project.eval(module, fn);
      if (!session && !(f?.k === "ext" && f.fq === "aiohttp.request")) continue;
      const isVerb = HTTP_VERBS.has(verb);
      const methods = isVerb ? [{ name: verb.toUpperCase() }] : methodsIn(c.args[0] ?? kw(c, "method"));
      const urlNode = kw(c, "url") ?? c.args[isVerb ? 0 : 1];
      if (!urlNode) {
        facts.httpCalls.push({ method: methods[0].name, path: null, confidence: "dynamic", reason: "aiohttp: request without URL", loc: file.loc(n), framework: "aiohttp" });
        continue;
      }
      const plain = (m: SitterFile, x: SyntaxNode) => {
        const u = m.unwrap(x); // yarl.URL("http://x") wraps the string
        const arg = u.type === "call" && /(?:^|\.)URL$/.test(u.childForFieldName("function")?.text ?? "") ? m.call(u)?.args[0] : undefined;
        return m.resolve(arg ?? x);
      };
      const ctor = session && (session.k === "obj" || session.k === "inst") ? session.call : undefined;
      const home = session?.k === "obj" ? session.mod : session?.k === "inst" ? session.callMod : undefined;
      const baseNode = ctor?.kwargs.find(([k]) => k === "base_url")?.[1] ?? ctor?.args[0];
      const url = () => {
        const ur = plain(file, urlNode);
        return baseNode && baseNode.type !== "none" && home && !/^[a-z][a-z0-9+.-]*:\/\//i.test(ur.text) ? concat(plain(home.file, baseNode), ur) : ur;
      };
      for (const { value } of project.alternatives(url)) pushHttpCall(methods, value, urlNode.text, n, "aiohttp");
    }
  }

  // celery `task.delay()` / `task.apply_async()` on same-file tasks or imported functions
  for (const n of callNodes) {
    const c = module.call(n);
    const ch = c?.chain;
    const method = ch?.path[ch.path.length - 1];
    if (!c || !ch || (method !== "delay" && method !== "apply_async")) continue;
    const direct = ch.path.length === 1;
    const known = celeryTasks.task(project.evalQuick(module, n.childForFieldName("function")!.childForFieldName("object")!)[0]);
    // `tasks.add.delay()`; a task without a name of its own has the function's
    const named = known === "unnamed" ? (direct ? undefined : { topic: ch.path[ch.path.length - 2], confidence: "exact" as const, reason: undefined, evidence: undefined }) : known;
    const task = (direct ? taskNames.get(ch.root) : undefined) ?? named;
    if (task) {
      facts.producers.push({ system: "celery", topic: task.topic, confidence: task.confidence, reason: task.reason, evidence: task.evidence, loc: file.loc(n), framework: "celery" });
      continue;
    }
    const b = direct ? lookup(ch.root, ch.rootNode) : undefined;
    if (b && b.origin === "import" && b.importedName !== "*" && !/^(?:celery|kombu)(?:\.|$)/.test(b.module)) {
      facts.producers.push({
        system: "celery",
        topic: b.importedName,
        confidence: "inferred",
        reason: `celery task name assumed to be the function name (${b.importedName} imported from ${b.module})`,
        loc: file.loc(n),
        framework: "celery",
      });
    }
  }

  // ------------------------------------------------------------ locust load tests
  // `<user>.client.get|post|...|request(...)` -> HTTP calls against the target host, where <user> is
  // `self` inside a class subclassing HttpUser / FastHttpUser / TaskSet / SequentialTaskSet, or the
  // first parameter of a module-level task function in a file that imports locust.
  const LOCUST_BASES = /^(?:(?:Fast)?HttpUser|(?:Sequential)?TaskSet)$/;
  const importsLocust = facts.bindings.some((b) => b.origin === "import" && mod(b, RE.locust));
  const locustClasses = nodesOf(module.root, "class_definition").filter((cls) =>
    named(cls.childForFieldName("superclasses")).some((base) => {
      if (base.type !== "identifier" && base.type !== "attribute") return false;
      const r = resolveChain(base);
      const name = r ? (r.path.length ? r.path[r.path.length - 1] : r.binding.importedName) : "";
      return !!r && mod(r.binding, RE.locust) && LOCUST_BASES.test(name);
    }),
  );
  const userParam = (n: SyntaxNode, name: string): boolean => {
    if (name === "self") return locustClasses.some((cls) => n.startIndex >= cls.startIndex && n.endIndex <= cls.endIndex);
    if (!importsLocust) return false;
    let fn: SyntaxNode | null = n.parent;
    while (fn && fn.type !== "function_definition") fn = fn.parent;
    if (!fn || (fn.parent?.type === "block" && fn.parent.parent?.type === "class_definition")) return false; // methods use self
    const first = named(fn.childForFieldName("parameters"))[0];
    return first?.type === "identifier" && first.text === name;
  };
  if (importsLocust) {
    for (const n of callNodes) {
      const c = module.call(n);
      const ch = c?.chain;
      // chain() folds `self.x` into the root: `self.client.get` -> root "self.client", path ["get"]
      const segs = ch ? [...ch.root.split("."), ...ch.path] : [];
      if (!c || segs.length !== 3 || segs[1] !== "client" || !userParam(n, segs[0])) continue;
      const verb = segs[2];
      const isVerb = HTTP_VERBS.has(verb);
      if (!isVerb && verb !== "request") continue;
      const methods = isVerb ? [{ name: verb.toUpperCase() }] : methodsIn(c.args[0] ?? kw(c, "method"));
      const urlNode = isVerb ? c.args[0] ?? kw(c, "url") : c.args[1] ?? kw(c, "url");
      if (!urlNode) continue;
      pushHttpCall(methods, file.resolve(urlNode), urlNode.text, n, "locust");
    }
  }

  // ------------------------------------------------------------ gRPC (grpcio generated *_pb2_grpc modules)
  const isPbGrpc = (b: Binding | undefined) => !!b && (/(?:^|\.)\w*_pb2_grpc$/.test(b.module) || /_pb2_grpc$/.test(b.importedName));
  const served = new Set<string>();
  const addServer = (short: string, methods: string[] | null, at: SyntaxNode) => {
    const p = lookupProtoService(ctx, short);
    const names = methods ? methods.filter((m) => p.rpcs.has(m)) : [...p.rpcs].sort();
    for (const m of names) {
      const key = `${p.fqn}/${m}`;
      if (served.has(key)) continue;
      served.add(key);
      facts.rpcServers.push({ service: p.fqn, method: m, loc: file.loc(at), framework: "grpcio" });
    }
  };
  // class Foo(pb2_grpc.XServicer): methods that are rpcs of X
  for (const cls of nodesOf(module.root, "class_definition")) {
    const sup = cls.childForFieldName("superclasses");
    if (!sup) continue;
    for (const base of named(sup)) {
      if (base.type !== "identifier" && base.type !== "attribute") continue;
      const r = resolveChain(base);
      const short = /(\w+)Servicer$/.exec(base.text.split(".").pop() ?? "")?.[1];
      if (!short || !r || !isPbGrpc(r.binding)) continue;
      const body = cls.childForFieldName("body");
      const methods = body
        ? named(body)
            .map((d) => (d.type === "decorated_definition" ? d.childForFieldName("definition") : d))
            .filter((d): d is SyntaxNode => !!d && d.type === "function_definition")
            .map((d) => d.childForFieldName("name")?.text ?? "")
        : [];
      addServer(short, methods, cls);
    }
  }
  for (const n of callNodes) {
    const r = resolved.get(n.id);
    if (!r || !isPbGrpc(r.binding)) continue;
    const name = r.path.length ? r.path[r.path.length - 1] : r.binding.importedName;
    const m = /^add_(\w+)Servicer_to_server$/.exec(name);
    if (m && r.path.length <= 1) {
      addServer(m[1], null, n);
      continue;
    }
    // stub.M(...): binding created by XStub(channel), one call segment past it
    const ctor = r.binding.ctorName;
    const stub = ctor ? /^(\w+)Stub$/.exec(ctor)?.[1] : undefined;
    if (!stub || r.binding.origin === "import" || r.path.length !== 1) continue;
    const p = lookupProtoService(ctx, stub);
    if (p.rpcs.size && !p.rpcs.has(r.path[0])) continue;
    const reason = p.reason ?? (p.rpcs.size ? undefined : `rpc ${r.path[0]} not confirmed by a .proto`);
    facts.rpcCalls.push({ service: p.fqn, method: r.path[0], confidence: reason ? "inferred" : "exact", ...(reason ? { reason } : {}), loc: file.loc(n), framework: "grpcio" });
  }

  ormFacts(project, module, facts, callNodes);
  sdkFacts(project, module, facts, callNodes);

  const byLoc = (a: { loc: { line: number; column: number } }, b: { loc: { line: number; column: number } }) => a.loc.line - b.loc.line || a.loc.column - b.loc.column;
  for (const k of ["creations", "routes", "httpCalls", "producers", "consumers", "rpcCalls"] as const) (facts[k] as { loc: { line: number; column: number } }[]).sort(byLoc);
  return facts;
}

registerLanguage({ id: "py", extensions: [".py"], grammar: "python", hooks: pyHooks, extractFile: extractPython });
