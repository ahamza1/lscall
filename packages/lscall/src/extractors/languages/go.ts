import { parseProto, type ProtoService } from "../proto.js";
import type { Resolved } from "../ts-shared.js";
import type { ExtractContext } from "../types.js";
import { dirname } from "node:path";
import { registerLanguage } from "./registry.js";
import { toHttpTarget } from "./semantic.js";
import { kwargsRecord, named, type SitterFile, type SyntaxNode } from "./sitter.js";
import type { LangBindingFact, LangCallFact, LangFileFacts, ProducerFact, RouteFact } from "./index.js";
import type { ArgView } from "./types.js";

/**
 * Go language pack (Phase 3, M2). tree-sitter grammar "go".
 *
 * Generic facts (for the YAML rule packs, `languages: [go]`):
 *   - imports: `import alias "path"` -> module = import path, local = alias or the package-name
 *     heuristic of the path (last segment; `/vN` major suffix, `.vN`, `go-` / `-go` stripped:
 *     github.com/go-chi/chi/v5 -> chi, github.com/redis/go-redis/v9 -> redis, kafka-go -> kafka,
 *     anthropic-sdk-go -> anthropic).
 *   - bindings (function-scoped, document order; package-level vars visible everywhere):
 *       `x := pkg.Factory(...)` / `var x = ...` / `x = ...`   origin factory (ctorName = Factory)
 *       `x := &pkg.T{...}` / `pkg.T{...}`                       origin new     (ctorName = T, ctorArgs = [literal])
 *       `y := x.Method(...)`                                     origin derived (inherits x)
 *       `y := x`                                                 origin alias
 *       params / struct fields typed `*pkg.T` / `pkg.T`          origin inject  (ctorName = T)
 *     `a, err := pkg.F()` binds `a`. Struct fields are reached through `recv.field.Call()` (root
 *     `recv.field`) when `recv` itself is not bound.
 *   - calls: every call rooted at a binding or an import (`sql.Open(...)` -> calleePath ["Open"]).
 *   - creations: binding-creating factory calls / composite literals + unassigned `&pkg.T{...}`.
 *
 * Semantic facts:
 *   routes   net/http `http.HandleFunc|Handle(p, h)` and ServeMux (`http.NewServeMux()`), Go 1.22
 *            method patterns ("POST /x", host prefixes stripped, `{x...}` -> `{x}`); gin (`gin.Default()`
 *            / `gin.New()`, `GET|POST|...|Any|Handle`, `r.Group("/p")` prefixes incl. chained
 *            `r.Group("/p").POST(...)`); chi (`chi.NewRouter()`, `Get|Post|...|Handle|HandleFunc|Method`,
 *            `r.Route("/p", func(r chi.Router) {...})`, `r.Group(func(r chi.Router){...})`, `r.With(mw)`);
 *            echo (`echo.New()`, `GET|POST|...|Any|Add`, `e.Group("/p")`); gorilla/mux (`mux.NewRouter()`,
 *            `HandleFunc|Handle(p, h)` + chained `.Methods(...)` (ANY without it),
 *            `r.PathPrefix("/p").Subrouter()` prefixes).
 *   httpCalls net/http `http.Get|Head|Post|PostForm(url)` (also `http.DefaultClient.X` and bound
 *            `*http.Client`), `http.NewRequest(method, url, body)` / `NewRequestWithContext`.
 *   kafka    segmentio/kafka-go: `kafka.NewReader(kafka.ReaderConfig{Topic | GroupTopics})` consumes,
 *            `kafka.NewWriter(kafka.WriterConfig{Topic})`, `kafka.Writer{Topic}`, `kafka.Message{Topic}`
 *            publish; IBM|Shopify/sarama: `sarama.ProducerMessage{Topic}` publishes,
 *            `consumer.ConsumePartition("t", ...)` and `group.Consume(ctx, []string{"t"}, h)` consume;
 *            confluent-kafka-go: `c.Subscribe("t", _)` / `c.SubscribeTopics([]string{...}, _)` consume,
 *            `kafka.Message{TopicPartition: kafka.TopicPartition{Topic: &t}}` publishes.
 *   gRPC     `pb.RegisterXServer(s, impl)` -> one rpcServer per rpc of service X found in the scan's
 *            .proto files (parsed with src/extractors/proto.ts so the `pkg.Service` matches exactly);
 *            without a proto, the exported methods of impl's type in the same file (or a single
 *            `X/*` fact). `c := pb.NewXClient(conn)` (or a field/param typed `pb.XClient`) then
 *            `c.M(ctx, req)` -> rpcCall `grpc:<pkg.X>/M` (exact when M is an rpc of the proto service).
 *
 * Known gaps: router/group prefixes do not flow through function calls (a `*gin.RouterGroup`
 * parameter has an unknown prefix -> routes are `inferred`); chi `Mount` and gorilla/mux
 * `PathPrefix(...).Handler(...)` catch-alls are not modelled; kafka-go writers without `Topic` rely on `kafka.Message{Topic}` literals.
 */

// ------------------------------------------------------------------ module knowledge

const NETHTTP = "net/http";
const GIN = "github.com/gin-gonic/gin";
const KAFKAGO = "github.com/segmentio/kafka-go";
const GRPC = "google.golang.org/grpc";
const isChi = (m: string) => /^github\.com\/go-chi\/chi(?:\/v\d+)?$/.test(m);
const isMux = (m: string) => m === "github.com/gorilla/mux";
const isEcho = (m: string) => /^github\.com\/labstack\/echo(?:\/v\d+)?$/.test(m);
const isSarama = (m: string) => /^github\.com\/(?:IBM|Shopify)\/sarama$/.test(m);
const isConfluent = (m: string) => /^github\.com\/confluentinc\/confluent-kafka-go(?:\/v\d+)?\/kafka$/.test(m);
const isGoRedis = (m: string) => /^github\.com\/(?:redis\/go-redis|go-redis\/redis)(?:\/v\d+)?$/.test(m);
const isOpenAIGo = (m: string) => /^github\.com\/openai\/openai-go(?:\/v\d+)?$/.test(m);
const isOpenAIGoAzure = (m: string) => /^github\.com\/openai\/openai-go(?:\/v\d+)?\/azure$/.test(m);
const SASHA_OPENAI = "github.com/sashabaranov/go-openai";
const isGorm = (m: string) => m === "gorm.io/gorm" || m === "github.com/jinzhu/gorm";
/** GORM finisher methods whose destination / value argument names the model (index of that argument). */
const GORM_OPS: Record<string, number> = {
  First: 0, Find: 0, Take: 0, Last: 0, Scan: 0, FirstOrInit: 0, FirstOrCreate: 0, FindInBatches: 0,
  Create: 0, CreateInBatches: 0, Save: 0, Delete: 0, Updates: 0, Pluck: 1, Count: -1, Update: -1, UpdateColumn: -1, UpdateColumns: 0, Rows: -1, Row: -1,
};
/** Well-known SDK modules whose `NewXClient` / `RegisterXServer` functions are not gRPC stubs. */
const NOT_GRPC_STUB = /^(?:github\.com\/(?:redis|go-redis|aws|segmentio|IBM|Shopify|confluentinc|jackc|stripe|gin-gonic|labstack|go-chi|anthropics|openai|sashabaranov|rabbitmq|streadway|Azure)\/|go\.mongodb\.org\/|cloud\.google\.com\/|google\.golang\.org\/genai|net\/|database\/|google\.golang\.org\/grpc$)/;

/**
 * Resource handles: `h := x.<Method>("name")` on a binding of these modules yields a binding whose
 * ctorName is <Method> and ctorArgs are that call's args (instead of inheriting x's constructor), so
 * rules can read the resource name with `ctorArg0` on later `h.Op(...)` calls. Also applied to an
 * inline chain (`x.Collection("users").Find(...)`) and to struct fields assigned such a handle
 * (`&repo{coll: db.Collection("users")}`, `r.coll = db.Collection("users")`).
 */
