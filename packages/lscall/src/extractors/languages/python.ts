import { registerLanguage } from "./registry.js";
import { named, kwargsRecord, type CallInfo, type SitterFile, type SyntaxNode } from "./sitter.js";
import { toHttpTarget } from "./semantic.js";
import type { ArgView, LangBindingFact, LangFileFacts, LanguageExtractInput } from "./index.js";
import type { ExtractContext } from "../types.js";
import { lookupProtoService } from "./proto-index.js";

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
 *   creations every call rooted at an *import* binding (Python has no `new`: assigned or not), plus a
 *             synthetic creation per ORM model `__tablename__ = "t"` class attribute
 *             (module "sqlalchemy", ctorName "__tablename__", args [the value]) so rules can map
 *             model tables to db:sql:<t> with `on: new` (no assignment-level rule grammar exists).
 *   calls     every call whose callee chain is rooted at a binding (kwargs -> `kwarg:<name>`).
 *   Django    model classes from a project-wide regex index (djangoIndex): a model declared in the file
 *             or imported from its models module (`from .models import Order`, `from orders.models
 *             import Order`; a unique name from any *models* module) is a model-class binding (origin
 *             "class", module "django.db.models", ctorName "Model", className, classProps.db_table =
 *             Meta.db_table or the `<app_label>_<model>` convention as a LiteralView with a note);
 *             synthetic creations `__django_model__` (declaration) and `__django_create_model__`
 *             (migrations.CreateModel, module "django.db.migrations").
 *
 * Semantic facts (-> factsToGraph):
 *   routes     FastAPI `@app.get/post/...("/p")`, `@app.api_route(p, methods=[...])`, `add_api_route`,
 *              `APIRouter(prefix=)` + same-file `include_router(r, prefix=)` (nested); Flask
 *              `@app.route(p, methods=[...])` (default GET), `@bp.get(...)`, `add_url_rule`, Blueprint
 *              `url_prefix` (overridden by `register_blueprint(bp, url_prefix=)`); Django
 *              `path()/re_path()/url()` from django.urls / django.conf.urls -> method ANY
 *              (`include(...)` targets are skipped: cross-file).
 *   httpCalls  requests / httpx module functions (`requests.post(url)`, `httpx.request("POST", url)`,
 *              `from requests import get`), clients `httpx.Client|AsyncClient(base_url=...)` and
 *              `requests.Session()` (incl. `with ... as c`): base_url + path joined, env/const aware.
 *   producers  confluent-kafka `Producer.produce(topic)`, aiokafka `AIOKafkaProducer.send|send_and_wait`,
 *              kafka-python `KafkaProducer.send`; celery `task.delay()/apply_async()` (same-file task
 *              name, else the imported function name — inferred), `app.send_task("name")`.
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
 */

type Resolved = ReturnType<SitterFile["resolve"]>;
type Binding = LangBindingFact;
interface Ctor {
  args: SyntaxNode[];
  kwargs: Map<string, SyntaxNode>;
}

