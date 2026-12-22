import type { Confidence, SourceLocation } from "../../core/types.js";
import type { Resolved } from "../ts-shared.js";
import type { ExtractContext } from "../types.js";
import type { LanguageId } from "./ids.js";

/**
 * Language-neutral fact IR (Phase 3, M1). Re-exported from ./index.ts — language extractors should
 * import TYPES from "./index.js" and VALUES (registerLanguage, helpers) from "./registry.js" and
 * "./sitter.js" (never values from index.js: that would create an import cycle).
 */

// ------------------------------------------------------------------ ArgView

/**
 * Language-neutral view of an argument expression, consumed by the YAML rule matcher
 * (src/rules/matcher.ts). Implementations: the ts-morph adapter (src/extractors/ts-facts.ts,
 * byte-identical to the Phase 2 matcher) and the tree-sitter adapter (./sitter.ts).
 */
export interface ArgView {
  /** Source text as written (used in diagnostics, truncated by the caller). */
  readonly text: string;
  /** Source text with wrappers stripped (parentheses, casts, `as`, non-null). */
  readonly bareText: string;
  /**
   * True unless the expression is obviously not a string: object/dict/map/array/list literal,
   * lambda/function, constructor call (`new X()`, `X{...}`), number, boolean, null/None/nil, regex.
   */
  isStringLike(): boolean;
  /**
   * Resolve to a (possibly templated) string with Phase 2 semantics (see ts-shared.ts `Resolved`):
   * unresolvable sub-expressions become `${name}` placeholders + `problems`; const/env/config
   * resolution adds `notes`; config/IaC hits add `evidence` (`relFile:line`).
   */
  resolveString(ctx: ExtractContext): Resolved;
  /** Env var name when the (unwrapped) expression is a direct env read (`process.env.X`, `os.getenv("X")`, ...). */
  envName(): string | undefined;
  /**
   * Object-literal-like property read (`{Bucket: x}`, Python dict `{"Bucket": x}`, Go `T{Bucket: x}`,
   * C# `new T { Bucket = x }`), following a same-file constant when the expression is an identifier.
   * - ArgView    the property value
   * - undefined  the object has no such property (=> capture *absent*)
   * - "spread"   no such property but a spread/splat may provide it (=> capture *dynamic*)
   * - "opaque"   the expression is not a readable object (=> capture *dynamic*)
   */
  prop(name: string): ArgView | undefined | "spread" | "opaque";
  /**
   * Constructor-call view: `new X(a, b)` (TS/Java/C#), `X{...}` / `&X{...}` (Go composite literal,
   * args = [the literal]), capitalised calls `X(a)` (Python/Kotlin). `name` = last segment of the
   * constructed type. When a call has keyword/named arguments but no positional ones, `args[0]` is an
   * object view over those keyword arguments (so `arg0.Bucket` reads `X(Bucket="b")`).
   */
  asNew(): { name: string; args: ArgView[] } | undefined;
  /**
   * Keyword / named argument of a call-like expression (Python `f(a=1)`, C# `F(a: 1)`, Kotlin
   * `f(a = 1)`); undefined for anything else (always undefined in TS).
   */
  keyword(name: string): ArgView | undefined;
}

// ------------------------------------------------------------------ rule-matcher facts

export interface LangImportFact {
  /** Module / package as written: `boto3`, `github.com/segmentio/kafka-go`, `org.springframework.kafka.core`, `Confluent.Kafka`. */
  module: string;
  kind: "default" | "named" | "namespace" | "require" | "side-effect" | "dynamic";
  /** Local name introduced (Python `as` alias, Go package alias, Java simple class name, C# alias). */
  local?: string;
  /** "default" | "*" | the imported symbol (e.g. `KafkaTemplate` for `import org...KafkaTemplate`). */
  importedName: string;
  loc: SourceLocation;
}