const HANDLE_METHODS: [RegExp, Set<string>][] = [
  [/^go\.mongodb\.org\/mongo-driver(?:\/v\d+)?\/mongo$/, new Set(["Collection"])],
  [/^cloud\.google\.com\/go\/pubsub(?:\/v\d+)?$/, new Set(["Topic", "Subscription", "Publisher", "Subscriber"])],
];
const isHandle = (module: string, method: string | undefined) => !!method && HANDLE_METHODS.some(([re, ms]) => re.test(module) && ms.has(method));

/** Package name heuristic for an import path. */
export function goPackageName(path: string): string {
  const segs = path.split("/").filter(Boolean);
  let last = segs[segs.length - 1] ?? path;
  if (/^v\d+$/.test(last) && segs.length > 1) last = segs[segs.length - 2];
  last = last.replace(/\.v\d+$/, "").replace(/^go-/, "").replace(/-go$/, "").replace(/-sdk$/, "");
  last = last.replace(/[^A-Za-z0-9_]/g, "_");
  return last || path;
}

type Framework = "gin" | "chi" | "echo" | "nethttp" | "mux";

interface RouterSem {
  kind: "router";
  fw: Framework;
  /** Prefix accumulated through Group/Route (Phase 2 Resolved). */
  prefix: Resolved;
  /** Extra reason (prefix unknown). */
  unknownPrefix?: string;
}
type Sem =
  | RouterSem
  | { kind: "httpClient" }
  | { kind: "kafkaReader" }
  | { kind: "kafkaWriter" }
  | { kind: "saramaConsumer" }
  | { kind: "saramaGroup" }
  | { kind: "confluentConsumer" }
  | { kind: "grpcClient"; short: string; module: string };

interface Entry {
  fact: LangBindingFact;
  sem?: Sem;
  /** GORM: table target carried by `q := db.Model(&User{})` / `db.Table("x")` derived bindings. */
  gorm?: GormTarget;
}

/** GORM table of a chain: an explicit `Table("x")` argument, or a model struct name. */
type GormTarget = { table: SyntaxNode } | { model: string };

const emptyResolved = (): Resolved => ({ text: "", notes: [], problems: [], evidence: [] });

const ROUTE_VERBS: Record<Framework, Record<string, string>> = {
  gin: { GET: "GET", POST: "POST", PUT: "PUT", PATCH: "PATCH", DELETE: "DELETE", HEAD: "HEAD", OPTIONS: "OPTIONS", Any: "ANY" },
  echo: { GET: "GET", POST: "POST", PUT: "PUT", PATCH: "PATCH", DELETE: "DELETE", HEAD: "HEAD", OPTIONS: "OPTIONS", CONNECT: "CONNECT", TRACE: "TRACE", Any: "ANY" },
  chi: { Get: "GET", Post: "POST", Put: "PUT", Patch: "PATCH", Delete: "DELETE", Head: "HEAD", Options: "OPTIONS", Connect: "CONNECT", Trace: "TRACE", Handle: "ANY", HandleFunc: "ANY" },
  nethttp: { Handle: "*", HandleFunc: "*" },
  mux: {}, // gorilla/mux: methods come from a chained `.Methods(...)`, see onRouterCall
};

const HTTP_METHOD_CONSTS: Record<string, string> = {
  MethodGet: "GET", MethodPost: "POST", MethodPut: "PUT", MethodPatch: "PATCH", MethodDelete: "DELETE",
  MethodHead: "HEAD", MethodOptions: "OPTIONS", MethodConnect: "CONNECT", MethodTrace: "TRACE",
};

// ------------------------------------------------------------------ proto index (per ctx)

interface ProtoInfo {
  svc: ProtoService;
  goPackage?: string;
}
const protoCache = new WeakMap<ExtractContext, Map<string, ProtoInfo[]>>();

function protoIndex(ctx: ExtractContext): Map<string, ProtoInfo[]> {
  let m = protoCache.get(ctx);
  if (m) return m;
  m = new Map();
  for (const abs of [...ctx.files].filter((f) => f.endsWith(".proto")).sort()) {
    let src: string;
    try {
      src = ctx.readText(abs);
    } catch {
      continue;
    }
    const goPackage = /option\s+go_package\s*=\s*"([^";]+)/.exec(src)?.[1];
    for (const svc of parseProto(src).services) {
      const list = m.get(svc.name) ?? [];
      if (!list.some((x) => x.svc.fqn === svc.fqn)) list.push({ svc, goPackage });
      m.set(svc.name, list);
    }
  }
  protoCache.set(ctx, m);
  return m;
}

/** Proto service for a generated stub (short name + Go import path of the stub package). */
function findProto(ctx: ExtractContext, short: string, module: string): ProtoService | undefined {
  const list = protoIndex(ctx).get(short);
  if (!list?.length) return undefined;
  if (list.length === 1) return list[0].svc;
  const byPkg = list.filter((x) => x.goPackage === module);
  if (byPkg.length === 1) return byPkg[0].svc;
  return [...list].sort((a, b) => (a.svc.fqn < b.svc.fqn ? -1 : a.svc.fqn > b.svc.fqn ? 1 : 0))[0].svc;
}

/** `pkg.Service` without a proto: package from the stub import path (`.../billingpb` -> billing). */
function fallbackFqn(short: string, module: string): string {
  let pkg = goPackageName(module);
  if (/^v\d+(?:alpha\d*|beta\d*)?$/.test(pkg)) {
    const segs = module.split("/");
    pkg = segs[segs.length - 2] ?? pkg;
  }
  pkg = pkg.replace(/_?(?:pb|grpc|proto)$/i, "") || pkg;
  return `${pkg}.${short}`;
}

// ------------------------------------------------------------------ helpers

const SCOPE_TYPES = new Set(["function_declaration", "method_declaration", "func_literal", "source_file"]);

function scopeOf(n: SyntaxNode): SyntaxNode {
  let p = n.parent;
  while (p && !SCOPE_TYPES.has(p.type)) p = p.parent;
  return p ?? n.tree.rootNode;
}

function joinPrefix(a: Resolved, b: Resolved): Resolved {
  const at = a.text.replace(/\/+$/, "");
  const bt = b.text;
  const text = !at ? bt : !bt || bt === "/" ? at || "/" : at + (bt.startsWith("/") ? "" : "/") + bt;
  return { text, notes: [...a.notes, ...b.notes], problems: [...a.problems, ...b.problems], evidence: [...(a.evidence ?? []), ...(b.evidence ?? [])] };
}

// ------------------------------------------------------------------ GORM naming

/** Struct name of a Go type node: `T`, `*T`, `[]T`, `[]*T`, `[N]T`, `pkg.T`. */
function goTypeName(t: SyntaxNode | null | undefined): string | undefined {
  let cur = t ?? undefined;
  for (let guard = 0; cur && guard < 10; guard++) {
    if (cur.type === "type_identifier") return cur.text;
    if (cur.type === "qualified_type") return cur.childForFieldName("name")?.text;
    if (cur.type === "pointer_type" || cur.type === "parenthesized_type") cur = named(cur)[0];
    else if (cur.type === "slice_type" || cur.type === "array_type") cur = cur.childForFieldName("element") ?? undefined;
    else return undefined;
  }
  return undefined;
}

/** GORM NamingStrategy column/table base name: `OrderItem` -> order_item, `UserID` -> user_id, `HTTPLog` -> http_log. */
export function gormSnake(name: string): string {
  return name
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .replace(/([a-z\d])([A-Z])/g, "$1_$2")
    .toLowerCase();
}

const PLURAL_IRREGULAR: Record<string, string> = { person: "people", man: "men", woman: "women", child: "children", mouse: "mice", ox: "oxen", goose: "geese", tooth: "teeth", foot: "feet" };
const PLURAL_UNCOUNTABLE = new Set(["equipment", "information", "rice", "money", "species", "series", "fish", "sheep", "jeans", "police", "news", "metadata", "data"]);
const PLURAL_RULES: [RegExp, string][] = [
  [/(quiz)$/, "$1zes"],
  [/^(oxen)$/, "$1"],
  [/^(ox)$/, "$1en"],
  [/(matr|vert|ind)(?:ix|ex)$/, "$1ices"],
  [/(x|ch|ss|sh)$/, "$1es"],
  [/([^aeiouy]|qu)y$/, "$1ies"],
  [/(hive)$/, "$1s"],
  [/(?:([^f])fe|([lr])f)$/, "$1$2ves"],
  [/sis$/, "ses"],
  [/([ti])um$/, "$1a"],
  [/(buffal|tomat)o$/, "$1oes"],
  [/(bu)s$/, "$1ses"],
  [/(alias|status|campus)$/, "$1es"],
  [/(octop|vir)us$/, "$1i"],
  [/(ax|test)is$/, "$1es"],
  [/s$/, "s"],
];