const HTTP_VERBS = new Set(["get", "post", "put", "patch", "delete", "head", "options"]);
const SCOPE_TYPES = new Set(["function_definition", "class_definition", "lambda"]);
const mod = (b: Binding | undefined, re: RegExp) => !!b && re.test(b.module);
const RE = {
  fastapi: /^fastapi(?:\.|$)/,
  flask: /^flask(?:\.|$)/,
  django: /^django\.(?:urls|conf\.urls)(?:\.|$)/,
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

/** A constant string as an ArgView (synthetic facts: Django table names). */
class LiteralView implements ArgView {
  constructor(
    readonly text: string,
    private readonly notes: string[] = [],
  ) {}
  get bareText(): string {
    return this.text;
  }
  isStringLike(): boolean {
    return true;
  }
  resolveString(): Resolved {
    return { text: this.text, notes: [...this.notes], problems: [], evidence: [] };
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
const djangoTableView = (m: DjangoModel) => new LiteralView(m.table, m.explicit ? [] : [`Django table name convention (${m.app}.${m.name} -> ${m.table})`]);

/**
 * Regex index over every `.py` file of the scan: Django model classes (`class X(models.Model)`, and
 * subclasses of models / abstract models found anywhere in the scan, by simple name). Abstract models
 * (`Meta.abstract = True`) are bases only; proxy models (`Meta.proxy = True`) use their parent's table.
 * Table = `Meta.db_table`, else `<app_label>_<modelname lowercased>` (app_label = `Meta.app_label`, else
 * the folder holding models.py / the models/ package).
 */
function djangoIndex(ctx: ExtractContext): Map<string, DjangoModel[]> {
  let idx = djangoCache.get(ctx);
  if (idx) return idx;
  idx = new Map();
  const classes: { name: string; bases: string[]; body: string; file: string; djangoModels: boolean }[] = [];
  for (const abs of ctx.files) {
    if (!abs.endsWith(".py")) continue;
    let text: string;
    try {
      text = ctx.readText(abs);
    } catch {
      continue;
    }
    if (!/\bclass\s+\w+\s*\(/.test(text)) continue;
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
      const direct = c.djangoModels && c.bases.some((b) => /^(?:models\.|django\.db\.models\.)?Model$/.test(b));
      const parentName = c.bases.map((b) => b.split(".").pop()!).find((b) => [...known.entries()].some(([k]) => k.endsWith(`\u0000${b}`)));
      if (!direct && !parentName) continue;
      const meta = /\n[ \t]+class[ \t]+Meta\b[^\n]*:([\s\S]*?)(?=\n[ \t]{0,4}(?:def|class|@)\b|\n\S|$)/.exec(c.body)?.[1] ?? "";
      const abstract = /\babstract\s*=\s*True\b/.test(meta);
      const proxy = /\bproxy\s*=\s*True\b/.test(meta);
      const dbTable = /\bdb_table\s*=\s*["']([^"']+)["']/.exec(meta)?.[1];
      const appLabel = /\bapp_label\s*=\s*["']([^"']+)["']/.exec(meta)?.[1] ?? djangoApp(c.file);
      const parent = parentName ? [...known.entries()].find(([k]) => k.endsWith(`\u0000${parentName}`))?.[1] : undefined;
      let table: string | undefined;
      let explicit = false;
      if (abstract) table = undefined;
      else if (dbTable) [table, explicit] = [dbTable.toLowerCase(), true];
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

function concat(a: Resolved, b: Resolved): Resolved {
  let text = a.text + b.text;
  if (a.text && b.text && !a.text.endsWith("/") && !b.text.startsWith("/") && !b.text.startsWith("?")) text = `${a.text}/${b.text}`;
  return { text, notes: [...a.notes, ...b.notes], problems: [...a.problems, ...b.problems], evidence: [...(a.evidence ?? []), ...(b.evidence ?? [])] };
}

function extractPython({ file, abs, rel, service, ctx }: LanguageExtractInput): LangFileFacts {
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
  const scopeNode = (n: SyntaxNode, forSelf = false): SyntaxNode => {
    for (let p = n.parent; p; p = p.parent) {
      if (forSelf ? p.type === "class_definition" : SCOPE_TYPES.has(p.type)) return p;
    }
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
  const ctorFromCall = (c: CallInfo): Ctor => ({ args: c.args, kwargs: new Map(c.kwargs.filter(([k], i, a) => a.findIndex(([x]) => x === k) === i)) });

  const creationNodes = new Set<number>();
  const pushCreation = (b: Binding, call: CallInfo) => {
    creationNodes.add(call.node.id);
    facts.creations.push({
      module: b.module,
      importedName: b.importedName,
      ...(b.ctorName !== undefined ? { ctorName: b.ctorName } : {}),
      args: b.ctorArgs,
      ...(b.ctorKwargs ? { kwargs: b.ctorKwargs } : {}),
      isNew: false,
      loc: file.loc(call.node),
      binding: b,
    });
  };

  /** Binding produced by an initializer expression (TS analyzeInit equivalent). */
  const analyzeInit = (name: string, init: SyntaxNode): { b: Binding; call?: CallInfo } | undefined => {
    const e = file.unwrap(init);
    if (e.type === "call") {
      const c = file.call(e);
      const fn = e.childForFieldName("function");
      const r = fn ? resolveChain(fn) : undefined;
      if (!c || !r) return undefined;
      const src = r.binding;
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
      if (!name.includes(".")) setScoped(scope, name, null);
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
    const b: Binding = m ? modelBinding(name, m) : { name, module, importedName, ctorArgs: [], origin: "import" };
    setScoped(scopeNode(n), name, b);
    facts.bindings.push(b);
  };

  // pass 1: imports, bindings, ORM tables (document order)
  file.walk((n) => {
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
        return false;
      }
      case "import_from_statement": {
        const module = n.childForFieldName("module_name")?.text ?? "";
        if (!module) return false;
        if (named(n).some((c) => c.type === "wildcard_import")) {
          facts.imports.push({ module, kind: "namespace", importedName: "*", loc: file.loc(n) });
          return false;
        }
        for (const d of n.childrenForFieldName("name")) {
          if (!d) continue;
          const imported = (d.type === "aliased_import" ? d.childForFieldName("name") : d)?.text ?? "";
          const local = d.type === "aliased_import" ? (d.childForFieldName("alias")?.text ?? imported) : imported;
          if (!imported) continue;
          facts.imports.push({ module, kind: "named", local, importedName: imported, loc: file.loc(n) });
          importBinding(n, local, module, imported);
        }
        return false;
      }
      case "assignment": {
        const left = n.childForFieldName("left");
        const right = n.childForFieldName("right");
        if (!left || !right) return;
        if (left.type === "identifier" && left.text === "__tablename__" && scopeNode(n).type === "class_definition") {
          facts.creations.push({ module: "sqlalchemy", importedName: "__tablename__", ctorName: "__tablename__", args: [file.view(right)], isNew: false, loc: file.loc(n) });
        }
        if (right.type === "assignment") return; // chained a = b = x: handled via inner node
        bindTarget(left, right);
        return;
      }
      case "class_definition": {
        // a Django model declared in this file: bind its name (module scope) + one synthetic creation
        const name = n.childForFieldName("name")?.text;
        const m = name && scopeNode(n).id === file.root.id ? djModels.get(name)?.find((x) => x.file === abs) : undefined;
        if (m && name) {
          const b = modelBinding(name, m);
          setScoped(file.root, name, b);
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
  });

  // unassigned calls rooted at an import binding are creations too (`Table("t", md)`, `text("SELECT ...")`)
  const callNodes = file.nodesOfType("call");
  const resolved = new Map<number, { info: CallInfo; binding: Binding; path: string[]; root: string }>();
  for (const n of callNodes) {
    const info = file.call(n);
    const fn = n.childForFieldName("function");
    if (!info || !fn) continue;
    const r = resolveChain(fn);
    if (!r) continue;
    resolved.set(n.id, { info, ...r });
    facts.calls.push({
      root: r.root,
      binding: r.binding,
      calleePath: r.path,
      args: info.args.map((a) => file.view(a)),
      ...(info.kwargs.length ? { kwargs: kwargsRecord(file, info) } : {}),
      isNew: false,
      loc: file.loc(n),
    });
    if (r.binding.origin === "import" && !creationNodes.has(n.id)) {
      const b = r.binding;
      const ctorName = r.path.length ? r.path[r.path.length - 1] : b.importedName === "*" ? r.root.split(".").pop()! : b.importedName;
      facts.creations.push({
        module: b.module,
        importedName: b.importedName,
        ctorName,
        args: info.args.map((a) => file.view(a)),
        ...(info.kwargs.length ? { kwargs: kwargsRecord(file, info) } : {}),
        isNew: false,
        loc: file.loc(n),
      });
    }
  }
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
    if (dbTable && typeof dbTable !== "string") view = dbTable;
    else if (modelName) {
      const app = djangoApp(abs);
      view = new LiteralView(`${app}_${modelName.toLowerCase()}`, [`Django table name convention (${app}.${modelName} -> ${app}_${modelName.toLowerCase()})`]);
    }
    if (view) facts.creations.push({ module: "django.db.migrations", importedName: "CreateModel", ctorName: "__django_create_model__", args: [view], isNew: false, loc: file.loc(n) });
  }
  facts.creations.sort((a, b) => a.loc.line - b.loc.line || a.loc.column - b.loc.column);

  // ------------------------------------------------------------ helpers for semantics
  const kw = (c: CallInfo, name: string) => c.kwargs.find(([k]) => k === name)?.[1];
  const strings = (node: SyntaxNode | undefined): string[] => {
    if (!node) return [];
    let u = file.unwrap(node);
    if (u.type === "identifier") u = file.constNode(u.text) ? file.unwrap(file.constNode(u.text)!) : u;
    if (u.type === "list" || u.type === "tuple" || u.type === "set") return named(u).map((e) => file.stringLiteral(e)).filter((s): s is string => !!s);
    const s = file.stringLiteral(u);
    return s ? [s] : [];
  };
  /** Topic-ish value: exact literal, inferred via const/env/config, null when dynamic. */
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
  /** Topic list argument: list/tuple literal (or same-file const) of topics, else a single value. */
  const topicNodes = (node: SyntaxNode | undefined): SyntaxNode[] => {
    if (!node) return [];
    let u = file.unwrap(node);
    if (u.type === "identifier") {
      const c = file.constNode(u.text);
      if (c && /^(?:list|tuple|set)$/.test(file.unwrap(c).type)) u = file.unwrap(c);
    }
    if (u.type === "list" || u.type === "tuple" || u.type === "set") return named(u).filter((x) => x.type !== "comment");
    return [node];
  };
  const message = (kind: "producers" | "consumers", system: string, node: SyntaxNode | undefined, at: SyntaxNode, framework: string) => {
    if (!node) {
      facts[kind].push({ system, topic: null, confidence: "dynamic", reason: `${system} topic argument missing`, loc: file.loc(at), framework });
      return;
    }
    const v = valueOf(node);
    facts[kind].push({ system, topic: v.topic, confidence: v.confidence, reason: v.reason, evidence: v.evidence, loc: file.loc(at), framework });
  };

  // ------------------------------------------------------------ app objects, prefixes
  const ctorIs = (b: Binding | undefined, re: RegExp, names: string[]) => mod(b, re) && !!b!.ctorName && names.includes(b!.ctorName);
  const isFastApi = (b?: Binding) => ctorIs(b, RE.fastapi, ["FastAPI", "APIRouter"]);
  const isFlask = (b?: Binding) => ctorIs(b, RE.flask, ["Flask", "Blueprint"]);
  const isCelery = (b?: Binding) => ctorIs(b, RE.celery, ["Celery"]);

  // include_router / register_blueprint (same file): child binding -> { parent, prefix }
  const includes = new Map<Binding, { parent: Binding; prefix?: SyntaxNode }>();
  for (const n of callNodes) {
    const r = resolved.get(n.id);
    if (!r || r.path.length !== 1) continue;
    const m = r.path[0];
    const isInc = (m === "include_router" && isFastApi(r.binding)) || (m === "register_blueprint" && isFlask(r.binding));
    if (!isInc || !r.info.args[0]) continue;
    const child = resolveChain(r.info.args[0]);
    if (!child || child.path.length || child.binding === r.binding) continue;
    includes.set(child.binding, { parent: r.binding, prefix: kw(r.info, m === "include_router" ? "prefix" : "url_prefix") });
  }
  const prefixNodes = (b: Binding, depth = 0): SyntaxNode[] => {
    if (depth > 8) return [];
    const inc = includes.get(b);
    const out: SyntaxNode[] = inc ? prefixNodes(inc.parent, depth + 1) : [];
    if (inc?.prefix) out.push(inc.prefix);
    const ct = ctorOf.get(b);
    const flask = isFlask(b);
    const own = ct ? ct.kwargs.get(flask ? "url_prefix" : "prefix") : undefined;
    if (own && !(flask && inc?.prefix)) out.push(own);
    return out;
  };
  const route = (method: string, prefixes: SyntaxNode[], pathNode: SyntaxNode | undefined, at: SyntaxNode, framework: string) => {
    if (!pathNode) {
      facts.routes.push({ method, path: null, confidence: "dynamic", reason: `${framework} route without a path`, loc: file.loc(at), framework });
      return;
    }
    let r: Resolved = { text: "", notes: [], problems: [], evidence: [] };
    for (const p of [...prefixes, pathNode]) r = concat(r, file.resolve(p));
    if (r.text === "") r.text = "/";
    const t = toHttpTarget(r, pathNode.text, true);
    facts.routes.push({ method, path: t.path, confidence: t.confidence, reason: t.reasons.join("; ") || undefined, evidence: r.evidence?.length ? r.evidence : undefined, loc: file.loc(at), framework });
  };
  const methodsOf = (node: SyntaxNode | undefined, dflt: string[]) => {
    const ms = strings(node).map((m) => m.toUpperCase());
    return ms.length ? ms : dflt;
  };

  // ------------------------------------------------------------ decorators: routes, celery tasks
  const taskNames = new Map<string, ReturnType<typeof valueOf>>();
  for (const dd of file.nodesOfType("decorated_definition")) {
    const def = dd.childForFieldName("definition");
    const fnName = def?.type === "function_definition" ? def.childForFieldName("name")?.text : undefined;
    for (const dec of named(dd)) {
      if (dec.type !== "decorator") continue;
      const expr = dec.namedChild(0);
      if (!expr) continue;
      const callNode = expr.type === "call" ? expr : undefined;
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
      if (!c || r.path.length !== 1) continue;
      if (isFastApi(b)) {
        if (HTTP_VERBS.has(last)) route(last.toUpperCase(), prefixNodes(b), c.args[0] ?? kw(c, "path"), dec, "fastapi");
        else if (last === "api_route") for (const m of methodsOf(kw(c, "methods"), ["GET"])) route(m, prefixNodes(b), c.args[0] ?? kw(c, "path"), dec, "fastapi");
      } else if (isFlask(b)) {
        if (HTTP_VERBS.has(last)) route(last.toUpperCase(), prefixNodes(b), c.args[0] ?? kw(c, "rule"), dec, "flask");
        else if (last === "route") for (const m of methodsOf(kw(c, "methods"), ["GET"])) route(m, prefixNodes(b), c.args[0] ?? kw(c, "rule"), dec, "flask");
      }
    }
  }

  // ------------------------------------------------------------ calls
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
    const r = resolved.get(n.id);
    if (!r) continue;
    const { info: c, binding: b, path } = r;
    const last = path[path.length - 1];

    // --- FastAPI / Flask imperative routes
    if (path.length === 1 && last === "add_api_route" && isFastApi(b)) {
      for (const m of methodsOf(kw(c, "methods"), ["GET"])) route(m, prefixNodes(b), c.args[0] ?? kw(c, "path"), n, "fastapi");
      continue;
    }
    if (path.length === 1 && last === "add_url_rule" && isFlask(b)) {
      for (const m of methodsOf(kw(c, "methods"), ["GET"])) route(m, prefixNodes(b), c.args[0] ?? kw(c, "rule"), n, "flask");
      continue;
    }

    // --- Django urls
    if (mod(b, RE.django) && b.origin === "import") {
      const fname = path.length ? last : b.importedName;
      if ((fname === "path" || fname === "re_path" || fname === "url") && path.length <= 1) {
        const view = c.args[1] ?? kw(c, "view");
        const viewCall = view && file.unwrap(view).type === "call" ? file.call(file.unwrap(view)) : undefined;
        const viewName = viewCall?.chain ? viewCall.chain.path[viewCall.chain.path.length - 1] ?? viewCall.chain.root : undefined;
        if (view && viewName !== "include") route("ANY", [], c.args[0] ?? kw(c, "route"), n, "django");
        continue;
      }
    }

    // --- requests / httpx
    if (mod(b, RE.httpx) || mod(b, RE.requests)) {
      const framework = mod(b, RE.httpx) ? "httpx" : "requests";
      const isClient = b.origin !== "import" && !!b.ctorName && ["Client", "AsyncClient", "Session", "session"].includes(b.ctorName);
      let fname: string | undefined;
      if (b.origin === "import" && path.length === 1) fname = last;
      else if (b.origin === "import" && path.length === 0) fname = b.importedName;
      else if (isClient && path.length === 1) fname = last;
      if (fname && (HTTP_VERBS.has(fname) || fname === "request" || fname === "stream")) {
        let method: string;
        let urlNode: SyntaxNode | undefined;
        if (HTTP_VERBS.has(fname)) {
          method = fname.toUpperCase();
          urlNode = c.args[0] ?? kw(c, "url");
        } else {
          const mNode = c.args[0] ?? kw(c, "method");
          method = (mNode && file.stringLiteral(mNode)) || "ANY";
          urlNode = c.kwargs.length && kw(c, "url") ? kw(c, "url") : c.args[1];
        }
        const baseNode = isClient ? ctorOf.get(b)?.kwargs.get("base_url") : undefined;
        if (!urlNode) {
          facts.httpCalls.push({ method, path: null, confidence: "dynamic", reason: `${framework}: request without URL`, loc: file.loc(n), framework });
          continue;
        }
        const ur = file.resolve(urlNode);
        const full = baseNode && !/^[a-z][a-z0-9+.-]*:\/\//i.test(ur.text) ? concat(file.resolve(baseNode), ur) : ur;
        const t = toHttpTarget(full, urlNode.text);
        facts.httpCalls.push({ method, path: t.path, confidence: t.confidence, reason: t.reasons.join("; ") || undefined, evidence: full.evidence?.length ? full.evidence : undefined, loc: file.loc(n), framework });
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
    if (isCelery(b) && path.length === 1 && last === "send_task") {
      message("producers", "celery", c.args[0] ?? kw(c, "name"), n, "celery");
      continue;
    }
  }

  // celery `task.delay()` / `task.apply_async()` on same-file tasks or imported functions
  for (const n of callNodes) {
    const c = file.call(n);
    const ch = c?.chain;
    if (!c || !ch || ch.path.length !== 1 || (ch.path[0] !== "delay" && ch.path[0] !== "apply_async")) continue;
    const task = taskNames.get(ch.root);
    if (task) {
      facts.producers.push({ system: "celery", topic: task.topic, confidence: task.confidence, reason: task.reason, evidence: task.evidence, loc: file.loc(n), framework: "celery" });
      continue;
    }
    const b = lookup(ch.root, ch.rootNode);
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
  const locustClasses = file.nodesOfType("class_definition").filter((cls) =>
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
      const c = file.call(n);
      const ch = c?.chain;
      // chain() folds `self.x` into the root: `self.client.get` -> root "self.client", path ["get"]
      const segs = ch ? [...ch.root.split("."), ...ch.path] : [];
      if (!c || segs.length !== 3 || segs[1] !== "client" || !userParam(n, segs[0])) continue;
      const verb = segs[2];
      const isVerb = HTTP_VERBS.has(verb);
      if (!isVerb && verb !== "request") continue;
      const method = isVerb ? verb.toUpperCase() : (c.args[0] && file.stringLiteral(c.args[0])) || "ANY";
      const urlNode = isVerb ? c.args[0] ?? kw(c, "url") : c.args[1] ?? kw(c, "url");
      if (!urlNode) continue;
      const r = file.resolve(urlNode);
      const t = toHttpTarget(r, urlNode.text);
      facts.httpCalls.push({ method, path: t.path, confidence: t.confidence, reason: t.reasons.join("; ") || undefined, evidence: r.evidence?.length ? r.evidence : undefined, loc: file.loc(n), framework: "locust" });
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
  for (const cls of file.nodesOfType("class_definition")) {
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

  const byLoc = (a: { loc: { line: number; column: number } }, b: { loc: { line: number; column: number } }) => a.loc.line - b.loc.line || a.loc.column - b.loc.column;
  for (const k of ["routes", "httpCalls", "producers", "consumers", "rpcCalls"] as const) (facts[k] as { loc: { line: number; column: number } }[]).sort(byLoc);
  return facts;
}

registerLanguage({ id: "py", extensions: [".py"], grammar: "python", extractFile: extractPython });
