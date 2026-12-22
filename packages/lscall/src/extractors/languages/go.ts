import { parseProto, type ProtoService } from "../proto.js";
import type { Resolved } from "../ts-shared.js";
import type { ExtractContext } from "../types.js";
import { dirname } from "node:path";
import { ABSOLUTE, emptyResolved, GoProject, joinPrefix, type Framework, type GoFunc, type GoType, type RouterElement } from "./go-index.js";
import { reachingWrites, type Write } from "./reaching.js";
import { bind, NO_ENV, paramKey, paramMarker, unknownParam, type Env } from "./route-params.js";
import { registerLanguage } from "./registry.js";
import { toHttpTarget } from "./semantic.js";
import { createParser, kwargsRecord, named, SitterFile, type SitterHooks, type SyntaxNode } from "./sitter.js";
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
 *            `r.Path(p).Methods(m).HandlerFunc(h)`, `r.PathPrefix("/p").Subrouter()` prefixes); fiber v2/v3
 *            (`fiber.New()`, `Get|Post|...|All|Add`, `Group`, `Route(p, fn)`, `:id<int>`, `:id?`, `*`, `+`).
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
 *
 * Router prefixes across functions and packages (go-index.ts, one pass over the scan before extraction):
 *   a router or group keeps its prefix when it is passed to a function, method, closure or returned
 *   registration function, returned from a function, or stored in a struct field or package variable. A
 *   route gets one fact per prefix that reaches it. chi `Mount`, fiber `Mount`/`Use(prefix, app)` and
 *   `http.StripPrefix` add mount prefixes; a pattern whose handler is itself a router is not a route.
 *   Methods called on an interface reach every method of that name in the module (inferred). A
 *   function without a known caller keeps an unknown prefix (inferred).
 *
 * String constants declared in another file or package of the scan resolve like same-file ones (inferred).
 *
 * String parameters in route paths (route-params.ts) take the value of every known call, one route per call and
 * paired with the router of that call. Loops over a literal slice or map (`for _, reg := range registrars`) pass
 * routers and strings element by element.
 *
 * A router variable written in several branches holds each value that can reach the use (reaching.ts), and an
 * element of a map or slice of routers each router stored under its key: one inferred route per value.
 *
 * Known gaps: a reassigned string parameter, registration functions in a collection built with `append` or
 * received as a parameter, and an unresolvable argument leave the route inferred with a reason; gorilla/mux
 * `PathPrefix(...).Handler(...)` catch-alls that serve something other than a router; kafka-go writers without
 * `Topic` rely on `kafka.Message{Topic}` literals.
 */

// ------------------------------------------------------------------ module knowledge

const NETHTTP = "net/http";
const GIN = "github.com/gin-gonic/gin";
const KAFKAGO = "github.com/segmentio/kafka-go";
const GRPC = "google.golang.org/grpc";
const isChi = (m: string) => /^github\.com\/go-chi\/chi(?:\/v\d+)?$/.test(m);
const isFiber = (m: string) => /^github\.com\/gofiber\/fiber(?:\/v\d+)?$/.test(m);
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

/** database/sql driver name -> module, for drivers with their own db system; the others are `db:sql`. */
const SQL_DRIVER_MODULES: Record<string, string> = {};
const isElastic = (m: string) => /^github\.com\/elastic\/go-elasticsearch(?:\/v\d+)?$/.test(m);

/** Package name heuristic for an import path. */
export function goPackageName(path: string): string {
  const segs = path.split("/").filter(Boolean);
  let last = segs[segs.length - 1] ?? path;
  if (/^v\d+$/.test(last) && segs.length > 1) last = segs[segs.length - 2];
  last = last.replace(/\.v\d+$/, "").replace(/^go-/, "").replace(/-go$/, "").replace(/-sdk$/, "");
  last = last.replace(/[^A-Za-z0-9_]/g, "_");
  return last || path;
}