/** jinzhu/inflection-style plural of the last word of a snake_case name. */
export function gormPlural(snake: string): string {
  const i = snake.lastIndexOf("_");
  const head = snake.slice(0, i + 1);
  const word = snake.slice(i + 1);
  if (PLURAL_UNCOUNTABLE.has(word)) return snake;
  if (PLURAL_IRREGULAR[word]) return head + PLURAL_IRREGULAR[word];
  for (const [re, rep] of PLURAL_RULES) if (re.test(word)) return head + word.replace(re, rep);
  return snake + "s";
}

/** GORM default table name of a model struct: User -> users, OrderItem -> order_items, Category -> categories. */
export function gormDefaultTable(model: string): string {
  return gormPlural(gormSnake(model));
}

/** A literal string ArgView (for computed table names); a `note` makes captures from it `inferred`. */
function syntheticString(text: string, note?: string): ArgView {
  const view: ArgView = {
    text: JSON.stringify(text),
    bareText: JSON.stringify(text),
    isStringLike: () => true,
    resolveString: () => ({ text, notes: note ? [note] : [], problems: [], evidence: [] }),
    envName: () => undefined,
    prop: () => "opaque",
    asNew: () => undefined,
    keyword: () => undefined,
  };
  return view;
}

const TABLE_NAME_RE = /func\s*\(\s*(?:\w+\s+)?\*?\s*(\w+)\s*\)\s*TableName\s*\(\s*\)\s*string\s*\{\s*return\s+"([^"\\]*)"/g;
const tableNameCache = new WeakMap<ExtractContext, Map<string, Map<string, string>>>();

/** `TableName()` methods returning a string literal, declared in the .go files of a package directory. */
function packageTableNames(ctx: ExtractContext, abs: string): Map<string, string> {
  let byDir = tableNameCache.get(ctx);
  if (!byDir) tableNameCache.set(ctx, (byDir = new Map()));
  const dir = dirname(abs);
  let m = byDir.get(dir);
  if (m) return m;
  m = new Map();
  for (const file of ctx.files) {
    if (!file.endsWith(".go") || dirname(file) !== dir) continue;
    let text: string;
    try {
      text = ctx.readText(file);
    } catch {
      continue;
    }
    if (!text.includes("TableName")) continue;
    for (const x of text.matchAll(TABLE_NAME_RE)) if (!m.has(x[1])) m.set(x[1], x[2]);
  }
  byDir.set(dir, m);
  return m;
}

// ------------------------------------------------------------------ extractor

registerLanguage({
  id: "go",
  extensions: [".go"],
  grammar: "go",
  extractFile({ file, abs, rel, service, ctx }): LangFileFacts {
    return new GoFile(file, ctx, abs).run({
      file: abs, rel, service, language: "go",
      imports: [], bindings: [], creations: [], calls: [],
      routes: [], httpCalls: [], producers: [], consumers: [], rpcServers: [], rpcCalls: [],
    });
  },
});

class GoFile {
  /** import local name -> module */
  private imports = new Map<string, string>();
  /** scope node id -> name -> entries (by position) */
  private scopes = new Map<number, Map<string, { at: number; entry: Entry | null }[]>>();
  /** struct field name -> typed entry (file-level) */
  private fields = new Map<string, Entry | null>();
  /** struct field name -> resource handle assigned to it (`&repo{coll: db.Collection("x")}`); null = conflicting */
  private fieldHandles = new Map<string, Entry | null>();
  private facts!: LangFileFacts;
  private hasGrpc = false;
  private creationNodes = new Set<number>();

  constructor(
    private readonly f: SitterFile,
    private readonly ctx: ExtractContext,
    private readonly abs: string,
  ) {}