export interface LangBindingFact {
  /** Local name, or `self.x` / `this.x` for fields. */
  name: string;
  /** Module the binding ultimately comes from (matched against rule `importPrefix`). */
  module: string;
  importedName: string;
  /** Class / factory used to create it (`Producer`, `client`, `NewWriter`, `KafkaTemplate`) — matched by rule `constructor`. */
  ctorName?: string;
  /** Positional arguments of the creating constructor/factory call (empty for plain imports). */
  ctorArgs: ArgView[];
  /** Keyword/named arguments of the creating call (Python kwargs, C#/Kotlin named args). */
  ctorKwargs?: Record<string, ArgView>;
  /**
   * "class" (round 4): a model class declared as extending a bound import (`class User extends Model`,
   * Python `class Order(models.Model)`); `ctorName` = the base's simple name. See rules/schema.ts
   * "Model-class bindings".
   */
  origin: "import" | "new" | "factory" | "derived" | "alias" | "inject" | "class";
  /** Round 4, model classes: declared class name (set on the class binding and bindings derived from it). */
  className?: string;
  /** Round 4, model classes: table options declared on the class (`tableName`, `db_table`, `__tablename__`). */
  classProps?: Record<string, ArgView>;
}

export interface LangCreationFact {
  module: string;
  importedName: string;
  ctorName?: string;
  args: ArgView[];
  kwargs?: Record<string, ArgView>;
  isNew: boolean;
  loc: SourceLocation;
  binding?: LangBindingFact;
}

export interface LangCallFact {
  /** Root identifier as written (`s3`, `self.producer`, `this.kafkaTemplate`). */
  root: string;
  binding: LangBindingFact;
  /** Member chain after the root through intermediate calls: `a.b().c()` -> ["b","c"]. */
  calleePath: string[];
  /** Positional arguments (keyword/named arguments excluded, see `kwargs`). */
  args: ArgView[];
  kwargs?: Record<string, ArgView>;
  isNew: boolean;
  loc: SourceLocation;
}

/** The part of a file's facts the rule matcher consumes (TS facts are adapted to this shape too). */
export interface MatchFileFacts {
  rel: string;
  service: string;
  language: LanguageId;
  imports: LangImportFact[];
  creations: LangCreationFact[];
  calls: LangCallFact[];
}

// ------------------------------------------------------------------ semantic facts (-> factsToGraph)

interface SemanticBase {
  loc: SourceLocation;
  /** Framework / library that produced the fact, e.g. "fastapi", "gin", "spring", "aspnet". Diagnostic only. */
  framework: string;
  /** `exact` = literal; `inferred` = via const/env/config or templated path params; `dynamic` = unresolvable. */
  confidence: Confidence;
  /** Human-readable ambiguity reason (becomes edge.ambiguityReason when confidence != exact). */
  reason?: string;
  /** Config/IaC evidence `relFile:line` (from Resolved.evidence) -> edge.resolvedFrom. */
  evidence?: string[];
}

/**
 * Server route. `path` is the FULL path as declared, prefixes already joined (Flask blueprint
 * url_prefix, FastAPI APIRouter prefix / include_router, Spring class-level @RequestMapping, ASP.NET
 * [Route] + MapGroup). Framework template syntax is fine (`<int:id>`, `{id:int}`, `:id`, `{id}`):
 * factsToGraph applies normalizeRouteTemplate() + normalizePath(). `null` => not resolvable
 * (reported as unresolved, no node). `method` is any case; unknown/"*" => ANY.
 */
export interface RouteFact extends SemanticBase {
  method: string;
  path: string | null;
  /** Optional handler name (Rails `UsersController#index`) -> route node `meta.handler`. */
  handler?: string;
}

/**
 * HTTP client call. `path` is the request path (an absolute URL is fine — the origin is stripped);
 * leading unresolvable base-URL placeholders should be dropped by the extractor — use toHttpTarget()
 * from ./semantic.ts to get the exact Phase 2 ts-http semantics (path, confidence, reasons) from a
 * Resolved. `null` => dynamic sink `http:ANY:<dynamic>`. `method` "ANY" demotes exact -> inferred.
 */
export interface HttpCallFact extends SemanticBase {
  method: string;
  path: string | null;
}

/**
 * Message producer / consumer. `system` selects the id scheme: "kafka" -> `kafka:<topic>`; anything
 * else -> `queue:<system>:<topic>` (celery task name, sqs queue name, masstransit message type...).
 * `topic: null` => dynamic sink (`kafka:<dynamic>` / `queue:<system>:<dynamic>`).
 */
export interface ProducerFact extends SemanticBase {
  system: "kafka" | "celery" | "sqs" | "sns" | "rabbitmq" | "masstransit" | "pubsub" | "servicebus" | (string & {});
  topic: string | null;
}
export type ConsumerFact = ProducerFact;