interface RouterSem {
  kind: "router";
  fw: Framework;
  /** Where the router comes from (see go-index.ts); its absolute prefixes are GoProject.solve(origin). */
  origin: string;
  /** Prefix accumulated since the origin through Group/Route (Phase 2 Resolved). */
  prefix: Resolved;
  /** Fiber `app.Route("/x").Get(h)`: verbs take no path. */
  fixed?: boolean;
  /** gorilla/mux route under construction: `r.Path("/x").Methods("GET")`, finished by Handler / HandlerFunc. */
  route?: { path: boolean; verbs: string[] };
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

/** Verb of a route whose method argument is not resolvable: reported as an inferred ANY. */
const UNKNOWN_VERB = "?";

const ROUTE_VERBS: Record<Framework, Record<string, string>> = {
  gin: { GET: "GET", POST: "POST", PUT: "PUT", PATCH: "PATCH", DELETE: "DELETE", HEAD: "HEAD", OPTIONS: "OPTIONS", Any: "ANY" },
  echo: { GET: "GET", POST: "POST", PUT: "PUT", PATCH: "PATCH", DELETE: "DELETE", HEAD: "HEAD", OPTIONS: "OPTIONS", CONNECT: "CONNECT", TRACE: "TRACE", Any: "ANY" },
  chi: { Get: "GET", Post: "POST", Put: "PUT", Patch: "PATCH", Delete: "DELETE", Head: "HEAD", Options: "OPTIONS", Connect: "CONNECT", Trace: "TRACE", Handle: "ANY", HandleFunc: "ANY" },
  nethttp: { Handle: "*", HandleFunc: "*" },
  fiber: { Get: "GET", Post: "POST", Put: "PUT", Patch: "PATCH", Delete: "DELETE", Head: "HEAD", Options: "OPTIONS", Connect: "CONNECT", Trace: "TRACE", All: "ANY" },
  mux: {}, // gorilla/mux: methods come from a chained `.Methods(...)`, see onRouterCall
};

/** gorilla/mux calls that return the router or route with the same path. */
const MUX_PASS_THROUGH = new Set(["StrictSlash", "SkipClean", "UseEncodedPath", "NewRoute", "Host", "Schemes", "Headers", "Queries", "Name"]);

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

/** Smallest construct a declaration is visible in: its block, case, or the `if` / `for` / `switch` it initialises. */
function blockOf(n: SyntaxNode): SyntaxNode {
  let p = n.parent;
  while (p && !SCOPE_TYPES.has(p.type) && !/^(?:block|\w+_case|(?:if|for|expression_switch|type_switch)_statement)$/.test(p.type)) p = p.parent;
  return p ?? n.tree.rootNode;
}

/** In a closure or a loop. */
function runsAgain(n: SyntaxNode): boolean {
  for (let p = n.parent; p && !/^(?:function|method)_declaration$/.test(p.type); p = p.parent) if (p.type === "func_literal" || p.type === "for_statement") return true;
  return false;
}

function scopeOf(n: SyntaxNode): SyntaxNode {
  let p = n.parent;
  while (p && !SCOPE_TYPES.has(p.type)) p = p.parent;
  return p ?? n.tree.rootNode;
}

/** Router types: framework, and whether a value of the type can sit below a prefix its holder does not know. */
function routerType(module: string | undefined, tn: string): { fw: Framework; group: boolean } | undefined {
  if (!module) return undefined;
  if (module === GIN) return tn === "Engine" ? { fw: "gin", group: false } : tn === "RouterGroup" || tn === "IRouter" || tn === "IRoutes" ? { fw: "gin", group: true } : undefined;
  if (isEcho(module)) return tn === "Echo" ? { fw: "echo", group: false } : tn === "Group" ? { fw: "echo", group: true } : undefined;
  if (isChi(module)) return tn === "Router" || tn === "Mux" ? { fw: "chi", group: true } : undefined;
  if (isMux(module)) return tn === "Router" ? { fw: "mux", group: true } : undefined;
  if (isFiber(module)) return tn === "App" ? { fw: "fiber", group: false } : tn === "Router" || tn === "Group" ? { fw: "fiber", group: true } : undefined;
  if (module === NETHTTP) return tn === "ServeMux" ? { fw: "nethttp", group: false } : undefined;
  return undefined;
}

/** Separates the router prefix from the route path while both are expanded together. */
const SPLIT = "\u0004";

const unknownPrefix = (tn: string) => `${tn} parameter: router prefix not tracked across functions`;

/** Framework of a router factory `pkg.Fn(...)`. */
function routerFactory(module: string, fn: string): Framework | undefined {
  if (module === GIN && (fn === "Default" || fn === "New")) return "gin";
  if (isEcho(module) && fn === "New") return "echo";
  if (isChi(module) && (fn === "NewRouter" || fn === "NewMux")) return "chi";
  if (isMux(module) && fn === "NewRouter") return "mux";
  if (isFiber(module) && fn === "New") return "fiber";
  if (module === NETHTTP && fn === "NewServeMux") return "nethttp";
  return undefined;
}

const ROUTER_MODULE: Record<Framework, string> = {
  gin: GIN, echo: "github.com/labstack/echo/v4", chi: "github.com/go-chi/chi/v5", mux: "github.com/gorilla/mux", fiber: "github.com/gofiber/fiber/v2", nethttp: NETHTTP,
};

/** Fiber path syntax: `:id<int>`, `:id?`, `:from-:to`, `+`. */
function fiberPath(p: string): string {
  return p.replace(/:([A-Za-z_]\w*)(?:<[^>]*>)?\??/g, "{$1}").replace(/(^|\/)\+(?=\/|$)/g, "$1*").replace(/(^|\/)\*\d+(?=\/|$)/g, "$1*");
}

/** `string` parameters of a function: position -> name. */
function stringParams(fn: SyntaxNode): Map<number, string> {
  const out = new Map<number, string>();
  let i = 0;
  for (const p of named(fn.childForFieldName("parameters"))) {
    const names = p.childrenForFieldName("name");
    const isString = p.type === "parameter_declaration" && p.childForFieldName("type")?.text === "string";
    for (const nm of names) {
      if (nm && isString) out.set(i, nm.text);
      i++;
    }
    if (!names.length) i++;
  }
  return out;
}

/** Expression inside a literal_element. */
const element = (n: SyntaxNode): SyntaxNode => (n.type === "literal_element" ? (n.namedChild(0) ?? n) : n);

/** Name of the type declaration around a struct field. */
function enclosingType(n: SyntaxNode): string | undefined {
  for (let p = n.parent; p; p = p.parent) if (p.type === "type_spec") return p.childForFieldName("name")?.text;
  return undefined;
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

const PARSER = await createParser("go");

const hookImports = new WeakMap<SitterFile, Map<string, string>>();

/** Local name -> import path of a file. Packages of the scan use the name in their `package` clause. */
function fileImports(f: SitterFile): Map<string, string> {
  let m = hookImports.get(f);
  if (m) return m;
  m = new Map();
  for (const spec of f.nodesOfType("import_spec")) {
    const pathNode = spec.childForFieldName("path");
    const module = pathNode ? f.stringLiteral(pathNode) : undefined;
    const local = module && importLocal(f, spec, module);
    if (module && local) m.set(local, module);
  }
  hookImports.set(f, m);
  return m;
}

function importLocal(f: SitterFile, spec: SyntaxNode, module: string): string | undefined {
  const alias = spec.childForFieldName("name")?.text;
  if (alias) return alias === "_" || alias === "." ? undefined : alias;
  const proj = goProject(f.ctx);
  const dir = proj.dirOf(module, f.abs);
  return (dir && proj.packageName(dir)) ?? goPackageName(module);
}

/** `name` is a parameter or local of a function around `at` (package-level names excluded). */
function isLocalName(f: SitterFile, name: string, at: SyntaxNode): boolean {
  for (let s: SyntaxNode | null = at.parent; s; s = s.parent) {
    if (s.type !== "function_declaration" && s.type !== "method_declaration" && s.type !== "func_literal") continue;
    for (const d of f.nodesOfType(["parameter_declaration", "variadic_parameter_declaration", "short_var_declaration", "var_spec", "const_spec", "range_clause"], s)) {
      const names = d.type === "short_var_declaration" || d.type === "range_clause" ? named(d.childForFieldName("left")) : d.childrenForFieldName("name");
      if (names.some((n) => n?.text === name)) return true;
    }
  }
  return false;
}

/** String constants declared in another file of the package (`Prefix`) or in another package of the scan (`events.Created`). */
const HOOKS: SitterHooks = {
  resolve(file, node) {
    const n = file.unwrap(node);
    if (goProject(file.ctx).marking) {
      const value = goFiles.get(file)?.paramValue(n);
      if (value) return value;
    }
    let dir: string | undefined;
    let name: string;
    if (n.type === "identifier") {
      if (file.constNode(n.text)) return undefined;
      dir = dirname(file.abs);
      name = n.text;
    } else if (n.type === "selector_expression" && n.childForFieldName("operand")?.type === "identifier") {
      const module = fileImports(file).get(n.childForFieldName("operand")!.text);
      if (!module) return undefined;
      dir = goProject(file.ctx).dirOf(module, file.abs);
      name = n.childForFieldName("field")?.text ?? "";
    } else return undefined;
    const value = dir ? goProject(file.ctx).constant(dir, name) : undefined;
    if (value === undefined || isLocalName(file, n.type === "identifier" ? name : n.childForFieldName("operand")!.text, n)) return undefined;
    return { text: value, notes: [`const ${n.text}`], problems: [], evidence: [] };
  },
};

/** Extractor state per file, for string parameters in route paths. */
const goFiles = new WeakMap<SitterFile, GoFile>();
const projects = new WeakMap<ExtractContext, GoProject>();
const routed = new WeakSet<GoProject>();

function goProject(ctx: ExtractContext): GoProject {
  let p = projects.get(ctx);
  if (!p) projects.set(ctx, (p = new GoProject(ctx)));
  return p;
}

const ROUTER_IMPORT = /"(?:github\.com\/(?:gin-gonic\/gin|go-chi\/chi(?:\/v\d+)?|labstack\/echo(?:\/v\d+)?|gorilla\/mux|gofiber\/fiber(?:\/v\d+)?))"|ServeMux\b/;

/**
 * Router flow over the whole scan, computed before the first file is extracted.
 * Files take part in router flow when they import a router framework, share a package with such a file, or
 * import such a package (two levels up).
 */
function trackRouters(ctx: ExtractContext): GoProject {
  const proj = goProject(ctx);
  if (routed.has(proj)) return proj;
  routed.add(proj);
  const texts = new Map<string, string>();
  for (const abs of ctx.files) {
    if (!abs.endsWith(".go") || abs.endsWith("_test.go")) continue;
    try {
      texts.set(abs, ctx.readText(abs));
    } catch {
      // unreadable: reported by the registry
    }
  }
  const dirs = new Set<string>();
  for (const [abs, src] of texts) {
    if (ROUTER_IMPORT.test(src)) dirs.add(dirname(abs));
    for (const m of src.matchAll(/\bsql\.Open\(\s*(?:"(\w+)")?|\bclickhouse\.(OpenDB)\(/g)) proj.sqlDriver(ctx.serviceOf(abs), m[2] ? "clickhouse" : (m[1] ?? "?"));
  }
  if (!dirs.size) return proj;
  const imports = new Map<string, string[]>();
  for (const [abs, src] of texts) {
    const own: string[] = [];
    for (const m of src.matchAll(/^\s*(?:import\s+)?(?:[\w.]+\s+)?"([^"\s]+)"\s*(?:\/\/.*)?$/gm)) {
      const d = proj.dirOf(m[1], abs);
      if (d) own.push(d);
    }
    imports.set(abs, own);
  }
  for (let level = 0; level < 2; level++) {
    const add: string[] = [];
    for (const [abs, own] of imports) if (own.some((d) => dirs.has(d))) add.push(dirname(abs));
    for (const d of add) dirs.add(d);
  }
  // packages that are only imported matter for their declarations (handler structs)
  const declared = new Set(dirs);
  for (const [abs, own] of imports) if (dirs.has(dirname(abs))) for (const d of own) declared.add(d);
  const files: GoFile[] = [];
  try {
    for (const [abs, src] of texts) {
      if (!declared.has(dirname(abs))) continue;
      const tree = PARSER.parse(src);
      if (tree) files.push(new GoFile(new SitterFile(ctx, abs, ctx.relPath(abs), src, "go", tree, HOOKS), ctx, abs, proj));
    }
    const each = (within: Set<string>, cb: (g: GoFile) => void) => {
      for (const g of files) {
        if (!within.has(dirname(g.f.abs))) continue;
        try {
          cb(g);
        } catch {
          // odd input: this file contributes no declarations or router flow
        }
      }
    };
    each(declared, (g) => g.declareTypes());
    each(dirs, (g) => g.recordServers());
    each(dirs, (g) => g.recordFlow());
    each(dirs, (g) => g.recordUses());
    // files outside the router packages: any mention counts as a use
    const makers = new Map<string, string[]>();
    for (const k of proj.makers) if (!proj.usedMakers.has(k)) push(makers, k.replace(/^.*[#.]/, ""), k);
    if (makers.size) {
      const mention = new RegExp(`\\.(${[...makers.keys()].join("|")})\\b`, "g");
      for (const [abs, src] of texts) if (!dirs.has(dirname(abs))) for (const m of src.matchAll(mention)) for (const k of makers.get(m[1]) ?? []) proj.usedMakers.add(k);
    }
    proj.finish();
  } finally {
    for (const g of files) g.f.tree.delete();
  }
  return proj;
}

function push<K, V>(m: Map<K, V[]>, k: K, v: V) {
  const l = m.get(k);
  if (l) l.push(v);
  else m.set(k, [v]);
}

function emptyFacts(abs: string, rel: string, service: string): LangFileFacts {
  return {
    file: abs, rel, service, language: "go",
    imports: [], bindings: [], creations: [], calls: [],
    routes: [], httpCalls: [], producers: [], consumers: [], rpcServers: [], rpcCalls: [],
  };
}

registerLanguage({
  id: "go",
  extensions: [".go"],
  grammar: "go",
  hooks: HOOKS,
  extractFile({ file, abs, rel, service, ctx }): LangFileFacts {
    return new GoFile(file, ctx, abs, trackRouters(ctx)).run(emptyFacts(abs, rel, service));
  },
});

/** Declaration or assignment of a variable, for the values a router variable can hold (reaching.ts). */
interface VarWrite extends Write {
  /** Block the variable is declared in; undefined for a plain assignment. */
  block?: SyntaxNode;
  entry?: Entry;
  /** Expression assigned. */
  value?: SyntaxNode;
  /** `var g *gin.RouterGroup` / `g = nil`: no router yet. */
  empty?: boolean;
  /** Declarations: visible from `from` to the end of the block; and all writes of the variable. */
  span?: { from: number; start: number; end: number };
  own?: VarWrite[];
}

/** Local declaration of a name, for type lookups. */
interface LocalDecl {
  name: string;
  at: number;
  type?: SyntaxNode;
  value?: SyntaxNode;
  /** Declared in the parameter list. */
  param?: boolean;
  /** Variable of `for k, v := range x`. */
  range?: { clause: SyntaxNode; index: number };
}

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

  /** Collecting router flow (trackRouters) instead of extracting facts. */
  private recording = false;
  private readonly dir: string;
  private readonly locals = new Map<number, LocalDecl[]>();
  private readonly writes = new Map<string, VarWrite[]>();

  constructor(
    readonly f: SitterFile,
    private readonly ctx: ExtractContext,
    private readonly abs: string,
    private readonly proj: GoProject,
  ) {
    this.dir = dirname(abs);
    goFiles.set(f, this);
  }

  recordFlow() {
    this.recording = true;
    this.run(emptyFacts(this.abs, this.f.rel, ""));
  }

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
      const local = importLocal(f, spec, module);
      facts.imports.push({ module, kind: alias === "_" ? "side-effect" : "namespace", ...(local ? { local } : {}), importedName: "*", loc: f.loc(spec) });
      if (local) this.imports.set(local, module);
      if (module === GRPC) this.hasGrpc = true;
    }
    // pass 1: declarations, params, struct fields (document order)
    f.walk((n) => {
      switch (n.type) {
        case "return_statement":
          if (this.recording) this.recordReturn(n);
          break;
        case "short_var_declaration":
        case "assignment_statement": {
          const l = named(n.childForFieldName("left"));
          const r = named(n.childForFieldName("right"));
          if (r.length === l.length) l.forEach((nm, i) => this.declare(nm, r[i], n));
          else if (r.length === 1 && l.length > 1) this.declare(l[0], r[0], n);
          // `r.coll = db.Collection("users")`
          if (this.recording && n.type === "short_var_declaration" && r.length === l.length) l.forEach((nm, i) => this.recordElements(nm, r[i]));
          if (n.type === "assignment_statement" && r.length === l.length) {
            l.forEach((nm, i) => {
              if (nm.type === "selector_expression") this.fieldHandle(nm.childForFieldName("field")?.text, r[i], n);
              if (this.recording) this.recordAssign(nm, r[i]);
            });
          }
          break;
        }
        case "composite_literal": {
          // `&repo{coll: db.Collection("users")}` (local struct types only)
          if (this.recording) this.recordFields(n);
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
          else if (!vals.length && type) for (const nm of names) this.declareTyped(nm.text, type, scopeOf(n), n.endIndex, this.varOrigin(nm), n);
          if (this.recording && scopeOf(n).type !== "source_file") names.forEach((nm, i) => vals[i] && this.recordElements(nm, vals[i]));
          if (this.recording && scopeOf(n).type === "source_file") names.forEach((nm, i) => vals[i] && this.recordAssign(nm, vals[i]));
          break;
        }
        case "parameter_declaration": {
          const type = n.childForFieldName("type");
          const fn = n.parent?.parent;
          if (!type || !fn || !SCOPE_TYPES.has(fn.type)) break;
          const isParam = fn.childForFieldName("parameters")?.id === n.parent!.id;
          for (const nm of n.childrenForFieldName("name")) {
            if (nm) this.declareTyped(nm.text, type, fn, fn.startIndex, isParam ? this.paramOrigin(fn, nm) : `L:${this.abs}:${nm.startIndex}`);
          }
          break;
        }
        case "field_declaration": {
          const type = n.childForFieldName("type");
          if (!type) break;
          for (const nm of n.childrenForFieldName("name")) {
            if (!nm) continue;
            const e = this.typedEntry(nm.text, type, `F:${this.dir}#${enclosingType(n) ?? ""}.${nm.text}`);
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
    this.settle();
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
    const held = this.routerValue(name, node);
    if (held) return held.entry;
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

  /** Record a write, in document order. */
  private write(name: string, w: VarWrite) {
    let list = this.writes.get(name);
    if (!list) this.writes.set(name, (list = []));
    if (w.block) w.span = { from: w.node.id === w.block.id ? w.block.startIndex : w.node.endIndex, start: w.block.startIndex, end: w.block.endIndex };
    // `g, err := f()` in the block that declares g assigns it
    const decl = this.declaredAt(list, w.node.startIndex);
    const target = decl && (!w.block || decl.block!.id === w.block.id) ? decl : w.block ? w : undefined;
    if (!target) return;
    if (target !== w) w.span = undefined;
    (target.own ??= []).push(w);
    list.push(w);
  }

  /**
   * Routers derived in a closure or a loop (`f := func() { k := g.Group("/x") }`) depend on writes further down:
   * evaluated again once all are known.
   */
  private settle() {
    const all = [...this.writes.values()];
    if (!all.some((l) => l.some((w) => (w.own?.length ?? 0) > 1 && w.own!.some((o) => o.entry?.sem?.kind === "router")))) return;
    const again = all.flat().filter((w) => w.value && w.entry?.sem?.kind === "router" && runsAgain(w.node));
    for (const w of again.sort((a, b) => a.node.startIndex - b.node.startIndex)) {
      const v = this.f.unwrap(w.value!);
      const sem = v.type === "identifier" ? this.lookup(v.text, w.node)?.sem : this.routerOf(v);
      if (sem?.kind === "router") w.entry!.sem = sem;
    }
  }

  /** The declaration visible at a position: the innermost block. */
  private declaredAt(list: VarWrite[], at: number): VarWrite | undefined {
    let best: VarWrite | undefined;
    for (const w of list) {
      const s = w.span;
      if (s && s.from <= at && at < s.end && (!best || s.start >= best.span!.start)) best = w;
    }
    return best;
  }

  /** Router variable written more than once: the value, or the join of the values, that reach `node`. */
  private routerValue(name: string, node: SyntaxNode): { entry?: Entry } | undefined {
    const all = this.writes.get(name);
    if (!all || all.length < 2 || !all.some((w) => w.entry?.sem?.kind === "router")) return undefined;
    const decl = this.declaredAt(all, node.startIndex);
    const own = decl?.own;
    if (!decl || !own) return undefined;
    if (own.length === 1) return { entry: decl.entry };
    if (!own.some((w) => w.entry?.sem?.kind === "router")) return undefined;
    const reach = reachingWrites(decl.block!, own, node).filter((w) => !w.empty);
    if (!reach.length) return undefined;
    if (reach.length === 1 && reach[0].entry) return { entry: reach[0].entry };
    const first = reach.find((w) => w.entry?.sem?.kind === "router") ?? own.find((w) => w.entry?.sem?.kind === "router");
    const sem = first?.entry?.sem;
    if (!first || sem?.kind !== "router") return { entry: reach[reach.length - 1].entry };
    const alts = reach.map((w) => {
      const s = w.entry?.sem;
      if (s?.kind === "router") return s;
      const origin = `U:${this.abs}:${w.node.startIndex}`;
      this.proj.note(origin, sem.fw, `${name} is assigned a router that is not statically known`);
      return { origin, prefix: emptyResolved() };
    });
    const joined: RouterSem = { ...sem, origin: this.proj.join(alts, `${name} holds one of several routers`), prefix: emptyResolved() };
    return { entry: { ...first.entry!, sem: joined } };
  }

  private declare(nameNode: SyntaxNode, value: SyntaxNode, stmt: SyntaxNode) {
    if (nameNode.type !== "identifier" || nameNode.text === "_") return;
    const name = nameNode.text;
    const scope = scopeOf(stmt);
    const entry = this.entryFor(name, value, stmt);
    const assigns = stmt.type === "assignment_statement";
    this.write(name, { node: stmt, ...(assigns ? {} : { block: blockOf(stmt) }), ...(entry ? { entry, value } : {}), ...(this.f.unwrap(value).type === "nil" ? { empty: true } : {}) });
    // `x = ...` re-assignment to a non-binding value keeps outer bindings only for `:=` / var
    if (!entry && stmt.type === "assignment_statement") return;
    this.setScoped(scope, name, stmt.endIndex, entry ?? null);
  }

  /** `decl`: a `var` statement; without it a parameter of `scope`. */
  private declareTyped(name: string, type: SyntaxNode, scope: SyntaxNode, at: number, origin: string, decl?: SyntaxNode) {
    if (name === "_") return;
    const e = this.typedEntry(name, type, origin);
    this.write(name, decl ? { node: decl, block: blockOf(decl), ...(e ? { entry: e } : {}), empty: true } : { node: scope, block: scope, ...(e ? { entry: e } : {}) });
    this.setScoped(scope, name, at, e ?? null);
  }

  /** Entry for a declared type `*pkg.T` / `pkg.T`. */
  private typedEntry(name: string, type: SyntaxNode, origin: string): Entry | undefined {
    let t = type;
    while (t.type === "pointer_type" || t.type === "parenthesized_type") t = named(t)[0] ?? t;
    if (t.type !== "qualified_type") return undefined;
    const pkg = t.childForFieldName("package")?.text;
    const tn = t.childForFieldName("name")?.text;
    const module = pkg ? this.imports.get(pkg) : undefined;
    if (!module || !tn) return undefined;
    const fact: LangBindingFact = { name, module: this.sqlModule(module), importedName: tn, ctorName: tn, ctorArgs: [], origin: "inject" };
    return { fact, sem: this.typeSem(module, tn, origin) };
  }

  /** Router held by a variable / field / parameter of a router type. */
  private routerAt(origin: string, module: string | undefined, tn: string): RouterSem | undefined {
    const rt = routerType(module, tn);
    if (!rt) return undefined;
    if (this.recording) this.proj.note(origin, rt.fw, rt.group ? unknownPrefix(tn) : undefined);
    return { kind: "router", fw: rt.fw, origin, prefix: emptyResolved() };
  }

  private typeSem(module: string, tn: string, origin: string): Sem | undefined {
    const router = this.routerAt(origin, module, tn);
    if (router) return router;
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
      return { fact, sem: this.typeSem(module, tn, `A:${this.abs}:${v.startIndex}`) };
    }
    if (v.type === "identifier") {
      const src = this.lookup(v.text, stmt);
      if (!src) return this.routerEntry(name, v);
      if (src.fact.origin === "import") return undefined;
      return { fact: { ...src.fact, name, origin: "alias" }, sem: src.sem };
    }
    if (v.type === "index_expression") return this.routerEntry(name, v);
    if (v.type === "selector_expression") {
      // http.DefaultClient
      const ch = f.chain(v);
      if (ch && ch.path.length === 1 && this.lookupImport(ch.root, stmt) === NETHTTP && ch.path[0] === "DefaultClient") {
        return { fact: { name, module: NETHTTP, importedName: "DefaultClient", ctorName: "DefaultClient", ctorArgs: [], origin: "factory" }, sem: { kind: "httpClient" } };
      }
      return this.routerEntry(name, v);
    }
    if (v.type !== "call_expression") return undefined;
    const handle = this.handleEntry(v, stmt, name);
    if (handle) return handle;
    const c = f.call(v);
    if (!c?.chain) return this.routerEntry(name, v);
    const root = this.lookup(c.chain.root, stmt);
    if (!root) return this.routerEntry(name, v);
    const args = c.args.map((a) => f.view(a));
    if (root.fact.origin === "import") {
      if (!c.chain.path.length) return undefined;
      let ctorName = c.chain.path[c.chain.path.length - 1];
      if (this.isAzureOpenAI(root.fact.module, ctorName, c.args, stmt)) ctorName = "AzureOpenAI";
      const driver = root.fact.module === "database/sql" && ctorName === "Open" && c.args[0] ? f.resolve(c.args[0]).text : undefined;
      const fact: LangBindingFact = { name, module: this.sqlModule(root.fact.module, driver), importedName: c.chain.path[0], ctorName, ctorArgs: args, origin: "factory" };
      this.creation(fact, v, false);
      return { fact, sem: this.factorySem(root.fact.module, c.chain.path, v) ?? this.routerOf(v) };
    }
    // derived from a bound value
    const fact: LangBindingFact = { ...root.fact, name, origin: "derived" };
    const gorm = isGorm(root.fact.module) ? (this.gormChainTarget(v, stmt) ?? root.gorm) : undefined;
    return { fact, sem: this.routerOf(v), ...(gorm ? { gorm } : {}) };
  }

  /**
   * database/sql handles of a warehouse driver get the module of that driver: known for `sql.Open("snowflake", dsn)`,
   * and for a typed `*sql.DB` when it is the only driver the service opens.
   */
  private sqlModule(module: string, driver?: string): string {
    if (module !== "database/sql") return module;
    return SQL_DRIVER_MODULES[driver ?? this.proj.onlySqlDriver(this.ctx.serviceOf(this.abs)) ?? ""] ?? module;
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
    const fw = routerFactory(module, fn);
    if (fw) return this.allocated(fw, call);
    if (module === KAFKAGO && fn === "NewReader") return { kind: "kafkaReader" };
    if (module === KAFKAGO && fn === "NewWriter") return { kind: "kafkaWriter" };
    if (isSarama(module) && (fn === "NewConsumer" || fn === "NewConsumerFromClient")) return { kind: "saramaConsumer" };
    if (isSarama(module) && (fn === "NewConsumerGroup" || fn === "NewConsumerGroupFromClient")) return { kind: "saramaGroup" };
    if (isConfluent(module) && fn === "NewConsumer") return { kind: "confluentConsumer" };
    const m = /^New(\w+)Client$/.exec(fn);
    if (m && this.isStubModule(module, m[1])) return { kind: "grpcClient", short: m[1], module };
    return undefined;
  }

  private allocated(fw: Framework, call: SyntaxNode): RouterSem {
    const origin = `A:${this.abs}:${call.startIndex}`;
    if (this.recording) this.proj.note(origin, fw);
    return { kind: "router", fw, origin, prefix: emptyResolved() };
  }

  /** Router produced by `<router>.<method>(args)` (Group / Route / With), or undefined. */
  private groupOf(sem: RouterSem, method: string, args: SyntaxNode[]): RouterSem | undefined {
    // gin and fiber registration methods return the router: `r.Use(mw).GET("/a", h).GET("/b", h)`
    if ((sem.fw === "gin" || sem.fw === "fiber") && (method === "Use" || method in ROUTE_VERBS[sem.fw])) return sem;
    const below = (a: SyntaxNode): RouterSem => ({ ...sem, prefix: joinPrefix(sem.prefix, this.path(a)) });
    switch (sem.fw) {
      case "gin":
      case "echo":
        return method === "Group" && args[0] ? below(args[0]) : undefined;
      case "chi":
        if (method === "With" || method === "Group") return sem;
        return method === "Route" && args[0] ? below(args[0]) : undefined;
      case "mux":
        if (method === "PathPrefix" && args[0]) return below(args[0]);
        if (method === "Subrouter") return { ...sem, route: undefined };
        if (method === "Path" && args[0]) return { ...below(args[0]), route: { path: true, verbs: sem.route?.verbs ?? [] } };
        if (method === "Methods") return { ...sem, route: { path: sem.route?.path ?? false, verbs: args.map((a) => this.httpMethod(a) ?? UNKNOWN_VERB) } };
        return MUX_PASS_THROUGH.has(method) ? sem : undefined;
      case "fiber":
        if (method === "Group") return args[0] ? below(args[0]) : sem;
        if (method !== "Route" && method !== "RouteChain") return undefined;
        // v3 `app.Route("/x").Get(h)` / `app.RouteChain("/x").Get(h)`: a path chain whose verbs take handlers only
        return args[0] ? { ...below(args[0]), ...(args.length === 1 ? { fixed: true } : {}) } : undefined;
      default:
        return undefined;
    }
  }

  /** Router denoted by an expression: variable, struct field, package variable, project function result, `x.Group("/p")` chain. */
  private routerOf(expr: SyntaxNode): RouterSem | undefined {
    const e = this.f.unwrap(expr);
    if (e.type === "unary_expression" && /^[&*]/.test(e.text)) return this.routerOf(e.childForFieldName("operand")!);
    if (e.type === "identifier") {
      const s = this.lookup(e.text, e)?.sem;
      if (s) return s.kind === "router" ? s : undefined;
      const d = this.localDecl(e.text, e);
      if (!d) return this.packageVar(this.dir, e.text);
      // `for _, g := range groups { g.GET(...) }`
      const right = d.range?.index === 1 ? d.range.clause.childForFieldName("right") : undefined;
      const c = right && this.collectionOf(right);
      if (c) return this.elementOf(c, undefined);
      return this.embeddedRouter(e);
    }
    if (e.type === "selector_expression") {
      const operand = e.childForFieldName("operand");
      const field = e.childForFieldName("field")?.text ?? "";
      if (!operand) return undefined;
      if (operand.type === "identifier") {
        const module = this.lookupImport(operand.text, e);
        if (module) {
          const dir = this.proj.dirOf(module, this.abs);
          return dir ? this.packageVar(dir, field) : undefined;
        }
      }
      if (this.proj.routerFields.has(field)) {
        const t = this.typeOf(operand);
        const ft = this.proj.struct(t)?.fields.get(field);
        if (t && ft) return this.routerAt(`F:${t.dir}#${t.name}.${field}`, ft.module, ft.name);
      }
      const fe = this.fieldEntry(e);
      return fe?.sem?.kind === "router" ? fe.sem : this.embeddedRouter(e);
    }
    if (e.type === "index_expression") {
      const operand = e.childForFieldName("operand");
      const c = operand && this.collectionOf(operand);
      return c ? this.elementOf(c, e.childForFieldName("index") ?? undefined) : undefined;
    }
    if (e.type === "call_expression") {
      const fn = e.childForFieldName("function");
      if (!fn) return undefined;
      const name = fn.type === "selector_expression" ? (fn.childForFieldName("field")?.text ?? "") : fn.text;
      if (fn.type === "selector_expression") {
        const operand = fn.childForFieldName("operand");
        if (operand?.type === "identifier") {
          const module = this.lookupImport(operand.text, e);
          const fw = module ? routerFactory(module, name) : undefined;
          if (fw) return this.allocated(fw, e);
        }
        const inner = operand ? this.routerOf(operand) : undefined;
        if (inner) {
          const g = this.groupOf(inner, name, this.f.call(e)?.args ?? []);
          if (g) return g;
        }
      }
      if (!this.proj.routerResults.has(name)) return undefined;
      const { funcs } = this.funcsOf(fn, (d) => !!routerType(d.result?.module, d.result?.name ?? ""));
      const r = funcs.length === 1 ? funcs[0] : undefined;
      return r?.result ? this.routerAt(`R:${r.key}`, r.result.module, r.result.name) : undefined;
    }
    return undefined;
  }

  /** Binding for `name := <expression>` when the expression is a router the generic binding rules do not see. */
  private routerEntry(name: string, value: SyntaxNode): Entry | undefined {
    const sem = this.routerOf(value);
    if (!sem) return undefined;
    return { fact: { name, module: ROUTER_MODULE[sem.fw], importedName: "Router", ctorName: "Router", ctorArgs: [], origin: "derived" }, sem };
  }

  private packageVar(dir: string, name: string): RouterSem | undefined {
    const r = this.proj.vars.get(`${dir}#${name}`)?.router;
    if (!r) return undefined;
    const origin = `V:${dir}#${name}`;
    if (this.recording) this.proj.note(origin, r.fw, r.unknown);
    return { kind: "router", fw: r.fw, origin, prefix: emptyResolved() };
  }

  /** `s.GET(...)` where the type of `s` embeds a router. */
  private embeddedRouter(e: SyntaxNode): RouterSem | undefined {
    if (!this.proj.routerEmbeds.size) return undefined;
    const t = this.typeOf(e);
    const field = t && this.proj.routerEmbeds.get(`${t.dir}#${t.name}`);
    const ft = field ? this.proj.struct(t)?.fields.get(field) : undefined;
    return ft ? this.routerAt(`F:${t!.dir}#${t!.name}.${field}`, ft.module, ft.name) : undefined;
  }

  /** `recv.field` where `field` is a typed struct field (and `recv` is not itself bound). */
  private fieldEntry(sel: SyntaxNode): Entry | undefined {
    const operand = sel.childForFieldName("operand");
    const field = sel.childForFieldName("field")?.text;
    if (!operand || operand.type !== "identifier" || !field) return undefined;
    if (this.lookup(operand.text, sel)) return undefined;
    return this.fields.get(field) ?? undefined;
  }

  // ---------------------------------------------------------------- project types & functions

  /** Latest declaration of a parameter or local visible at `at`. */
  private localDecl(name: string, at: SyntaxNode): LocalDecl | undefined {
    for (let s: SyntaxNode | null = at.parent; s; s = s.parent) {
      if (!SCOPE_TYPES.has(s.type) || s.type === "source_file") continue;
      let best: LocalDecl | undefined;
      for (const d of this.localsOf(s)) if (d.name === name && d.at <= at.startIndex && (!best || d.at >= best.at)) best = d;
      if (best) return best;
    }
    return undefined;
  }

  private isDeclared(name: string, at: SyntaxNode): boolean {
    return !!this.localDecl(name, at);
  }

  /** Parameters and variables declared directly in a function scope. */
  private readonly ranges = new Map<number, { node: SyntaxNode; env: Env; field(name: string): SyntaxNode | undefined }[] | null>();

  private localsOf(scope: SyntaxNode): LocalDecl[] {
    let out = this.locals.get(scope.id);
    if (out) return out;
    out = [];
    const params = scope.childForFieldName("parameters");
    for (const d of this.f.nodesOfType(["parameter_declaration", "variadic_parameter_declaration", "short_var_declaration", "var_spec", "range_clause"], scope)) {
      if (scopeOf(d).id !== scope.id) continue;
      if (d.type === "short_var_declaration" || d.type === "range_clause") {
        const l = named(d.childForFieldName("left"));
        const r = d.type === "range_clause" ? [] : named(d.childForFieldName("right"));
        l.forEach((nm, i) => out!.push({ name: nm.text, at: d.endIndex, value: r.length === l.length || i === 0 ? r[i] : undefined, ...(d.type === "range_clause" ? { range: { clause: d, index: i } } : {}) }));
      } else {
        const names = d.childrenForFieldName("name").filter((x): x is SyntaxNode => !!x);
        const vals = named(d.childForFieldName("value"));
        const type = d.childForFieldName("type") ?? undefined;
        names.forEach((nm, i) => out!.push({ name: nm.text, at: d.type === "var_spec" ? d.endIndex : scope.startIndex, type, value: vals[i], ...(d.type === "parameter_declaration" && d.parent?.id === params?.id ? { param: true } : {}) }));
      }
    }
    this.locals.set(scope.id, out);
    return out;
  }

  /** Named type of a type node: `T`, `*T`, `pkg.T`, `T[A]`. */
  private typeRef(type: SyntaxNode | null | undefined): GoType | undefined {
    let t = type ?? undefined;
    for (let i = 0; t && i < 10; i++) {
      if (t.type === "type_identifier") return { dir: this.dir, name: t.text };
      if (t.type === "qualified_type") {
        const module = this.imports.get(t.childForFieldName("package")?.text ?? "");
        const name = t.childForFieldName("name")?.text;
        if (!module || !name) return undefined;
        const dir = this.proj.dirOf(module, this.abs);
        return { module, name, ...(dir ? { dir } : {}) };
      }
      if (t.type === "generic_type") t = t.childForFieldName("type") ?? undefined;
      else if (t.type === "pointer_type" || t.type === "parenthesized_type") t = named(t)[0];
      else return undefined;
    }
    return undefined;
  }

  /** Static type of an expression, as far as declarations of the scan tell. */
  private typeOf(expr: SyntaxNode, depth = 0): GoType | undefined {
    if (depth > 8) return undefined;
    const e = this.f.unwrap(expr);
    switch (e.type) {
      case "unary_expression":
        return this.typeOf(e.childForFieldName("operand") ?? e, depth + 1);
      case "composite_literal":
        return this.typeRef(e.childForFieldName("type"));
      case "type_assertion_expression":
        return this.typeRef(e.childForFieldName("type"));
      case "identifier": {
        const d = this.localDecl(e.text, e);
        if (d) return d.type ? this.typeRef(d.type) : d.value ? this.typeOf(d.value, depth + 1) : undefined;
        return this.proj.vars.get(`${this.dir}#${e.text}`)?.type;
      }
      case "selector_expression": {
        const operand = e.childForFieldName("operand");
        const field = e.childForFieldName("field")?.text ?? "";
        if (!operand) return undefined;
        const module = operand.type === "identifier" ? this.lookupImport(operand.text, e) : undefined;
        if (module) {
          const dir = this.proj.dirOf(module, this.abs);
          return dir ? this.proj.vars.get(`${dir}#${field}`)?.type : undefined;
        }
        return this.proj.struct(this.typeOf(operand, depth + 1))?.fields.get(field);
      }
      case "call_expression": {
        const fn = e.childForFieldName("function");
        if (fn?.type === "identifier" && fn.text === "new") return this.typeRef(named(e.childForFieldName("arguments"))[0]);
        const { funcs } = fn ? this.funcsOf(fn, undefined, depth + 1) : { funcs: [] };
        return funcs.length === 1 ? funcs[0].result : undefined;
      }
    }
    return undefined;
  }

  /**
   * Functions of the scan that `fn` (a callee or a function value) denotes. A method on an interface or on
   * a value of unknown type yields, when `byName` is given, every method of the same module with that name
   * that passes it; several such candidates are `weak`.
   */
  private funcsOf(fn: SyntaxNode, byName?: (d: GoFunc) => boolean, depth = 0): { funcs: GoFunc[]; weak?: boolean } {
    const e = this.f.unwrap(fn);
    const one = (d: GoFunc | undefined) => ({ funcs: d ? [d] : [] });
    if (e.type === "identifier") return one(this.isDeclared(e.text, e) ? undefined : this.proj.funcs.get(`${this.dir}#${e.text}`));
    if (e.type !== "selector_expression") return { funcs: [] };
    const operand = e.childForFieldName("operand");
    const name = e.childForFieldName("field")?.text ?? "";
    if (!operand) return { funcs: [] };
    const bound = operand.type === "identifier" ? this.lookup(operand.text, e) : undefined;
    if (bound?.fact.origin === "import") {
      const dir = this.proj.dirOf(bound.fact.module, this.abs);
      return one(dir ? this.proj.funcs.get(`${dir}#${name}`) : undefined);
    }
    const t = this.typeOf(operand, depth);
    if (t) {
      const m = this.proj.method(t, name);
      if (m) return { funcs: [m] };
      if (!t.dir || (this.proj.struct(t) && !this.proj.struct(t)!.iface)) return { funcs: [] };
    }
    if (!byName || bound) return { funcs: [] };
    const mod = this.proj.moduleDir(this.abs);
    const funcs = (this.proj.methods.get(name) ?? []).filter((d) => this.proj.moduleDir(d.dir) === mod && byName(d));
    return { funcs, weak: funcs.length > 1 };
  }

  // ---------------------------------------------------------------- router flow (recording, see go-index.ts)

  private funcKey(fn: SyntaxNode): string {
    if (fn.type === "func_literal") return `${this.abs}:${fn.startIndex}`;
    const name = fn.childForFieldName("name")?.text ?? "";
    const recv = fn.type === "method_declaration" ? this.typeRef(named(fn.childForFieldName("receiver"))[0]?.childForFieldName("type"))?.name : undefined;
    return `${this.dir}#${recv ? recv + "." : ""}${name}`;
  }

  private paramOrigin(fn: SyntaxNode, nameNode: SyntaxNode): string {
    let i = 0;
    for (const p of named(fn.childForFieldName("parameters"))) {
      for (const nm of p.childrenForFieldName("name")) {
        if (nm?.id === nameNode.id) return `P:${this.funcKey(fn)}#${i}`;
        i++;
      }
    }
    return `L:${this.abs}:${nameNode.startIndex}`;
  }

  private varOrigin(nameNode: SyntaxNode): string {
    return scopeOf(nameNode).type === "source_file" ? `V:${this.dir}#${nameNode.text}` : `L:${this.abs}:${nameNode.startIndex}`;
  }

  /** First pass over a file: its functions, struct fields and package variables. */
  declareTypes() {
    const f = this.f;
    this.imports = new Map(fileImports(f));
    const isRouter = (t: GoType | undefined) => !!t && !!routerType(t.module, t.name);
    for (const d of named(f.root)) {
      if (d.type === "function_declaration" || d.type === "method_declaration") {
        const name = d.childForFieldName("name")?.text ?? "";
        const params: (GoType | undefined)[] = [];
        const strings = stringParams(d);
        for (const p of named(d.childForFieldName("parameters"))) {
          const t = this.typeRef(p.childForFieldName("type"));
          const n = p.childrenForFieldName("name").length || 1;
          for (let i = 0; i < n; i++) params.push(t);
        }
        const res = d.childForFieldName("result");
        const results = res?.type === "parameter_list" ? named(res).map((p) => this.typeRef(p.childForFieldName("type"))) : [this.typeRef(res)];
        const result = results.find(isRouter) ?? results[0];
        if (isRouter(result)) this.proj.routerResults.add(name);
        if (isRouter(result) || (result?.module === NETHTTP && result.name === "Handler")) this.proj.makers.add(this.funcKey(d));
        this.proj.addFunc({ key: this.funcKey(d), dir: this.dir, name, params, ...(strings.size ? { strings } : {}), ...(result ? { result } : {}) }, d.type === "method_declaration");
      } else if (d.type === "type_declaration") {
        for (const spec of named(d)) {
          const name = spec.childForFieldName("name")?.text;
          const body = spec.childForFieldName("type");
          if (spec.type !== "type_spec" || !name || !body) continue;
          const key = `${this.dir}#${name}`;
          const fields = new Map<string, GoType | undefined>();
          const embeds: string[] = [];
          if (body.type === "struct_type") {
            for (const fd of named(named(body)[0])) {
              const t = this.typeRef(fd.childForFieldName("type"));
              const names = fd.childrenForFieldName("name");
              const el = this.elementRouter(fd.childForFieldName("type"));
              for (const nm of names) {
                if (!nm) continue;
                fields.set(nm.text, t);
                if (el) this.proj.routerMaps.set(`F:${key}.${nm.text}`, el);
              }
              if (names.length || !t) continue;
              fields.set(t.name, t);
              embeds.push(t.name);
              if (isRouter(t)) this.proj.routerEmbeds.set(key, t.name);
            }
          }
          for (const [n, t] of fields) if (isRouter(t)) this.proj.routerFields.add(n);
          this.proj.types.set(key, { iface: body.type === "interface_type", fields, embeds });
        }
      } else if (d.type === "var_declaration") {
        for (const spec of f.nodesOfType("var_spec", d)) {
          if (scopeOf(spec).type !== "source_file") continue;
          const vals = named(spec.childForFieldName("value"));
          spec.childrenForFieldName("name").forEach((nm, i) => {
            if (!nm) return;
            const type = this.typeRef(spec.childForFieldName("type")) ?? (vals[i] ? this.typeOf(vals[i]) : undefined);
            const rt = type && routerType(type.module, type.name);
            const el = this.elementRouter(spec.childForFieldName("type")) ?? this.elementRouterOf(vals[i]);
            if (el) this.proj.routerMaps.set(`V:${this.dir}#${nm.text}`, el);
            const fw = rt?.fw ?? (vals[i] ? this.routerOf(vals[i])?.fw : undefined);
            this.proj.vars.set(`${this.dir}#${nm.text}`, {
              ...(type ? { type } : {}),
              ...(fw ? { router: { fw, ...(rt?.group ? { unknown: unknownPrefix(type!.name) } : {}) } } : {}),
            });
          });
        }
      }
    }
  }

  private flowTo(origin: string, from: RouterSem, weak = false, args?: Env) {
    this.proj.flow(origin, from.origin, from.prefix, weak, args);
  }

  // ---------------------------------------------------------------- string parameters in route paths

  /** Route path text: string parameters and loop variables stand as markers (route-params.ts). */
  private path(node: SyntaxNode): Resolved {
    const was = this.proj.marking;
    this.proj.marking = true;
    try {
      return this.f.resolve(node);
    } finally {
      this.proj.marking = was;
    }
  }

  /** Marker of a string parameter, of a loop variable over a literal collection, or of a field of one. */
  paramValue(n: SyntaxNode): Resolved | undefined {
    const root = n.type === "selector_expression" ? n.childForFieldName("operand") : n;
    if (root?.type !== "identifier") return undefined;
    const d = this.localDecl(root.text, root);
    if (d?.range) return this.rangeElements(d) ? paramMarker(this.rangeScope(d), n.text) : undefined;
    if (!d?.param || root !== n || d.type?.text !== "string") return undefined;
    let fn = n.parent;
    while (fn && !(SCOPE_TYPES.has(fn.type) && this.localsOf(fn).includes(d))) fn = fn.parent;
    if (!fn) return undefined;
    const reassigned = this.f.nodesOfType("assignment_statement", fn).some((a) => named(a.childForFieldName("left")).some((l) => l.text === root.text));
    return reassigned ? unknownParam(root.text, "is reassigned") : paramMarker(this.funcKey(fn), root.text);
  }

  /** A plain assignment to the variable or one of its elements, anywhere in the file. */
  private isWritten(name: string): boolean {
    this.written ??= new Set(
      this.f.nodesOfType("assignment_statement").flatMap((a) => named(a.childForFieldName("left")).map((l) => (l.type === "index_expression" ? (l.childForFieldName("operand")?.text ?? "") : l.text))),
    );
    return this.written.has(name);
  }

  private written?: Set<string>;

  private rangeScope(d: LocalDecl): string {
    return `${this.abs}:${d.range!.clause.startIndex}`;
  }

  /** Elements a loop goes through, each with the values its variables take; undefined unless all are literal. */
  private rangeElements(d: LocalDecl): { node: SyntaxNode; env: Env; field(name: string): SyntaxNode | undefined }[] | undefined {
    const { clause } = d.range!;
    const known = this.ranges.get(clause.id);
    if (known !== undefined) return known ?? undefined;
    this.ranges.set(clause.id, null); // a loop over itself has no elements
    const f = this.f;
    const right = clause.childForFieldName("right");
    let lit = right ? f.unwrap(right) : undefined;
    // `ps = append(ps, ..)`, `ps[0] = x`: the literal is not what the loop sees
    if (lit?.type === "identifier" && this.isWritten(lit.text)) return undefined;
    if (lit?.type === "identifier") lit = this.localDecl(lit.text, lit)?.value ?? (this.isDeclared(lit.text, lit) ? undefined : f.constNode(lit.text));
    lit = lit && f.unwrap(lit);
    const type = lit?.type === "composite_literal" ? lit.childForFieldName("type") : undefined;
    if (!lit || !type || !/^(?:slice|array|implicit_length_array|map)_type$/.test(type.type)) return undefined;
    const elementType = type.childForFieldName(type.type === "map_type" ? "value" : "element");
    const [keyVar, valueVar] = named(clause.childForFieldName("left")).map((x) => x.text);
    const scope = this.rangeScope(d);
    const out: { node: SyntaxNode; env: Env; field(name: string): SyntaxNode | undefined }[] = [];
    for (const item of named(lit.childForFieldName("body"))) {
      if (item.type === "comment") continue;
      const parts = item.type === "keyed_element" ? named(item).map((x) => element(x)) : [undefined, element(item)];
      const [key, node] = parts;
      if (!node) return undefined;
      const fields = this.structFields(node, elementType);
      const env = new Map<string, Resolved>();
      const put = (name: string, value: SyntaxNode | undefined) => {
        if (value && f.view(value).isStringLike()) env.set(paramKey(scope, name), this.path(value));
      };
      if (type.type === "map_type" && keyVar) put(keyVar, key);
      if (valueVar) {
        put(valueVar, node);
        for (const [name, value] of fields) put(`${valueVar}.${name}`, value);
      }
      out.push({ node, env, field: (name) => fields.get(name) });
    }
    this.ranges.set(clause.id, out);
    if (!this.proj.params.has(scope)) for (const e of out) this.proj.params.add(scope, e.env);
    return out;
  }

  /** Fields of a struct literal, positional ones by declaration order; `{..}` takes the element type of its collection. */
  private structFields(node: SyntaxNode, elided: SyntaxNode | null): Map<string, SyntaxNode> {
    const u = node.type === "unary_expression" ? (node.childForFieldName("operand") ?? node) : node;
    const body = u.type === "literal_value" ? u : u.type === "composite_literal" ? u.childForFieldName("body") : null;
    const out = new Map<string, SyntaxNode>();
    if (!body) return out;
    let type = u.type === "composite_literal" ? u.childForFieldName("type") : elided;
    if (type?.type === "pointer_type") type = named(type)[0] ?? null;
    const names = type?.type === "struct_type" ? named(named(type)[0]).flatMap((fd) => fd.childrenForFieldName("name").map((x) => x?.text ?? "")) : [...(this.proj.struct(this.typeRef(type))?.fields.keys() ?? [])];
    named(body)
      .filter((x) => x.type !== "comment")
      .forEach((x, i) => {
        const [k, v] = x.type === "keyed_element" ? named(x).map((y) => element(y)) : [undefined, element(x)];
        const name = k ? k.text : names[i];
        if (name && v) out.set(name, v);
      });
    return out;
  }

  private recordReturn(n: SyntaxNode) {
    const fn = scopeOf(n);
    if (fn.type !== "function_declaration" && fn.type !== "method_declaration") return;
    const key = this.funcKey(fn);
    const exprs = named(named(n)[0]);
    if (!exprs.length) {
      // bare return: named results
      const res = fn.childForFieldName("result");
      if (res?.type !== "parameter_list") return;
      for (const p of named(res)) {
        for (const nm of p.childrenForFieldName("name")) {
          const s = nm ? this.lookup(nm.text, n)?.sem : undefined;
          if (s?.kind === "router") return this.flowTo(`R:${key}`, s);
        }
      }
      return;
    }
    for (const x of exprs) {
      const u = this.f.unwrap(x);
      if (u.type === "func_literal") {
        // `func Routes(h) func(chi.Router) { return func(r chi.Router) {...} }`
        let i = 0;
        for (const p of named(u.childForFieldName("parameters"))) {
          const t = this.typeRef(p.childForFieldName("type"));
          const rt = t && routerType(t.module, t.name);
          for (let k = p.childrenForFieldName("name").length || 1; k > 0; k--, i++) {
            if (!rt) continue;
            this.proj.note(`C:${key}#${i}`, rt.fw, rt.group ? unknownPrefix(t.name) : undefined);
            this.proj.flow(`P:${this.funcKey(u)}#${i}`, `C:${key}#${i}`, emptyResolved());
          }
        }
        return;
      }
      const t = this.handlerTarget(x);
      if (!t) continue;
      if (t.strip) this.proj.mount(t.origin, ABSOLUTE, t.strip);
      else this.proj.flow(`R:${key}`, t.origin, t.sem?.prefix ?? emptyResolved());
      return;
    }
  }

  /** `func (a *API) ServeHTTP(w, r) { a.router.ServeHTTP(w, r) }`: the type serves that router. */
  recordServers() {
    for (const m of this.f.nodesOfType("method_declaration")) {
      if (m.childForFieldName("name")?.text !== "ServeHTTP") continue;
      for (const c of this.f.nodesOfType("call_expression", m)) {
        const fn = c.childForFieldName("function");
        const operand = fn?.type === "selector_expression" && fn.childForFieldName("field")?.text === "ServeHTTP" ? fn.childForFieldName("operand") : undefined;
        const sem = operand ? this.routerOf(operand) : undefined;
        if (!sem) continue;
        this.proj.servers.add(this.funcKey(m));
        this.flowTo(`S:${this.funcKey(m)}`, sem);
      }
    }
  }

  /** References to functions that return a router: calls, and function values handed to something else. */
  recordUses() {
    const names = new Set([...this.proj.makers].map((k) => k.replace(/^.*[#.]/, "")));
    for (const n of this.f.nodesOfType(["identifier", "field_identifier"])) {
      if (!names.has(n.text)) continue;
      if (n.type === "identifier") {
        if (n.parent?.type === "function_declaration") continue;
        const own = this.funcsOf(n).funcs[0];
        if (own) this.proj.usedMakers.add(own.key);
        continue;
      }
      const sel = n.parent;
      if (sel?.type !== "selector_expression") continue;
      const { funcs } = this.funcsOf(sel);
      const operand = sel.childForFieldName("operand");
      if (funcs.length) for (const d of funcs) this.proj.usedMakers.add(d.key);
      else if (!(operand?.type === "identifier" && this.imports.has(operand.text))) for (const d of this.proj.methods.get(n.text) ?? []) this.proj.usedMakers.add(d.key);
    }
  }

  /** Element type of a map or slice type whose elements are routers. */
  private elementRouter(type: SyntaxNode | null | undefined): RouterElement | undefined {
    if (!type || !/^(?:map|slice|array|implicit_length_array)_type$/.test(type.type)) return undefined;
    const t = this.typeRef(type.childForFieldName(type.type === "map_type" ? "value" : "element"));
    const rt = t && routerType(t.module, t.name);
    return rt ? { fw: rt.fw, type: t.name } : undefined;
  }

  /** Element type of a collection literal or `make(map[string]*gin.RouterGroup)`. */
  private elementRouterOf(value: SyntaxNode | undefined): RouterElement | undefined {
    const v = value && this.f.unwrap(value);
    if (v?.type === "composite_literal") return this.elementRouter(v.childForFieldName("type"));
    return v?.type === "call_expression" && v.childForFieldName("function")?.text === "make" ? this.elementRouter(named(v.childForFieldName("arguments"))[0]) : undefined;
  }

  /** Map or slice of routers denoted by an expression: local, package variable or struct field. */
  private collectionOf(expr: SyntaxNode): (RouterElement & { key: string }) | undefined {
    const e = this.f.unwrap(expr);
    if (e.type === "identifier") {
      const d = this.localDecl(e.text, e);
      const el = d ? (this.elementRouter(d.type) ?? this.elementRouterOf(d.value)) : this.proj.routerMaps.get(`V:${this.dir}#${e.text}`);
      return el && { ...el, key: d ? `${this.abs}:${e.text}:${d.at}` : `V:${this.dir}#${e.text}` };
    }
    if (e.type !== "selector_expression") return undefined;
    const operand = e.childForFieldName("operand");
    const field = e.childForFieldName("field")?.text ?? "";
    if (!operand || !this.proj.routerMaps.size) return undefined;
    const module = operand.type === "identifier" ? this.lookupImport(operand.text, e) : undefined;
    const t = module ? undefined : this.typeOf(operand);
    const key = module ? `V:${this.proj.dirOf(module, this.abs)}#${field}` : t?.dir ? `F:${t.dir}#${t.name}.${field}` : "";
    const el = this.proj.routerMaps.get(key);
    return el && { ...el, key };
  }

  /** Element of a collection of routers; `index` undefined: any of them. */
  private elementOf(c: RouterElement & { key: string }, index: SyntaxNode | undefined): RouterSem {
    const at = index && this.literalKey(index);
    const origin = at === undefined ? `M:${c.key}[*]` : `M:${c.key}[${at}]`;
    if (this.recording) {
      this.proj.note(origin, c.fw, "router held in a collection: the element is not statically known");
      if (at !== undefined) this.proj.flow(origin, `M:${c.key}[?]`, emptyResolved(), true);
    }
    return { kind: "router", fw: c.fw, origin, prefix: { ...emptyResolved(), notes: ["router held in a collection"] } };
  }

  private literalKey(n: SyntaxNode): string | undefined {
    const u = this.f.unwrap(n);
    return u.type === "int_literal" ? u.text : this.f.stringLiteral(u);
  }

  /** A router stored under a key (undefined: not a literal). */
  private store(c: RouterElement & { key: string }, at: string | undefined, sem: RouterSem) {
    this.flowTo(`M:${c.key}[${at ?? "?"}]`, sem);
    this.flowTo(`M:${c.key}[*]`, sem);
    this.proj.note(`M:${c.key}[?]`, c.fw, "router held in a collection: the element is not statically known");
  }

  /** Routers written in the literal of a collection, or appended to it. */
  private recordElements(target: SyntaxNode, value: SyntaxNode) {
    const v = this.f.unwrap(value);
    if (v.type !== "composite_literal" && v.type !== "call_expression") return;
    const appended = v.type === "call_expression" && v.childForFieldName("function")?.text === "append" ? (this.f.call(v)?.args.slice(1) ?? []) : undefined;
    if (v.type === "call_expression" && !appended) return;
    const c = this.collectionAt(target, value);
    if (!c) return;
    if (appended) {
      for (const a of appended) {
        const sem = this.routerOf(a);
        if (sem) this.store(c, undefined, sem);
      }
      return;
    }
    named(v.childForFieldName("body"))
      .filter((x) => x.type !== "comment")
      .forEach((x, i) => {
        const [k, node] = x.type === "keyed_element" ? named(x).map(element) : [undefined, element(x)];
        const sem = node && this.routerOf(node);
        if (sem) this.store(c, k ? this.literalKey(k) : String(i), sem);
      });
  }

  /** The collection an assignment or declaration writes to (a new local is visible after its statement only). */
  private collectionAt(target: SyntaxNode, value: SyntaxNode): (RouterElement & { key: string }) | undefined {
    if (target.type === "identifier" && scopeOf(target).type !== "source_file") {
      const d = this.localsOf(scopeOf(target)).find((x) => x.value?.id === value.id && x.name === target.text);
      const el = d && (this.elementRouter(d.type) ?? this.elementRouterOf(d.value));
      if (el) return { ...el, key: `${this.abs}:${target.text}:${d.at}` };
    }
    return this.collectionOf(target);
  }

  /** `x = <router>` for package variables, struct fields and elements of collections. */
  private recordAssign(target: SyntaxNode, value: SyntaxNode) {
    const sem = this.routerOf(value);
    if (!sem) return this.recordElements(target, value);
    if (target.type === "index_expression") {
      const operand = target.childForFieldName("operand");
      const index = target.childForFieldName("index");
      const c = operand && this.collectionOf(operand);
      if (c && index) this.store(c, this.literalKey(index), sem);
      return;
    }
    if (target.type === "identifier") {
      if (!this.isDeclared(target.text, target) && this.proj.vars.has(`${this.dir}#${target.text}`)) this.flowTo(`V:${this.dir}#${target.text}`, sem);
      return;
    }
    const operand = target.childForFieldName("operand");
    const field = target.childForFieldName("field")?.text;
    if (target.type !== "selector_expression" || !operand || !field) return;
    const module = operand.type === "identifier" ? this.lookupImport(operand.text, target) : undefined;
    if (module) {
      const dir = this.proj.dirOf(module, this.abs);
      if (dir) this.flowTo(`V:${dir}#${field}`, sem);
      return;
    }
    const t = this.typeOf(operand);
    if (t?.dir) this.flowTo(`F:${t.dir}#${t.name}.${field}`, sem);
  }

  /** `Server{router: r}` / `users.Handler{Router: api}`. */
  private recordFields(lit: SyntaxNode) {
    const t = this.typeRef(lit.childForFieldName("type"));
    if (!t?.dir) return;
    for (const [k, v] of this.f.objectEntries(lit)?.entries ?? []) {
      const sem = this.routerOf(v);
      if (sem) this.flowTo(`F:${t.dir}#${t.name}.${k}`, sem);
      const el = this.proj.routerMaps.get(`F:${t.dir}#${t.name}.${k}`);
      const lit = el && this.f.unwrap(v);
      if (el && lit?.type === "composite_literal") {
        for (const [i, x] of named(lit.childForFieldName("body")).filter((y) => y.type !== "comment").entries()) {
          const [key, node] = x.type === "keyed_element" ? named(x).map(element) : [undefined, element(x)];
          const item = node && this.routerOf(node);
          if (item) this.store({ ...el, key: `F:${t.dir}#${t.name}.${k}` }, key ? this.literalKey(key) : String(i), item);
        }
      }
    }
  }

  /** Routers and strings passed as arguments to functions of the scan. */
  private recordCall(n: SyntaxNode, args: SyntaxNode[]) {
    const fn = n.childForFieldName("function");
    if (fn) this.pass(fn, args.map((a) => this.routerOf(a)), args);
  }

  /** The function denoted by `fn` receives router `sem` as argument `i`. */
  private passRouter(fn: SyntaxNode, i: number, sem: RouterSem) {
    const sems: (RouterSem | undefined)[] = [];
    sems[i] = sem;
    this.pass(fn, sems, []);
  }

  /** `fn(args)`: routers flow into the parameters, together with the strings of the same call. */
  private pass(fn: SyntaxNode, sems: (RouterSem | undefined)[], args: SyntaxNode[], loop: Env = NO_ENV, depth = 0) {
    const e = this.f.unwrap(fn);
    const send = (kind: "P" | "C", scope: string, strings: Map<number, string> | undefined, values: SyntaxNode[], weak = false, note?: string) => {
      const env = new Map(loop);
      for (const [i, name] of strings ?? []) if (values[i]) env.set(paramKey(scope, name), bind(this.path(values[i]), loop));
      if (strings?.size && kind === "P") this.proj.params.add(scope, env);
      sems.forEach((sem, i) => {
        if (sem) this.flowTo(`${kind}:${scope}#${i}`, note ? { ...sem, prefix: { ...sem.prefix, notes: [...sem.prefix.notes, note] } } : sem, weak, env);
      });
    };
    if (depth > 4) return;
    if (e.type === "func_literal") return send("P", this.funcKey(e), stringParams(e), args);
    if (e.type === "call_expression") {
      // `Routes("/x")(r)`: the strings are those of the inner call, which is recorded on its own
      const c = this.f.call(e);
      const callee = e.childForFieldName("function");
      if (sems.some(Boolean)) for (const d of callee ? this.funcsOf(callee).funcs : []) send("C", d.key, d.strings, c?.args ?? []);
      return;
    }
    const root = e.type === "selector_expression" ? e.childForFieldName("operand") : e;
    const d = root?.type === "identifier" ? this.localDecl(root.text, root) : undefined;
    const elements = d?.range?.index === 1 ? this.rangeElements(d) : undefined;
    if (elements) {
      // `for _, reg := range registrars { reg(api) }`, `e.register(g)`, `module.Attach(api)`
      const name = e.type === "selector_expression" ? (e.childForFieldName("field")?.text ?? "") : undefined;
      const targets = elements.map((el) => {
        if (name === undefined) return { fn: el.node, env: el.env };
        const own = el.field(name);
        const t = own ? undefined : this.typeOf(el.node);
        const m = t && this.proj.method(t, name);
        return own || m ? { fn: own, method: m, env: el.env } : undefined;
      });
      if (targets.every((t) => t !== undefined)) {
        for (const t of targets) {
          const env = new Map([...loop, ...t.env]);
          if (t.fn) this.pass(t.fn, sems, args, env, depth + 1);
          else if ("method" in t && t.method) this.passMethod(t.method, sems, args, env);
        }
        return;
      }
    }
    if (e.type === "identifier" && this.isDeclared(e.text, e)) {
      const lit = this.f.constNode(e.text);
      if (lit?.type === "func_literal") send("P", this.funcKey(lit), stringParams(lit), args);
      return;
    }
    const routers = sems.some(Boolean);
    const { funcs, weak } = this.funcsOf(e, routers ? (d) => sems.every((sem, i) => !sem || !!routerType(d.params[i]?.module, d.params[i]?.name ?? "")) : undefined);
    for (const d of funcs) send("P", d.key, d.strings, args, weak, weak ? `call to ${e.text.slice(0, 40)} matched by method name` : undefined);
  }

  /** `module.Attach(api, "/x")` on a loop element of known type. */
  private passMethod(m: GoFunc, sems: (RouterSem | undefined)[], args: SyntaxNode[], loop: Env) {
    const env = new Map(loop);
    for (const [i, name] of m.strings ?? []) if (args[i]) env.set(paramKey(m.key, name), bind(this.path(args[i]), loop));
    if (m.strings?.size) this.proj.params.add(m.key, env);
    sems.forEach((sem, i) => sem && this.flowTo(`P:${m.key}#${i}`, sem, false, env));
  }

  /**
   * Router behind an http.Handler expression: the router itself, a function of the scan returning one,
   * `http.StripPrefix("/p", h)` (-> strip) or a middleware / adapter call around one (`logging(mux)`, `gin.WrapH(mux)`).
   */
  private handlerTarget(expr: SyntaxNode, depth = 0): { origin: string; sem?: RouterSem; strip?: Resolved } | undefined {
    const e = this.f.unwrap(expr);
    const sem = this.routerOf(e);
    if (sem) return { origin: sem.origin, sem };
    if (depth > 4) return undefined;
    // a struct whose ServeHTTP hands over to a router
    const t = this.proj.servers.size ? this.typeOf(e) : undefined;
    const serve = t && this.proj.method(t, "ServeHTTP");
    if (serve && this.proj.servers.has(serve.key)) return { origin: `S:${serve.key}` };
    if (e.type === "identifier") {
      // `api := http.StripPrefix("/api", mux)`
      const value = this.localDecl(e.text, e)?.value;
      return value ? this.handlerTarget(value, depth + 1) : undefined;
    }
    if (e.type !== "call_expression") return undefined;
    const c = this.f.call(e);
    const fn = e.childForFieldName("function");
    if (!c || !fn) return undefined;
    if (c.chain?.path.length === 1 && c.chain.path[0] === "StripPrefix" && this.lookupImport(c.chain.root, e) === NETHTTP && c.args[1]) {
      const t = this.handlerTarget(c.args[1], depth + 1);
      return t ? { ...t, strip: this.path(c.args[0]) } : undefined;
    }
    const { funcs } = this.funcsOf(fn);
    const res = funcs[0]?.result;
    if (funcs.length && !(res?.module === NETHTTP && res.name === "Handler")) return undefined;
    for (const a of c.args) {
      const t = this.handlerTarget(a, depth + 1);
      if (t) return t;
    }
    return funcs.length ? { origin: `R:${funcs[0].key}` } : undefined;
  }

  /**
   * `parent.Handle(pattern, h)` where `h` is a router: records the mount and returns true (the pattern is not
   * an endpoint then). Handlers see the full URL path, so only StripPrefix adds a prefix; a ServeMux that was
   * itself mounted through StripPrefix passes the stripped path on.
   */
  private mounted(parent: RouterSem | undefined, handler: SyntaxNode): boolean {
    const t = this.handlerTarget(handler);
    if (!t) return false;
    if (this.recording) {
      const from = parent?.fw === "nethttp" ? parent.origin : ABSOLUTE;
      if (t.strip || from !== ABSOLUTE) this.proj.mount(t.origin, from, t.strip ?? emptyResolved());
    }
    return !!t.sem || this.proj.hasFlow(t.origin);
  }

  // ---------------------------------------------------------------- calls

  private onCall(n: SyntaxNode) {
    const f = this.f;
    const c = f.call(n);
    if (!c) return;
    if (this.recording) this.recordCall(n, c.args);
    const target = n.childForFieldName("function");
    if (target?.type === "selector_expression") {
      const operand = target.childForFieldName("operand");
      const router = operand ? this.routerOf(operand) : undefined;
      if (router) this.onRouterCall(router, target.childForFieldName("field")?.text ?? "", c.args, n);
    }
    if (!c.chain) return;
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
    if (!entry) return;
    const gormBinding = isGorm(entry.fact.module) && entry.fact.origin !== "import" ? this.gormBinding(entry, path, n) : undefined;
    const kwargs: Record<string, ArgView> = c.kwargs.length ? kwargsRecord(f, c) : Object.create(null);
    // go-elasticsearch options: `es.Search(es.Search.WithIndex("products"))` -> named argument `index`
    if (isElastic(entry.fact.module)) {
      for (const a of c.args) {
        const o = f.call(f.unwrap(a));
        if (o?.chain?.path[o.chain.path.length - 1] === "WithIndex" && o.args[0] && !("index" in kwargs)) kwargs.index = f.view(o.args[0]);
      }
    }
    // `es.DeleteByQuery([]string{"orders"}, body)`; typed client: `es.DeleteByQuery("orders")`
    if (isElastic(entry.fact.module) && /^(?:Update|Delete)ByQuery$/.test(path[path.length - 1] ?? "") && c.args[0]) {
      const u = f.unwrap(c.args[0]);
      const index = u.type === "composite_literal" ? named(u.childForFieldName("body")).map(element)[0] : u;
      if (index) kwargs.index = f.view(index);
    }
    const call: LangCallFact = {
      root,
      binding: gormBinding ?? entry.fact,
      calleePath: path,
      args: c.args.map((a) => f.view(a)),
      ...(Object.keys(kwargs).length ? { kwargs } : {}),
      isNew: false,
      loc: f.loc(n),
    };
    this.facts.calls.push(call);
    this.semanticCall(entry, path, c.args, n);
  }

  private onRouterCall(router: RouterSem, method: string, args: SyntaxNode[], n: SyntaxNode) {
    const f = this.f;
    const last = args[args.length - 1];
    if ((router.fw === "chi" && (method === "Route" || method === "Group")) || (router.fw === "fiber" && method === "Route" && args.length > 1)) {
      const fn = method === "Route" ? args[1] : args[0];
      const sub = this.groupOf(router, method, args);
      if (!fn || !sub) return;
      const lit = f.unwrap(fn);
      if (lit.type !== "func_literal") {
        if (this.recording) this.passRouter(fn, 0, sub);
        return;
      }
      if (this.recording) this.passRouter(lit, 0, sub);
      const p = named(lit.childForFieldName("parameters")).find((x) => x.type === "parameter_declaration");
      const pn = p?.childForFieldName("name");
      if (pn) {
        const entry: Entry = { fact: { name: pn.text, module: this.routerModule(router.fw), importedName: "Router", ctorName: "Router", ctorArgs: [], origin: "inject" }, sem: sub };
        const own = this.writes.get(pn.text)?.find((w) => w.node.id === lit.id);
        if (own) own.entry = entry;
        this.setScoped(lit, pn.text, lit.startIndex, entry);
      }
      return;
    }
    if (router.fw === "chi" && method === "Mount" && args[1]) {
      const t = this.recording ? this.handlerTarget(args[1]) : undefined;
      // chi routes below a mount on the remaining path; any other handler still sees the full one
      if (t?.strip) this.proj.mount(t.origin, ABSOLUTE, t.strip);
      else if (t) this.proj.mount(t.origin, router.origin, joinPrefix(router.prefix, this.path(args[0])), "chi");
      return;
    }
    if (router.fw === "fiber" && (method === "Mount" || method === "Use")) {
      // v2 `app.Mount("/x", sub)`, v3 `app.Use("/x", sub)`
      const sub = this.recording && last ? this.routerOf(last) : undefined;
      if (sub?.fw === "fiber") this.proj.mount(sub.origin, router.origin, args.length > 1 ? joinPrefix(router.prefix, this.path(args[0])) : router.prefix);
      return;
    }
    if (router.fw === "mux") {
      if ((method === "Handler" || method === "HandlerFunc") && args[0]) {
        if (this.mounted(router, args[0]) || !router.route?.path) return;
        for (const v of router.route.verbs.length ? [...new Set(router.route.verbs)] : ["ANY"]) this.route(router, v, undefined, n);
        return;
      }
      // r.HandleFunc|Handle(p, h)[.Methods(m...)] — one route per method, ANY without .Methods
      if ((method !== "HandleFunc" && method !== "Handle") || !args[0]) return;
      if (method === "Handle" && args[1] && this.mounted(router, args[1])) return;
      const sel = n.parent;
      const outer = sel?.type === "selector_expression" && sel.childForFieldName("field")?.text === "Methods" ? sel.parent : null;
      const margs = outer?.type === "call_expression" ? (f.call(outer)?.args ?? []) : [];
      const verbs = margs.map((a) => this.httpMethod(a) ?? UNKNOWN_VERB);
      for (const v of verbs.length ? [...new Set(verbs)] : ["ANY"]) this.route(router, v, args[0], n);
      return;
    }
    let verbs = ROUTE_VERBS[router.fw][method] ? [ROUTE_VERBS[router.fw][method]] : undefined;
    let pathArg: SyntaxNode | undefined = args[0];
    if (!verbs) {
      const explicit = (router.fw === "gin" && (method === "Handle" || method === "Match")) || (router.fw === "chi" && (method === "Method" || method === "MethodFunc")) || (router.fw === "echo" && (method === "Add" || method === "Match")) || (router.fw === "fiber" && method === "Add");
      if (!explicit || !args[0]) return;
      const u = f.unwrap(args[0]);
      const list = u.type === "composite_literal" ? named(u.childForFieldName("body")) : [args[0]];
      verbs = [...new Set(list.map((m) => this.httpMethod(m) ?? UNKNOWN_VERB))];
      pathArg = args[1];
    }
    if (router.fixed) {
      for (const v of verbs) this.route(router, v, undefined, n);
      return;
    }
    if (!pathArg) return;
    if (args.length > 1 && last && this.mounted(router, last)) return;
    for (const v of verbs) this.route(router, v, pathArg, n);
  }

  private routerModule(fw: Framework): string {
    for (const m of this.imports.values()) if (routerFactory(m, "New") === fw || routerFactory(m, "NewRouter") === fw) return m;
    return ROUTER_MODULE[fw];
  }

  /** One route per absolute prefix of the router (`pathArg` undefined: the router's own path). */
  private route(router: RouterSem, verb: string, pathArg: SyntaxNode | undefined, n: SyntaxNode) {
    if (this.recording) return;
    const f = this.f;
    const path = pathArg ? this.path(pathArg) : emptyResolved();
    const exprText = pathArg?.text ?? "";
    const seen = new Set<string>();
    const capped = new Set<string>();
    for (const alt of this.proj.solve(router.origin)) {
      if (alt.capped) {
        capped.add(alt.capped);
        continue;
      }
      const env = alt.env ?? NO_ENV;
      const own = joinPrefix(alt.prefix, bind(router.prefix, env));
      const tail = bind(path, env);
      // what the callers of this router do not settle: every known call of the function
      const expanded = this.proj.params.expand({ text: own.text + SPLIT + tail.text, notes: [...own.notes, ...tail.notes], problems: [...own.problems, ...tail.problems], evidence: [...(own.evidence ?? []), ...(tail.evidence ?? [])] });
      if (expanded.capped) capped.add(expanded.capped);
      for (const x of expanded.paths) {
        const at = x.text.indexOf(SPLIT);
        let method = verb === UNKNOWN_VERB ? "ANY" : verb;
        let rest = x.text.slice(at + 1);
        if (router.fw === "nethttp") {
          // Go 1.22 patterns: "[METHOD ][HOST]/path"
          const m = /^\s*([A-Z]+)\s+(.*)$/.exec(rest);
          method = m ? m[1] : "ANY";
          if (m) rest = m[2];
          if (!rest.startsWith("/") && !rest.startsWith("${") && rest.includes("/")) rest = rest.slice(rest.indexOf("/"));
        }
        const full = { ...x, text: joinPrefix({ ...emptyResolved(), text: x.text.slice(0, at) }, { ...emptyResolved(), text: rest }).text };
        if (router.fw === "fiber") full.text = fiberPath(full.text);
        const t = toHttpTarget(full, exprText, true);
        const reasons = [...t.reasons];
        let confidence = t.confidence;
        if (t.path !== null && (alt.unknown || full.problems.length)) {
          reasons.push(...(alt.unknown ? [alt.unknown] : []), ...full.problems);
          if (confidence === "exact") confidence = "inferred";
        }
        if (verb === UNKNOWN_VERB && t.path !== null) {
          reasons.push("HTTP method not statically resolvable");
          if (confidence === "exact") confidence = "inferred";
        }
        const id = `${method} ${t.path} ${confidence}`;
        if (seen.has(id)) continue;
        seen.add(id);
        const fact: RouteFact = {
          method,
          path: t.path,
          confidence,
          loc: f.loc(n),
          framework: router.fw === "nethttp" ? "net/http" : router.fw,
          ...(reasons.length ? { reason: [...new Set(reasons)].join("; ") } : {}),
          ...(full.evidence?.length ? { evidence: [...full.evidence] } : {}),
        };
        if (t.path === null) fact.reason = `server route path not resolvable (${router.fw}): ${exprText.slice(0, 60)}`;
        this.facts.routes.push(fact);
      }
    }
    for (const reason of capped) this.facts.routes.push({ method: router.fw === "nethttp" || verb === UNKNOWN_VERB ? "ANY" : verb, path: null, confidence: "dynamic", reason, loc: f.loc(n), framework: router.fw === "nethttp" ? "net/http" : router.fw });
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
        if (last === "Handle" && args[1] && this.mounted(undefined, args[1])) return;
        this.route({ kind: "router", fw: "nethttp", origin: ABSOLUTE, prefix: emptyResolved() }, "*", args[0], n);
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
  private topicList(node: SyntaxNode, n: SyntaxNode, dir: "producers" | "consumers", framework: string, system = "kafka") {
    const f = this.f;
    let u = f.unwrap(node);
    if (u.type === "identifier") {
      const init = f.constNode(u.text);
      if (init) u = f.unwrap(init);
    }
    if (u.type === "composite_literal" && u.childForFieldName("type")?.type === "slice_type") {
      const els = named(u.childForFieldName("body")).filter((x) => x.type === "literal_element");
      if (els.length) {
        for (const el of els) this.message(dir, el, n, framework, system);
        return;
      }
    }
    this.message(dir, node.type === "composite_literal" ? null : node, n, framework, system);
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