  run(facts: LangFileFacts): LangFileFacts {
    this.facts = facts;
    const f = this.f;
    // pass 0: imports
    for (const spec of f.nodesOfType("import_spec")) {
      const pathNode = spec.childForFieldName("path");
      const module = pathNode ? f.stringLiteral(pathNode) : undefined;
      if (!module) continue;
      const nameNode = spec.childForFieldName("name");
      const alias = nameNode?.text;
      const local = alias && alias !== "_" && alias !== "." ? alias : alias ? undefined : goPackageName(module);
      facts.imports.push({ module, kind: alias === "_" ? "side-effect" : "namespace", ...(local ? { local } : {}), importedName: "*", loc: f.loc(spec) });
      if (local) this.imports.set(local, module);
      if (module === GRPC) this.hasGrpc = true;
    }
    // pass 1: declarations, params, struct fields (document order)
    f.walk((n) => {
      switch (n.type) {
        case "short_var_declaration":
        case "assignment_statement": {
          const l = named(n.childForFieldName("left"));
          const r = named(n.childForFieldName("right"));
          if (r.length === l.length) l.forEach((nm, i) => this.declare(nm, r[i], n));
          else if (r.length === 1 && l.length > 1) this.declare(l[0], r[0], n);
          // `r.coll = db.Collection("users")`
          if (n.type === "assignment_statement" && r.length === l.length) {
            l.forEach((nm, i) => {
              if (nm.type === "selector_expression") this.fieldHandle(nm.childForFieldName("field")?.text, r[i], n);
            });
          }
          break;
        }
        case "composite_literal": {
          // `&repo{coll: db.Collection("users")}` (local struct types only)
          if (n.childForFieldName("type")?.type === "qualified_type") break;
          const obj = f.objectEntries(n);
          if (obj) for (const [k, v] of obj.entries) this.fieldHandle(k, v, n);
          break;
        }
        case "var_spec": {
          const names = n.childrenForFieldName("name").filter((x): x is SyntaxNode => !!x);
          const vals = named(n.childForFieldName("value"));
          const type = n.childForFieldName("type");
          if (vals.length === names.length) names.forEach((nm, i) => this.declare(nm, vals[i], n));
          else if (vals.length === 1 && names.length > 1) this.declare(names[0], vals[0], n);
          else if (!vals.length && type) for (const nm of names) this.declareTyped(nm.text, type, scopeOf(n), n.endIndex);
          break;
        }
        case "parameter_declaration": {
          const type = n.childForFieldName("type");
          const fn = n.parent?.parent;
          if (!type || !fn || !SCOPE_TYPES.has(fn.type)) break;
          for (const nm of n.childrenForFieldName("name")) if (nm) this.declareTyped(nm.text, type, fn, fn.startIndex);
          break;
        }
        case "field_declaration": {
          const type = n.childForFieldName("type");
          if (!type) break;
          for (const nm of n.childrenForFieldName("name")) {
            if (!nm) continue;
            const e = this.typedEntry(nm.text, type);
            const prev = this.fields.get(nm.text);
            if (prev === undefined) this.fields.set(nm.text, e ?? null);
            else if (prev && (!e || e.fact.module !== prev.fact.module || e.fact.ctorName !== prev.fact.ctorName)) this.fields.set(nm.text, null);
          }
          break;
        }
      }
    });
    for (const [name, h] of this.fieldHandles) {
      const prev = this.fields.get(name);
      if (h && (prev === undefined || (prev && prev.fact.module === h.fact.module))) this.fields.set(name, h);
    }
    // pass 2: calls, composite literals
    f.walk((n) => {
      if (n.type === "call_expression") this.onCall(n);
      else if (n.type === "composite_literal") this.onComposite(n);
    });
    return facts;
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

  /** Binding visible at `node` for `name` (innermost scope, latest declaration before node). */
  lookup(name: string, node: SyntaxNode): Entry | undefined {
    for (let s: SyntaxNode | null = node; s; s = s.parent) {
      if (!SCOPE_TYPES.has(s.type)) continue;
      const list = this.scopes.get(s.id)?.get(name);
      if (!list) continue;
      const pkgLevel = s.type === "source_file";
      let best: { at: number; entry: Entry | null } | undefined;
      for (const x of list) if ((pkgLevel || x.at <= node.startIndex) && (!best || x.at >= best.at)) best = x;
      if (best) return best.entry ?? undefined;
    }
    const module = this.imports.get(name);
    if (module) return { fact: { name, module, importedName: "*", ctorArgs: [], origin: "import" } };
    return undefined;
  }

  private declare(nameNode: SyntaxNode, value: SyntaxNode, stmt: SyntaxNode) {
    if (nameNode.type !== "identifier" || nameNode.text === "_") return;
    const name = nameNode.text;
    const scope = scopeOf(stmt);
    const entry = this.entryFor(name, value, stmt);
    // `x = ...` re-assignment to a non-binding value keeps outer bindings only for `:=` / var
    if (!entry && stmt.type === "assignment_statement") return;
    this.setScoped(scope, name, stmt.endIndex, entry ?? null);
  }

  private declareTyped(name: string, type: SyntaxNode, scope: SyntaxNode, at: number) {
    if (name === "_") return;
    const e = this.typedEntry(name, type);
    this.setScoped(scope, name, at, e ?? null);
  }

  /** Entry for a declared type `*pkg.T` / `pkg.T`. */
  private typedEntry(name: string, type: SyntaxNode): Entry | undefined {
    let t = type;
    while (t.type === "pointer_type" || t.type === "parenthesized_type") t = named(t)[0] ?? t;
    if (t.type !== "qualified_type") return undefined;
    const pkg = t.childForFieldName("package")?.text;
    const tn = t.childForFieldName("name")?.text;
    const module = pkg ? this.imports.get(pkg) : undefined;
    if (!module || !tn) return undefined;
    const fact: LangBindingFact = { name, module, importedName: tn, ctorName: tn, ctorArgs: [], origin: "inject" };
    return { fact, sem: this.typeSem(module, tn) };
  }

  private typeSem(module: string, tn: string): Sem | undefined {
    const unknown = (fw: Framework): RouterSem => ({ kind: "router", fw, prefix: emptyResolved(), unknownPrefix: `${tn} parameter: router prefix not tracked across functions` });
    if (module === GIN) {
      if (tn === "Engine") return { kind: "router", fw: "gin", prefix: emptyResolved() };
      if (tn === "RouterGroup" || tn === "IRouter" || tn === "IRoutes") return unknown("gin");
    }
    if (isEcho(module)) {
      if (tn === "Echo") return { kind: "router", fw: "echo", prefix: emptyResolved() };
      if (tn === "Group") return unknown("echo");
    }
    if (isChi(module) && (tn === "Router" || tn === "Mux")) return unknown("chi");
    if (isMux(module) && tn === "Router") return unknown("mux");
    if (module === NETHTTP && tn === "ServeMux") return { kind: "router", fw: "nethttp", prefix: emptyResolved() };
    if (module === NETHTTP && tn === "Client") return { kind: "httpClient" };
    if (module === KAFKAGO && tn === "Reader") return { kind: "kafkaReader" };
    if (module === KAFKAGO && tn === "Writer") return { kind: "kafkaWriter" };
    if (isSarama(module) && tn === "Consumer") return { kind: "saramaConsumer" };
    if (isSarama(module) && tn === "ConsumerGroup") return { kind: "saramaGroup" };
    if (isConfluent(module) && tn === "Consumer") return { kind: "confluentConsumer" };
    const m = /^(\w+)Client$/.exec(tn);
    if (m && this.isStubModule(module, m[1])) return { kind: "grpcClient", short: m[1], module };
    return undefined;
  }

  private isStubModule(module: string, short: string): boolean {
    if (NOT_GRPC_STUB.test(module)) return false;
    if (protoIndex(this.ctx).has(short)) return true;
    return this.hasGrpc;
  }

  /** Binding entry for `name := value` (undefined when the value is not SDK-derived). */
  private entryFor(name: string, value: SyntaxNode, stmt: SyntaxNode): Entry | undefined {
    const f = this.f;
    let v = f.unwrap(value);
    if (v.type === "unary_expression" && v.text.startsWith("&")) v = f.unwrap(v.childForFieldName("operand") ?? v);
    if (v.type === "composite_literal") {
      const ty = v.childForFieldName("type");
      if (ty?.type !== "qualified_type") return undefined;
      const pkg = ty.childForFieldName("package")?.text ?? "";
      const tn = ty.childForFieldName("name")?.text ?? "";
      const module = this.lookupImport(pkg, stmt);
      if (!module) return undefined;
      const fact: LangBindingFact = { name, module, importedName: tn, ctorName: tn, ctorArgs: [f.view(v)], origin: "new" };
      this.creation(fact, v, true);
      return { fact, sem: this.typeSem(module, tn) };
    }
    if (v.type === "identifier") {
      const src = this.lookup(v.text, stmt);
      if (!src || src.fact.origin === "import") return undefined;
      return { fact: { ...src.fact, name, origin: "alias" }, sem: src.sem };
    }
    if (v.type === "selector_expression") {
      // http.DefaultClient
      const ch = f.chain(v);
      if (ch && ch.path.length === 1 && this.lookupImport(ch.root, stmt) === NETHTTP && ch.path[0] === "DefaultClient") {
        return { fact: { name, module: NETHTTP, importedName: "DefaultClient", ctorName: "DefaultClient", ctorArgs: [], origin: "factory" }, sem: { kind: "httpClient" } };
      }
      return undefined;
    }
    if (v.type !== "call_expression") return undefined;
    const handle = this.handleEntry(v, stmt, name);
    if (handle) return handle;
    const c = f.call(v);
    if (!c?.chain) return undefined;
    const root = this.lookup(c.chain.root, stmt);
    if (!root) return undefined;
    const args = c.args.map((a) => f.view(a));
    if (root.fact.origin === "import") {
      if (!c.chain.path.length) return undefined;
      let ctorName = c.chain.path[c.chain.path.length - 1];
      if (this.isAzureOpenAI(root.fact.module, ctorName, c.args, stmt)) ctorName = "AzureOpenAI";
      const fact: LangBindingFact = { name, module: root.fact.module, importedName: c.chain.path[0], ctorName, ctorArgs: args, origin: "factory" };
      this.creation(fact, v, false);
      return { fact, sem: this.factorySem(root.fact.module, c.chain.path, v) };
    }
    // derived from a bound value
    const fact: LangBindingFact = { ...root.fact, name, origin: "derived" };
    const gorm = isGorm(root.fact.module) ? (this.gormChainTarget(v, stmt) ?? root.gorm) : undefined;
    return { fact, sem: this.derivedSem(root, c.chain.path, c.args, v), ...(gorm ? { gorm } : {}) };
  }

  /**
   * Root of a call chain: a binding / import (`x.a.B()`), or a typed struct field reached as
   * `recv.field.B()` when `recv` itself is not bound (root becomes `recv.field`).
   */
  private chainRoot(root: string, path: string[], at: SyntaxNode): { entry: Entry; root: string; path: string[] } | undefined {
    const entry = this.lookup(root, at);
    if (entry) return { entry, root, path };
    if (path.length >= 2) {
      const fe = this.fields.get(path[0]);
      if (fe) return { entry: { fact: { ...fe.fact, name: `${root}.${path[0]}` }, sem: fe.sem }, root: `${root}.${path[0]}`, path: path.slice(1) };
    }
    return undefined;
  }

  private fieldHandle(field: string | undefined, value: SyntaxNode, at: SyntaxNode) {
    if (!field) return;
    const v = this.f.unwrap(value);
    const h = v.type === "call_expression" ? this.handleEntry(v, at, field) : undefined;
    if (!h) return;
    const prev = this.fieldHandles.get(field);
    if (prev === undefined) this.fieldHandles.set(field, h);
    else if (prev && (prev.fact.ctorName !== h.fact.ctorName || prev.fact.ctorArgs[0]?.text !== h.fact.ctorArgs[0]?.text)) this.fieldHandles.set(field, null);
  }

  /** Resource-handle binding for a call `x.<Handle>("name")` (see HANDLE_METHODS), else undefined. */
  private handleEntry(call: SyntaxNode, at: SyntaxNode, name: string): Entry | undefined {
    const c = this.f.call(call);
    if (!c?.chain) return undefined;
    const r = this.chainRoot(c.chain.root, c.chain.path, at);
    if (!r || r.entry.fact.origin === "import" || !isHandle(r.entry.fact.module, r.path[r.path.length - 1])) return undefined;
    const method = r.path[r.path.length - 1];
    return { fact: { ...r.entry.fact, name, ctorName: method, ctorArgs: c.args.map((a) => this.f.view(a)), origin: "derived" } };
  }

  /**
   * Azure OpenAI through the OpenAI SDKs: openai-go `openai.NewClient(azure.WithEndpoint(...), ...)`
   * and go-openai `openai.NewClientWithConfig(openai.DefaultAzureConfig(...))` (inline or via a local).
   * The client binding then gets the synthetic ctorName `AzureOpenAI` (mirrors the TS class name).
   */
  private isAzureOpenAI(module: string, fn: string, args: SyntaxNode[], at: SyntaxNode): boolean {
    if (!(isOpenAIGo(module) && fn === "NewClient") && !(module === SASHA_OPENAI && fn === "NewClientWithConfig")) return false;
    return args.some((a) => {
      const u = this.f.unwrap(a);
      if (u.type === "identifier") {
        const b = this.lookup(u.text, at)?.fact;
        return b?.module === SASHA_OPENAI && b.ctorName === "DefaultAzureConfig";
      }
      if (u.type !== "call_expression") return false;
      const ch = this.f.call(u)?.chain;
      const m = ch ? this.lookupImport(ch.root, at) : undefined;
      if (!m || !ch) return false;
      return isOpenAIGoAzure(m) || (m === SASHA_OPENAI && ch.path.length === 1 && ch.path[0] === "DefaultAzureConfig");
    });
  }

  // ---------------------------------------------------------------- GORM

  /**
   * GORM finisher call (`db.Model(&User{}).Where(..).Count(&n)`, `db.Find(&users)`, `db.Create(&o)`): the
   * call fact's binding gets `className` (model struct, or "table") and `classProps.tableName` (the
   * `Table("x")` argument, the model's `TableName()` return value from the same package, else GORM's
   * default name: snake_case + plural). Chains through `Raw` / `Exec` are SQL (rules/go.yaml gorm-raw-*).
   */
  private gormBinding(entry: Entry, path: string[], n: SyntaxNode): LangBindingFact | undefined {
    const op = path[path.length - 1];
    if (op === undefined || !(op in GORM_OPS)) return undefined;
    const chain = this.gormChain(n);
    if (chain.some(([m]) => m === "Raw" || m === "Exec")) return undefined;
    let target = this.gormTargetOf(chain, n) ?? entry.gorm;
    const destIdx = GORM_OPS[op];
    if (!target && destIdx >= 0) {
      const dest = chain[0]?.[1][destIdx];
      const model = dest ? this.gormModelOf(dest, n) : undefined;
      if (model) target = { model };
    }
    if (!target) return undefined;
    if ("table" in target) return { ...entry.fact, className: "table", classProps: { tableName: this.f.view(target.table) } };
    const tn = this.gormTableName(target.model);
    return { ...entry.fact, className: target.model, classProps: { tableName: tn ?? syntheticString(gormDefaultTable(target.model), `GORM default table name of ${target.model}`) } };
  }

  /** Calls of a method chain, outermost first: [method, args]. */
  private gormChain(n: SyntaxNode): [string, SyntaxNode[]][] {
    const out: [string, SyntaxNode[]][] = [];
    let cur: SyntaxNode | null = n;
    while (cur && cur.type === "call_expression") {
      const fn = cur.childForFieldName("function");
      if (fn?.type !== "selector_expression") break;
      out.push([fn.childForFieldName("field")?.text ?? "", this.f.call(cur)?.args ?? []]);
      cur = fn.childForFieldName("operand");
      while (cur && cur.type === "parenthesized_expression") cur = named(cur)[0] ?? null;
    }
    return out;
  }

  /** `Table("x")` (outermost wins) or `Model(&T{})` in a chain. */
  private gormTargetOf(chain: [string, SyntaxNode[]][], at: SyntaxNode): GormTarget | undefined {
    for (const [m, args] of chain) {
      if (m === "Table" && args[0]) return { table: args[0] };
      if (m === "Model" && args[0]) {
        const model = this.gormModelOf(args[0], at);
        if (model) return { model };
      }
    }
    return undefined;
  }

  private gormChainTarget(call: SyntaxNode, at: SyntaxNode): GormTarget | undefined {
    const chain = this.gormChain(call);
    if (chain.some(([m]) => m === "Raw" || m === "Exec")) return undefined;
    return this.gormTargetOf(chain, at);
  }

  /** Struct name of a model expression: `&User{}`, `User{}`, `[]User{}`, `new(User)`, `&users` (declared type). */
  private gormModelOf(expr: SyntaxNode, at: SyntaxNode): string | undefined {
    const f = this.f;
    let u = f.unwrap(expr);
    if (u.type === "unary_expression" && u.text.startsWith("&")) u = f.unwrap(u.childForFieldName("operand") ?? u);
    if (u.type === "composite_literal") return goTypeName(u.childForFieldName("type"));
    if (u.type === "call_expression") {
      const fn = u.childForFieldName("function")?.text;
      if (fn === "new" || fn === "make") return goTypeName(named(u.childForFieldName("arguments"))[0]);
      return undefined;
    }
    if (u.type === "identifier") return this.declaredType(u.text, at);
    return undefined;
  }

  /** Struct type of local `name` visible at `at`: `var x []T`, `x := &T{}`, `x := make([]T, 0)`, param `x *T`. */
  private declaredType(name: string, at: SyntaxNode): string | undefined {
    for (let s: SyntaxNode | null = at; s; s = s.parent) {
      if (!SCOPE_TYPES.has(s.type)) continue;
      let best: string | undefined;
      let bestAt = -1;
      for (const d of this.f.nodesOfType(["var_spec", "short_var_declaration", "parameter_declaration"], s)) {
        if (d.startIndex > at.startIndex || d.startIndex < bestAt || scopeOf(d).id !== s.id) continue;
        let t: string | undefined;
        if (d.type === "short_var_declaration") {
          const l = named(d.childForFieldName("left"));
          const r = named(d.childForFieldName("right"));
          const i = l.findIndex((x) => x.text === name);
          if (i >= 0 && r[i]) t = this.gormModelOf(r[i], d) ?? "";
        } else {
          const names = d.childrenForFieldName("name").filter((x): x is SyntaxNode => !!x);
          const i = names.findIndex((x) => x.text === name);
          if (i < 0) continue;
          const ty = d.childForFieldName("type");
          const vals = named(d.childForFieldName("value"));
          t = ty ? goTypeName(ty) : vals[i] ? this.gormModelOf(vals[i], d) : undefined;
          t ??= "";
        }
        if (t === undefined) continue;
        best = t;
        bestAt = d.startIndex;
      }
      if (best !== undefined) return best || undefined;
    }
    return undefined;
  }

  /** `func (T) TableName() string { return "x" }` in this file (AST) or a sibling file of the package (literal). */
  private gormTableName(model: string): ArgView | undefined {
    const f = this.f;
    for (const md of f.nodesOfType("method_declaration")) {
      if (md.childForFieldName("name")?.text !== "TableName") continue;
      const recv = goTypeName(named(md.childForFieldName("receiver"))[0]?.childForFieldName("type"));
      if (recv !== model) continue;
      const ret = f.nodesOfType("return_statement", md)[0];
      const val = ret ? named(ret)[0] : undefined;
      const v = val?.type === "expression_list" ? named(val)[0] : val;
      if (v) return f.view(v);
    }
    const lit = packageTableNames(this.ctx, this.abs).get(model);
    return lit === undefined ? undefined : syntheticString(lit);
  }

  private lookupImport(local: string, at: SyntaxNode): string | undefined {
    const e = this.lookup(local, at);
    return e && e.fact.origin === "import" ? e.fact.module : undefined;
  }

  private creation(b: LangBindingFact, node: SyntaxNode, isNew: boolean) {
    this.creationNodes.add(node.id);
    this.facts.creations.push({ module: b.module, importedName: b.importedName, ...(b.ctorName !== undefined ? { ctorName: b.ctorName } : {}), args: b.ctorArgs, isNew, loc: this.f.loc(node), binding: b });
  }

  private factorySem(module: string, path: string[], call: SyntaxNode): Sem | undefined {
    const fn = path[path.length - 1];
    if (path.length !== 1) return undefined;
    if (module === GIN && (fn === "Default" || fn === "New")) return { kind: "router", fw: "gin", prefix: emptyResolved() };
    if (isEcho(module) && fn === "New") return { kind: "router", fw: "echo", prefix: emptyResolved() };
    if (isChi(module) && (fn === "NewRouter" || fn === "NewMux")) return { kind: "router", fw: "chi", prefix: emptyResolved() };
    if (isMux(module) && fn === "NewRouter") return { kind: "router", fw: "mux", prefix: emptyResolved() };
    if (module === NETHTTP && fn === "NewServeMux") return { kind: "router", fw: "nethttp", prefix: emptyResolved() };
    if (module === KAFKAGO && fn === "NewReader") return { kind: "kafkaReader" };
    if (module === KAFKAGO && fn === "NewWriter") return { kind: "kafkaWriter" };
    if (isSarama(module) && (fn === "NewConsumer" || fn === "NewConsumerFromClient")) return { kind: "saramaConsumer" };
    if (isSarama(module) && (fn === "NewConsumerGroup" || fn === "NewConsumerGroupFromClient")) return { kind: "saramaGroup" };
    if (isConfluent(module) && fn === "NewConsumer") return { kind: "confluentConsumer" };
    const m = /^New(\w+)Client$/.exec(fn);
    if (m && this.isStubModule(module, m[1])) return { kind: "grpcClient", short: m[1], module };
    void call;
    return undefined;
  }

  private derivedSem(root: Entry, path: string[], args: SyntaxNode[], call: SyntaxNode): Sem | undefined {
    const sem = root.sem;
    if (!sem || sem.kind !== "router") return undefined;
    if (path.length === 1) return this.groupOf(sem, path[0], args, call);
    // chains such as `r.PathPrefix("/api").Subrouter()`: fold each call of the chain
    return call.type === "call_expression" ? this.routerOf(call) : undefined;
  }

  /** Router produced by `<router>.<method>(args)` (Group / Route / With), or undefined. */
  private groupOf(sem: RouterSem, method: string, args: SyntaxNode[], call: SyntaxNode): RouterSem | undefined {
    void call;
    if ((sem.fw === "gin" || sem.fw === "echo") && method === "Group" && args[0]) {
      return { ...sem, prefix: joinPrefix(sem.prefix, this.f.resolve(args[0])) };
    }
    if (sem.fw === "chi" && (method === "With" || method === "Group")) return sem;
    if (sem.fw === "mux" && method === "PathPrefix" && args[0]) return { ...sem, prefix: joinPrefix(sem.prefix, this.f.resolve(args[0])) };
    if (sem.fw === "mux" && method === "Subrouter") return sem;
    if (sem.fw === "chi" && method === "Route" && args[0]) return { ...sem, prefix: joinPrefix(sem.prefix, this.f.resolve(args[0])) };
    return undefined;
  }

  /** Router denoted by an expression: bound identifier, or `x.Group("/p")` chains. */
  private routerOf(expr: SyntaxNode): RouterSem | undefined {
    const e = this.f.unwrap(expr);
    if (e.type === "identifier") {
      const s = this.lookup(e.text, e)?.sem;
      return s?.kind === "router" ? s : undefined;
    }
    if (e.type === "selector_expression") {
      const fe = this.fieldEntry(e);
      return fe?.sem?.kind === "router" ? fe.sem : undefined;
    }
    if (e.type === "call_expression") {
      const fn = e.childForFieldName("function");
      if (fn?.type !== "selector_expression") return undefined;
      const operand = fn.childForFieldName("operand");
      const method = fn.childForFieldName("field")?.text ?? "";
      const inner = operand ? this.routerOf(operand) : undefined;
      if (!inner) return undefined;
      return this.groupOf(inner, method, this.f.call(e)?.args ?? [], e);
    }
    return undefined;
  }

  /** `recv.field` where `field` is a typed struct field (and `recv` is not itself bound). */
  private fieldEntry(sel: SyntaxNode): Entry | undefined {
    const operand = sel.childForFieldName("operand");
    const field = sel.childForFieldName("field")?.text;
    if (!operand || operand.type !== "identifier" || !field) return undefined;
    if (this.lookup(operand.text, sel)) return undefined;
    return this.fields.get(field) ?? undefined;
  }

  // ---------------------------------------------------------------- calls

  private onCall(n: SyntaxNode) {
    const f = this.f;
    const c = f.call(n);
    if (!c?.chain) return;
    const cr = this.chainRoot(c.chain.root, c.chain.path, n);
    const root = cr?.root ?? c.chain.root;
    let path = cr?.path ?? c.chain.path;
    let entry = cr?.entry;
    const fnNode = n.childForFieldName("function");
    // inline resource handle: `x.Collection("users").Find(...)` -> binding Collection("users"), path ["Find"]
    const inner = fnNode?.type === "selector_expression" ? fnNode.childForFieldName("operand") : null;
    if (entry && inner?.type === "call_expression" && path.length >= 2) {
      const h = this.handleEntry(inner, n, root);
      if (h) {
        entry = h;
        path = path.slice(-1);
      }
    }
    // chi: r.Route("/p", func(r chi.Router) {...}) / r.Group(func(r chi.Router) {...}) — bind the closure param
    if (fnNode?.type === "selector_expression") {
      const method = fnNode.childForFieldName("field")?.text ?? "";
      const operand = fnNode.childForFieldName("operand");
      const router = operand ? this.routerOf(operand) : undefined;
      if (router) this.onRouterCall(router, method, c.args, n);
    }
    if (!entry) return;
    const gormBinding = isGorm(entry.fact.module) && entry.fact.origin !== "import" ? this.gormBinding(entry, path, n) : undefined;
    const call: LangCallFact = {
      root,
      binding: gormBinding ?? entry.fact,
      calleePath: path,
      args: c.args.map((a) => f.view(a)),
      ...(c.kwargs.length ? { kwargs: kwargsRecord(f, c) } : {}),
      isNew: false,
      loc: f.loc(n),
    };
    this.facts.calls.push(call);
    this.semanticCall(entry, path, c.args, n);
  }

  private onRouterCall(router: RouterSem, method: string, args: SyntaxNode[], n: SyntaxNode) {
    const f = this.f;
    if (router.fw === "chi" && (method === "Route" || method === "Group")) {
      const fn = method === "Route" ? args[1] : args[0];
      const sub = this.groupOf(router, method, args, n);
      if (fn && sub && f.unwrap(fn).type === "func_literal") {
        const lit = f.unwrap(fn);
        const p = named(lit.childForFieldName("parameters")).find((x) => x.type === "parameter_declaration");
        const pn = p?.childForFieldName("name");
        if (pn) this.setScoped(lit, pn.text, lit.startIndex, { fact: { name: pn.text, module: this.chiModule() ?? "github.com/go-chi/chi/v5", importedName: "Router", ctorName: "Router", ctorArgs: [], origin: "inject" }, sem: sub });
      }
      return;
    }
    if (router.fw === "mux") {
      // r.HandleFunc|Handle(p, h)[.Methods(m...)] — one route per method, ANY without .Methods
      if ((method !== "HandleFunc" && method !== "Handle") || !args[0]) return;
      const sel = n.parent;
      const outer = sel?.type === "selector_expression" && sel.childForFieldName("field")?.text === "Methods" ? sel.parent : null;
      const margs = outer?.type === "call_expression" ? (f.call(outer)?.args ?? []) : [];
      const verbs = margs.map((a) => this.httpMethod(a)).filter((m): m is string => !!m);
      for (const v of verbs.length ? [...new Set(verbs)] : ["ANY"]) this.route(router, v, args[0], n);
      return;
    }
    let verb = ROUTE_VERBS[router.fw][method];
    let pathArg = args[0];
    if (!verb && (((router.fw === "gin" || router.fw === "chi") && (method === "Handle" || method === "Method" || method === "MethodFunc")) || (router.fw === "echo" && method === "Add"))) {
      const m = args[0] ? this.httpMethod(args[0]) : undefined;
      verb = m ?? "ANY";
      pathArg = args[1];
    }
    if (!verb || !pathArg) return;
    this.route(router, verb, pathArg, n);
  }

  private chiModule(): string | undefined {
    for (const m of this.imports.values()) if (isChi(m)) return m;
    return undefined;
  }

  private route(router: RouterSem, verb: string, pathArg: SyntaxNode, n: SyntaxNode) {
    const f = this.f;
    let r = f.resolve(pathArg);
    let method = verb;
    if (router.fw === "nethttp") {
      // Go 1.22 patterns: "[METHOD ][HOST]/path"
      const m = /^\s*([A-Z]+)\s+(.*)$/.exec(r.text);
      if (m) {
        method = m[1];
        r = { ...r, text: m[2] };
      } else method = "ANY";
      if (!r.text.startsWith("/") && !r.text.startsWith("${") && r.text.includes("/")) r = { ...r, text: r.text.slice(r.text.indexOf("/")) };
    }
    const full = joinPrefix(router.prefix, r);
    const t = toHttpTarget(full, pathArg.text, true);
    const reasons = [...t.reasons];
    let confidence = t.confidence;
    if (router.unknownPrefix && t.path !== null) {
      reasons.push(router.unknownPrefix);
      if (confidence === "exact") confidence = "inferred";
    }
    const fact: RouteFact = {
      method,
      path: t.path,
      confidence,
      loc: f.loc(n),
      framework: router.fw === "nethttp" ? "net/http" : router.fw,
      ...(reasons.length ? { reason: [...new Set(reasons)].join("; ") } : {}),
      ...(full.evidence?.length ? { evidence: [...full.evidence] } : {}),
    };
    if (t.path === null) fact.reason = `server route path not resolvable (${router.fw}): ${pathArg.text.slice(0, 60)}`;
    this.facts.routes.push(fact);
  }

  private httpMethod(node: SyntaxNode): string | undefined {
    const f = this.f;
    const u = f.unwrap(node);
    if (u.type === "selector_expression") {
      const field = u.childForFieldName("field")?.text ?? "";
      if (HTTP_METHOD_CONSTS[field]) return HTTP_METHOD_CONSTS[field];
    }
    const r = f.resolve(u);
    return r.problems.length ? undefined : r.text.toUpperCase();
  }

  private semanticCall(entry: Entry, path: string[], args: SyntaxNode[], n: SyntaxNode) {
    const b = entry.fact;
    const sem = entry.sem;
    const last = path[path.length - 1];

    // net/http: top-level routes and client calls
    if (b.origin === "import" && b.module === NETHTTP) {
      if (path.length === 1 && (last === "HandleFunc" || last === "Handle") && args[0]) {
        this.route({ kind: "router", fw: "nethttp", prefix: emptyResolved() }, "*", args[0], n);
        return;
      }
      if ((path.length === 1 || (path.length === 2 && path[0] === "DefaultClient")) && this.clientCall(last, args, n)) return;
      if (path.length === 1 && (last === "NewRequest" || last === "NewRequestWithContext")) {
        const off = last === "NewRequest" ? 0 : 1;
        const m = args[off] ? this.httpMethod(args[off]) : undefined;
        if (args[off + 1]) this.httpCall(m ?? "ANY", args[off + 1], n, m ? undefined : `HTTP method not statically resolvable (${args[off]?.text.slice(0, 40) ?? ""})`);
        return;
      }
    }
    if (sem?.kind === "httpClient" && path.length === 1) {
      this.clientCall(last, args, n);
      return;
    }

    // kafka-go
    if (b.origin === "import" && b.module === KAFKAGO && path.length === 1 && args[0]) {
      if (last === "NewReader") this.topicsFromConfig(args[0], n, "consumers", ["Topic", "GroupTopics"], true);
      else if (last === "NewWriter") this.topicsFromConfig(args[0], n, "producers", ["Topic"], false);
      return;
    }

    // sarama consumers
    if (isSarama(b.module) && path.length >= 1) {
      if (last === "ConsumePartition" && args[0] && (sem?.kind === "saramaConsumer" || b.origin !== "import")) {
        this.message("consumers", args[0], n, "sarama");
        return;
      }
      if (last === "Consume" && sem?.kind === "saramaGroup" && args[1]) {
        this.topicList(args[1], n, "consumers", "sarama");
        return;
      }
    }

    // confluent-kafka-go consumers
    if (isConfluent(b.module) && sem?.kind === "confluentConsumer" && path.length === 1) {
      if (last === "Subscribe" && args[0]) this.message("consumers", args[0], n, "confluent-kafka-go");
      else if (last === "SubscribeTopics" && args[0]) this.topicList(args[0], n, "consumers", "confluent-kafka-go");
      return;
    }

    // go-redis pub/sub + streams (queue:redis:<channel|stream>)
    if (isGoRedis(b.module) && b.origin !== "import" && path.length === 1 && this.redisMessaging(last, args, n)) return;

    // gRPC server registration / client stubs
    if (b.origin === "import" && path.length === 1) {
      const m = /^Register(\w+)Server$/.exec(last);
      if (m && this.isStubModule(b.module, m[1])) {
        this.grpcServer(m[1], b.module, args[1], n);
        return;
      }
      // pb.NewXClient(conn).M(ctx, req) handled below via chained path
    }
    if (b.origin === "import" && path.length === 2) {
      const m = /^New(\w+)Client$/.exec(path[0]);
      if (m && this.isStubModule(b.module, m[1])) {
        this.grpcCall(m[1], b.module, path[1], n);
        return;
      }
    }
    if (sem?.kind === "grpcClient" && path.length === 1) this.grpcCall(sem.short, sem.module, last, n);
  }

  /**
   * go-redis: `Publish|SPublish(ctx, ch, msg)` and `XAdd(ctx, &redis.XAddArgs{Stream})` publish;
   * `Subscribe|PSubscribe|SSubscribe(ctx, ch...)` and `XRead|XReadGroup(ctx, &redis.XRead(Group)Args{Streams:
   * []string{s1, s2, id1, id2}})` consume (stream names = first half of Streams). Returns true when handled;
   * the generic go-redis-command rule (rules/go.yaml) lists commands explicitly and excludes these.
   */
  private redisMessaging(method: string, args: SyntaxNode[], n: SyntaxNode): boolean {
    const f = this.f;
    const fw = "go-redis";
    switch (method) {
      case "Publish":
      case "SPublish":
        this.message("producers", args[1] ?? null, n, fw, "redis");
        return true;
      case "Subscribe":
      case "PSubscribe":
      case "SSubscribe":
        if (args.length < 2) this.message("consumers", null, n, fw, "redis");
        for (const a of args.slice(1)) this.message("consumers", a, n, fw, "redis");
        return true;
      case "XAdd": {
        const obj = args[1] ? f.objectEntries(args[1]) : undefined;
        this.message("producers", obj?.entries.get("Stream") ?? null, n, fw, "redis");
        return true;
      }
      case "XRead":
      case "XReadGroup": {
        const obj = args[1] ? f.objectEntries(args[1]) : undefined;
        let streams = obj?.entries.get("Streams");
        if (streams && f.unwrap(streams).type === "identifier") streams = f.constNode(f.unwrap(streams).text) ?? streams;
        const u = streams ? f.unwrap(streams) : undefined;
        const els = u?.type === "composite_literal" ? named(u.childForFieldName("body")).filter((x) => x.type === "literal_element") : [];
        if (!els.length || els.length % 2) this.message("consumers", null, n, fw, "redis");
        else for (const el of els.slice(0, els.length / 2)) this.message("consumers", el, n, fw, "redis");
        return true;
      }
    }
    return false;
  }

  private clientCall(method: string, args: SyntaxNode[], n: SyntaxNode): boolean {
    const verbs: Record<string, string> = { Get: "GET", Head: "HEAD", Post: "POST", PostForm: "POST" };
    const v = verbs[method];
    if (!v || !args[0]) return false;
    this.httpCall(v, args[0], n);
    return true;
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
      framework: "net/http",
      ...(reasons.length ? { reason: [...new Set(reasons)].join("; ") } : {}),
      ...(r.evidence?.length ? { evidence: [...r.evidence] } : {}),
    });
  }

  // ---------------------------------------------------------------- messaging

  private message(dir: "producers" | "consumers", topicNode: SyntaxNode | null, n: SyntaxNode, framework: string, system = "kafka") {
    const f = this.f;
    let tn = topicNode ? f.unwrap(topicNode) : null;
    if (tn?.type === "unary_expression" && tn.text.startsWith("&")) tn = f.unwrap(tn.childForFieldName("operand") ?? tn);
    const r = tn ? f.resolve(tn) : undefined;
    const dynamic = !r || r.problems.length > 0 || !r.text;
    const exprText = topicNode?.text ?? "";
    const fact: ProducerFact = {
      system,
      topic: dynamic ? null : r!.text,
      confidence: dynamic ? "dynamic" : r!.notes.length ? "inferred" : "exact",
      loc: f.loc(n),
      framework,
    };
    if (dynamic) fact.reason = `topic not statically resolvable (${exprText.slice(0, 60)})${r?.problems.length ? ": " + [...new Set(r.problems)].join("; ") : ""}`;
    else if (r!.notes.length) fact.reason = `topic resolved via ${[...new Set(r!.notes)].join(", ")}`;
    if (r?.evidence?.length) fact.evidence = [...r.evidence];
    this.facts[dir].push(fact);
  }

  /** `[]string{"a", "b"}` (or a const/var holding one) -> one fact per element; otherwise dynamic. */
  private topicList(node: SyntaxNode, n: SyntaxNode, dir: "producers" | "consumers", framework: string) {
    const f = this.f;
    let u = f.unwrap(node);
    if (u.type === "identifier") {
      const init = f.constNode(u.text);
      if (init) u = f.unwrap(init);
    }
    if (u.type === "composite_literal" && u.childForFieldName("type")?.type === "slice_type") {
      const els = named(u.childForFieldName("body")).filter((x) => x.type === "literal_element");
      if (els.length) {
        for (const el of els) this.message(dir, el, n, framework);
        return;
      }
    }
    this.message(dir, node.type === "composite_literal" ? null : node, n, framework);
  }

  /** kafka-go Reader/WriterConfig literal: `Topic` (string) and, for readers, `GroupTopics` ([]string). */
  private topicsFromConfig(cfg: SyntaxNode, n: SyntaxNode, dir: "producers" | "consumers", keys: string[], reader: boolean) {
    const f = this.f;
    let u = f.unwrap(cfg);
    if (u.type === "identifier") {
      const init = f.constNode(u.text);
      if (init) u = f.unwrap(init);
    }
    const obj = f.objectEntries(u);
    if (!obj) {
      this.message(dir, cfg, n, "kafka-go");
      return;
    }
    let any = false;
    const topic = obj.entries.get(keys[0]);
    if (topic) {
      this.message(dir, topic, n, "kafka-go");
      any = true;
    }
    if (reader && obj.entries.get("GroupTopics")) {
      this.topicList(obj.entries.get("GroupTopics")!, n, dir, "kafka-go");
      any = true;
    }
    if (!any && dir === "consumers") this.message(dir, null, n, "kafka-go");
  }

  private onComposite(n: SyntaxNode) {
    const f = this.f;
    const ty = n.childForFieldName("type");
    if (ty?.type !== "qualified_type") return;
    const pkg = ty.childForFieldName("package")?.text ?? "";
    const tn = ty.childForFieldName("name")?.text ?? "";
    const module = this.lookupImport(pkg, n);
    if (!module) return;
    // unassigned creations of imported types (assigned ones were recorded with their binding)
    if (!this.creationNodes.has(n.id)) {
      const p = n.parent;
      const top = p?.type === "unary_expression" ? p.parent : p;
      if (top?.type === "argument_list" || top?.type === "return_statement" || top?.type === "expression_list") {
        this.creationNodes.add(n.id);
        this.facts.creations.push({ module, importedName: tn, ctorName: tn, args: [f.view(n)], isNew: true, loc: f.loc(n) });
      }
    }
    const obj = f.objectEntries(n);
    if (!obj) return;
    if (module === KAFKAGO && (tn === "Writer" || tn === "Message")) {
      const t = obj.entries.get("Topic");
      if (t) this.message("producers", t, n, "kafka-go");
    } else if (isSarama(module) && tn === "ProducerMessage") {
      this.message("producers", obj.entries.get("Topic") ?? null, n, "sarama");
    } else if (isConfluent(module) && tn === "Message") {
      const tp = obj.entries.get("TopicPartition");
      const inner = tp ? f.objectEntries(tp) : undefined;
      if (tp) this.message("producers", inner?.entries.get("Topic") ?? null, n, "confluent-kafka-go");
    }
  }

  // ---------------------------------------------------------------- gRPC

  private grpcServer(short: string, module: string, impl: SyntaxNode | undefined, n: SyntaxNode) {
    const loc = this.f.loc(n);
    const proto = findProto(this.ctx, short, module);
    if (proto) {
      for (const rpc of proto.rpcs) this.facts.rpcServers.push({ service: proto.fqn, method: rpc.name, loc, framework: "grpc-go" });
      return;
    }
    const fqn = fallbackFqn(short, module);
    const methods = impl ? this.implMethods(impl) : [];
    if (!methods.length) methods.push("*");
    for (const m of methods) this.facts.rpcServers.push({ service: fqn, method: m, loc, framework: "grpc-go" });
  }

  /** Exported methods (same file) of the impl's type: `&server{}`, `server{}`, `new(server)`. */
  private implMethods(impl: SyntaxNode): string[] {
    const f = this.f;
    let u = f.unwrap(impl);
    if (u.type === "unary_expression" && u.text.startsWith("&")) u = f.unwrap(u.childForFieldName("operand") ?? u);
    let typeName: string | undefined;
    if (u.type === "composite_literal") typeName = u.childForFieldName("type")?.text;
    else if (u.type === "call_expression" && u.childForFieldName("function")?.text === "new") typeName = named(u.childForFieldName("arguments"))[0]?.text;
    if (!typeName || !/^\w+$/.test(typeName)) return [];
    const out = new Set<string>();
    for (const md of f.nodesOfType("method_declaration")) {
      const recv = named(md.childForFieldName("receiver"))[0]?.childForFieldName("type")?.text.replace(/^\*/, "");
      const name = md.childForFieldName("name")?.text ?? "";
      if (recv === typeName && /^[A-Z]/.test(name) && !/^mustEmbed/.test(name)) out.add(name);
    }
    return [...out].sort();
  }

  private grpcCall(short: string, module: string, method: string, n: SyntaxNode) {
    const proto = findProto(this.ctx, short, module);
    const loc = this.f.loc(n);
    if (proto) {
      if (!proto.rpcs.some((r) => r.name === method)) return;
      this.facts.rpcCalls.push({ service: proto.fqn, method, confidence: "exact", loc, framework: "grpc-go" });
      return;
    }
    if (!/^[A-Z]/.test(method)) return;
    this.facts.rpcCalls.push({
      service: fallbackFqn(short, module),
      method,
      confidence: "inferred",
      reason: `no .proto for service ${short} in scan; package inferred from Go import path ${module}`,
      loc,
      framework: "grpc-go",
    });
  }
}