/**
 * RPC served by this file. gRPC (default): `service` is the fully-qualified `pkg.Service`, `method` the rpc name.
 * `protocol: "mcp"`: `service` is the MCP server name, `method` the tool name -> `mcp:<service>/<method>`; a tool
 * name that cannot be resolved is `"<dynamic>"` with confidence dynamic and a `reason`.
 */
export interface RpcServerFact {
  protocol?: "grpc" | "mcp";
  /** Default exact. */
  confidence?: Confidence;
  reason?: string;
  service: string;
  method: string;
  loc: SourceLocation;
  framework: string;
}

/** gRPC client call; null service/method => dynamic sink `grpc:<dynamic>`. */
export interface RpcCallFact extends SemanticBase {
  /**
   * `"mcp"`: an MCP client calling the tool `method` (null = not resolvable, with a `reason`). `service` is null: the
   * call does not name its server, so ts-mcp links it against the tools of every language, not factsToGraph.
   */
  protocol?: "grpc" | "mcp";
  service: string | null;
  method: string | null;
}

/** Everything one language extractor reports for one file. Arrays in document order. */
export interface LangFileFacts extends MatchFileFacts {
  /** Absolute path. */
  file: string;
  bindings: LangBindingFact[];
  routes: RouteFact[];
  httpCalls: HttpCallFact[];
  producers: ProducerFact[];
  consumers: ConsumerFact[];
  rpcServers: RpcServerFact[];
  rpcCalls: RpcCallFact[];
}

// ------------------------------------------------------------------ extractor interface

export interface LanguageExtractInput {
  /** tree-sitter tree of the file (parsed with `grammar`). */
  tree: import("web-tree-sitter").Tree;
  source: string;
  /** Absolute path. */
  abs: string;
  /** Posix path relative to the scan root (SourceLocation.file). */
  rel: string;
  /** ctx.serviceOf(abs). */
  service: string;
  ctx: ExtractContext;
  /** The file's language (lets one extractor serve several ids, e.g. java + kotlin). */
  language: Exclude<LanguageId, "ts">;
  /** Shared tree-sitter helpers bound to this file (loc/view/resolve/call/chain/...); see ./sitter.ts. */
  file: import("./sitter.js").SitterFile;
}

/**
 * A tree-sitter language fact extractor. Contract for implementers (python.ts, go.ts, jvm.ts, dotnet.ts):
 *
 * 1. Register at module top level: `registerLanguage({ id, extensions, grammar, extractFile })` imported
 *    from "./registry.js". The registry lazily `import()`s the built-in module for a language
 *    (py -> ./python.js, go -> ./go.js, java/kotlin -> ./jvm.js, cs -> ./dotnet.js) only when the scan
 *    contains files of that language, so no central import list needs editing. jvm.ts registers TWO
 *    extractors (id "java", grammar "java" and id "kotlin", grammar "kotlin").
 * 2. `extractFile` is synchronous, deterministic, never throws on odd input (the registry catches and
 *    reports errors as unresolved entries), and returns facts in document order:
 *    - imports/bindings/creations/calls: generic SDK usage for the YAML rule packs (pack-level
 *      `languages: [py]` etc.). `module` must be what rule `importPrefix` matches (Python dotted module
 *      `boto3` / `confluent_kafka`, Go import path, Java/Kotlin package or FQCN, C# namespace).
 *      Use `collectCallFacts(file, lookup)` from ./sitter.ts for calls; `args` are positional ArgViews
 *      (`file.view(node)`), keyword/named args go to `kwargs` (rules capture them with `kwarg:<name>`).
 *    - routes/httpCalls/producers/consumers/rpcServers/rpcCalls: framework semantics; factsToGraph()
 *      turns them into nodes/edges with the exact Phase 2 shapes. Build values with `file.resolve(node)`
 *      and `toHttpTarget()` (./semantic.ts) so confidence/reasons match the TS extractors.
 *    - every `loc` comes from `file.loc(node)`.
 *    - `file`/`rel`/`service`/`language` copied from the input.
 */
export interface LanguageFactExtractor {
  id: Exclude<LanguageId, "ts">;
  /** File extensions including the dot, e.g. [".py"]. Informational; detection uses languageOfFile(). */
  extensions: string[];
  /** tree-sitter-wasms grammar name: "python" | "go" | "java" | "kotlin" | "c_sharp". */
  grammar: string;
  /** Optional per-file resolution hooks passed to the SitterFile. */
  hooks?: import("./sitter.js").SitterHooks;
  extractFile(input: LanguageExtractInput): LangFileFacts;
}
