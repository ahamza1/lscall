import {
  attributes,
  baseTypes,
  creationOf,
  distinctVerbs,
  CLASS_TYPES,
  csChain,
  emptyRes,
  enclosing,
  lastSeg,
  mergeRes,
  methodName,
  SCOPE_TYPES,
  TextView,
  typeRef,
  UNKNOWN_VERB,
  verbOf,
  type CsChain,
  type Resolved,
  type TypeRef,
  type Verb,
} from "./dotnet-ast.js";
import { NMS_TYPES, nmsDestination, nmsName } from "./dotnet-nms.js";
import { ConnectionIndex } from "./dotnet-connections.js";
import { ControllerIndex } from "./dotnet-controllers.js";
import { builderOrigin, callbackOf, ROUTE_SOURCE, RouteFlow, stringParamScope, type RoutePrefix } from "./dotnet-routes.js";
import { ADO, COMMAND_TYPE, SQL_METHOD, sqlCallText, SqlCommands } from "./dotnet-sql.js";
import { reachingWrites, type Write } from "./reaching.js";
import { registerLanguage } from "./registry.js";
import { paramKey, paramMarker, unknownParam } from "./route-params.js";
import { createParser, kwargsRecord, named, SitterFile, type CallInfo, type SitterHooks, type SyntaxNode } from "./sitter.js";
import { toHttpTarget } from "./semantic.js";
import { lookupProtoService } from "./proto-index.js";
import type { ExtractContext } from "../types.js";
import type {
  ArgView,
  ConsumerFact,
  HttpCallFact,
  LangBindingFact,
  LangCallFact,
  LangCreationFact,
  LangFileFacts,
  LangImportFact,
  ProducerFact,
  RouteFact,
} from "./index.js";

/**
 * Phase 3 (M3) — C# / .NET language extractor (tree-sitter grammar `c_sharp`).
 *
 * Generic facts (YAML rule packs, `rules/dotnet.yaml`, `languages: [cs]`):
 *   imports   `using A.B;` / `global using A.B;` / `using K = A.B;` (module = namespace as written).
 *   bindings  fields, properties, constructor/method/lambda parameters and locals, keyed by their TYPE:
 *             module = namespace of the type (well-known SDK table, fully qualified name, `using` alias,
 *             or the single non-System `using` of the file), ctorName = simple type name (or the
 *             constructed type for `new T()`, the builder for `new ConsumerBuilder<..>(c).Build()`).
 *             `var x = bound.M(...)` derives a binding (TS semantics); `sp.GetRequiredService<T>()` ->
 *             inject. Classes deriving from DbContext (anywhere in the scan) bind as
 *             module `Microsoft.EntityFrameworkCore`, ctorName `DbContext`.
 *   creations every `new T(...)` whose type has a module (args = positional args, or the object
 *             initializer when there are none — so `arg0.BucketName` reads `new T { BucketName = x }`).
 *   calls     invocations rooted at a binding / a static SDK type / an inline `new T(...)`.
 *   EF Core   synthetic DbSet calls: `db.LedgerEntries.Add(...)` -> binding module
 *             `Microsoft.EntityFrameworkCore`, ctorName `DbSet`, ctorArgs[0] = table name (see below);
 *             calleePath = [<DbSet property>, ...methods] (only the outermost call of a chain).
 *             Table name: `[Table("x")]` on the entity class (anywhere in the scan), else
 *             `modelBuilder.Entity<E>().ToTable("x")` / `IEntityTypeConfiguration<E>` ToTable, else the
 *             DbSet property name (EF convention => inferred); below the schema given there or by
 *             `HasDefaultSchema`. (The fact IR has no data facts, so table
 *             access goes through rules/dotnet.yaml `efcore-*` rules.)
 *
 * Semantic facts (factsToGraph):
 *   routes     ASP.NET Core controllers: class `[Route]` (+ `[controller]` = class name minus
 *              "Controller", LOWER-CASED; `[action]` = `[ActionName]` or method name minus "Async", lower-cased; `[area]`)
 *              joined with `[HttpGet|Post|Put|Delete|Patch|Head|Options("tpl")]` / `[AcceptVerbs]` / method
 *              `[Route]` (`/` or `~/` templates are absolute), inherited actions and partial classes included, below the
 *              groups `MapControllers()` is called on (dotnet-controllers.ts). Minimal APIs: `X.MapGet|MapPost|MapPut|MapDelete|
 *              MapPatch|Map|MapMethods(path, ...)` with `MapGroup("/p")` prefixes (variables, inline
 *              chains, nested groups). `{id:int}` / `{id?}` / `{**rest}` -> normalizeRouteTemplate.
 *   httpCalls  HttpClient Get/Post/Put/Patch/Delete(Async), *AsJsonAsync, GetFromJsonAsync, GetString/
 *              Stream/ByteArrayAsync, Send(Async)(new HttpRequestMessage(HttpMethod.X, url)); receiver
 *              typed HttpClient (field/param/local/`factory.CreateClient()`) or unbound with "http" in
 *              its name. BaseAddress: `client.BaseAddress = new Uri(e)`, `new HttpClient { BaseAddress }`,
 *              `AddHttpClient<T>(c => c.BaseAddress = ...)` (typed clients, scan-wide) and named clients
 *              (`AddHttpClient("n", ...)` + `CreateClient("n")`). Root-relative paths ignore the base path
 *              (it only adds resolvedFrom evidence); relative paths join it with System.Uri semantics.
 *              `Environment.GetEnvironmentVariable` / `IConfiguration["A:B"]` / `GetValue<T>("A:B")` /
 *              `GetConnectionString` resolve via ctx.config (env `A__B`) then the nearest appsettings.json.
 *   producers  Confluent.Kafka `Produce(Async)("t" | new TopicPartition("t", ..), ...)`; MassTransit
 *              `Publish<T>(..)` / `Publish(new T{..})` / `Send(..)` -> queue:masstransit:<T>.
 *   consumers  Confluent.Kafka `Subscribe("t" | new[]{..} | new List<string>{..} | const)`; MassTransit
 *              `class X : IConsumer<T>` -> queue:masstransit:<T>; `ReceiveEndpoint("q", ..)` ->
 *              queue:masstransit:<q> (inferred: a queue name, not a message type).
 *
 * Cross-file facts (one index per scan): string constants (`Topics.Orders`, inferred), `global using`
 * directives, and minimal-API prefixes that flow through
 * methods taking a route builder (dotnet-routes.ts), and connections returned by project classes
 * (dotnet-connections.ts). SQL command text and stored procedures: dotnet-sql.ts.
 * Apache.NMS: dotnet-nms.ts -> queue:jms:<name>.
 *
 * Known gaps (grammar tree-sitter-wasms 0.1.13): C# 12 primary constructors on classes and collection
 * expressions (`["a","b"]`) do not parse; conventional (non-attribute) MVC routing is not modelled;
 * a mapping method that returns its own inner group passes the caller's prefix on, not the group's; a
 * reassigned string parameter leaves its routes inferred; Carter module prefixes are not modelled;
 * types from SDKs not in the table need a fully-qualified name or a single non-System `using`.
 */

const EF = "Microsoft.EntityFrameworkCore";
const PARSER = await createParser("c_sharp");

// ------------------------------------------------------------------ type table

/** Well-known SDK types -> namespace. `needsUsing` types bind only when the namespace is imported. */
const KNOWN: Record<string, { ns: string; needsUsing?: boolean }> = {
  HttpClient: { ns: "System.Net.Http" },
  HttpRequestMessage: { ns: "System.Net.Http" },
  IHttpClientFactory: { ns: "System.Net.Http" },
  ProducerBuilder: { ns: "Confluent.Kafka" },
  ConsumerBuilder: { ns: "Confluent.Kafka" },
  AdminClientBuilder: { ns: "Confluent.Kafka" },
  IProducer: { ns: "Confluent.Kafka", needsUsing: true },
  IConsumer: { ns: "Confluent.Kafka", needsUsing: true },
  IPublishEndpoint: { ns: "MassTransit" },
  ISendEndpointProvider: { ns: "MassTransit" },
  ISendEndpoint: { ns: "MassTransit" },
  IBus: { ns: "MassTransit", needsUsing: true },
  IBusControl: { ns: "MassTransit" },
  ConsumeContext: { ns: "MassTransit" },
  AmazonS3Client: { ns: "Amazon.S3" },
  IAmazonS3: { ns: "Amazon.S3" },
  TransferUtility: { ns: "Amazon.S3.Transfer" },
  AmazonSQSClient: { ns: "Amazon.SQS" },
  IAmazonSQS: { ns: "Amazon.SQS" },
  AmazonSimpleNotificationServiceClient: { ns: "Amazon.SimpleNotificationService" },
  IAmazonSimpleNotificationService: { ns: "Amazon.SimpleNotificationService" },
  BlobServiceClient: { ns: "Azure.Storage.Blobs" },
  BlobContainerClient: { ns: "Azure.Storage.Blobs" },
  BlobClient: { ns: "Azure.Storage.Blobs", needsUsing: true },
  ServiceBusClient: { ns: "Azure.Messaging.ServiceBus" },
  ServiceBusSender: { ns: "Azure.Messaging.ServiceBus" },
  ServiceBusReceiver: { ns: "Azure.Messaging.ServiceBus" },
  ServiceBusProcessor: { ns: "Azure.Messaging.ServiceBus" },
  ConnectionMultiplexer: { ns: "StackExchange.Redis" },
  IConnectionMultiplexer: { ns: "StackExchange.Redis" },
  IServiceCollection: { ns: "Microsoft.Extensions.DependencyInjection" },
  IDatabase: { ns: "StackExchange.Redis", needsUsing: true },
  StripeClient: { ns: "Stripe" },
  SqlConnection: { ns: "Microsoft.Data.SqlClient" },
  SqlCommand: { ns: "Microsoft.Data.SqlClient" },
  NpgsqlConnection: { ns: "Npgsql" },
  NpgsqlCommand: { ns: "Npgsql" },
  NpgsqlDataSource: { ns: "Npgsql" },
  MySqlConnection: { ns: "MySqlConnector" },
  MySqlCommand: { ns: "MySqlConnector" },
  SqliteConnection: { ns: "Microsoft.Data.Sqlite" },
  SqliteCommand: { ns: "Microsoft.Data.Sqlite" },
  IDbConnection: { ns: "System.Data" },
  DbConnection: { ns: "System.Data.Common" },
  DbCommand: { ns: "System.Data.Common" },
  IDbCommand: { ns: "System.Data" },
  SqlDataAdapter: { ns: "Microsoft.Data.SqlClient" },
  DB2Connection: { ns: "IBM.Data.Db2" },
  DB2Command: { ns: "IBM.Data.Db2" },
  DB2DataAdapter: { ns: "IBM.Data.Db2" },
  OracleConnection: { ns: "Oracle.ManagedDataAccess.Client" },
  OracleCommand: { ns: "Oracle.ManagedDataAccess.Client" },
  OdbcConnection: { ns: "System.Data.Odbc" },
  OdbcCommand: { ns: "System.Data.Odbc" },
  OleDbConnection: { ns: "System.Data.OleDb" },
  OleDbCommand: { ns: "System.Data.OleDb" },
  // search and vector stores
  ElasticsearchClient: { ns: "Elastic.Clients.Elasticsearch" },
  ElasticClient: { ns: "Nest" },
  IElasticClient: { ns: "Nest" },
  // SaaS
  SendGridClient: { ns: "SendGrid" },
  ISendGridClient: { ns: "SendGrid" },
  ISlackApiClient: { ns: "SlackNet" },
  SlackApiClient: { ns: "SlackNet" },
  GitHubClient: { ns: "Octokit" },
  IGitHubClient: { ns: "Octokit" },
  DefaultAzureCredential: { ns: "Azure.Identity" },
  ManagedIdentityCredential: { ns: "Azure.Identity" },
  ClientSecretCredential: { ns: "Azure.Identity" },
  ClientCertificateCredential: { ns: "Azure.Identity" },
  WorkloadIdentityCredential: { ns: "Azure.Identity" },
  InteractiveBrowserCredential: { ns: "Azure.Identity" },
  OnBehalfOfCredential: { ns: "Azure.Identity" },
  WebApplication: { ns: "Microsoft.AspNetCore.Builder" },
  WebApplicationBuilder: { ns: "Microsoft.AspNetCore.Builder" },
  // LLM SDKs (AnthropicClient -> Anthropic.SDK when that community package is imported; OpenAI client types
  // -> Azure.AI.OpenAI when the file imports Azure.AI.OpenAI: see CsFile.moduleOf)
  AnthropicClient: { ns: "Anthropic" },
  IAnthropicClient: { ns: "Anthropic" },
  OpenAIClient: { ns: "OpenAI" },
  ChatClient: { ns: "OpenAI.Chat", needsUsing: true },
  EmbeddingClient: { ns: "OpenAI.Embeddings", needsUsing: true },
  ImageClient: { ns: "OpenAI.Images", needsUsing: true },
  AudioClient: { ns: "OpenAI.Audio", needsUsing: true },
  OpenAIResponseClient: { ns: "OpenAI.Responses" },
  AzureOpenAIClient: { ns: "Azure.AI.OpenAI" },
  AmazonBedrockRuntimeClient: { ns: "Amazon.BedrockRuntime" },
  IAmazonBedrockRuntime: { ns: "Amazon.BedrockRuntime" },
  // AWS
  AmazonLambdaClient: { ns: "Amazon.Lambda" },
  IAmazonLambda: { ns: "Amazon.Lambda" },
  AmazonDynamoDBClient: { ns: "Amazon.DynamoDBv2" },
  IAmazonDynamoDB: { ns: "Amazon.DynamoDBv2" },
  DynamoDBContext: { ns: "Amazon.DynamoDBv2.DataModel" },
  IDynamoDBContext: { ns: "Amazon.DynamoDBv2.DataModel" },
  Table: { ns: "Amazon.DynamoDBv2.DocumentModel", needsUsing: true },
  AmazonSecretsManagerClient: { ns: "Amazon.SecretsManager" },
  IAmazonSecretsManager: { ns: "Amazon.SecretsManager" },
  AmazonEventBridgeClient: { ns: "Amazon.EventBridge" },
  IAmazonEventBridge: { ns: "Amazon.EventBridge" },
  AmazonKinesisClient: { ns: "Amazon.Kinesis" },
  IAmazonKinesis: { ns: "Amazon.Kinesis" },
  AmazonKinesisFirehoseClient: { ns: "Amazon.KinesisFirehose" },
  IAmazonKinesisFirehose: { ns: "Amazon.KinesisFirehose" },
  // Azure Key Vault, GCP Pub/Sub
  SecretClient: { ns: "Azure.Security.KeyVault.Secrets", needsUsing: true },
  PublisherClient: { ns: "Google.Cloud.PubSub.V1" },
  SubscriberClient: { ns: "Google.Cloud.PubSub.V1" },
  PublisherServiceApiClient: { ns: "Google.Cloud.PubSub.V1" },
  SubscriberServiceApiClient: { ns: "Google.Cloud.PubSub.V1" },
  // RabbitMQ.Client (v6 IModel, v7 IChannel)
  ConnectionFactory: { ns: "RabbitMQ.Client", needsUsing: true },
  IConnectionFactory: { ns: "RabbitMQ.Client", needsUsing: true },
  IConnection: { ns: "RabbitMQ.Client", needsUsing: true },
  IModel: { ns: "RabbitMQ.Client", needsUsing: true },
  IChannel: { ns: "RabbitMQ.Client", needsUsing: true },
  // MongoDB.Driver (`db.GetCollection<T>("x")` -> ctorName IMongoCollection, ctorArgs = ["x"])
  MongoClient: { ns: "MongoDB.Driver" },
  IMongoClient: { ns: "MongoDB.Driver" },
  IMongoDatabase: { ns: "MongoDB.Driver" },
  IMongoCollection: { ns: "MongoDB.Driver" },
  // StackExchange.Redis pub/sub
  ISubscriber: { ns: "StackExchange.Redis", needsUsing: true },
  IDatabaseAsync: { ns: "StackExchange.Redis", needsUsing: true },
};

/** Namespaces that rules know under another name (the type lives in a sub-namespace or a meta package). */
const SAME_NS: Record<string, string> = {};

/** OpenAI .NET client types: bound to Azure.AI.OpenAI when the file imports that namespace. */
const OPENAI_TYPES = new Set(["OpenAIClient", "ChatClient", "EmbeddingClient", "ImageClient", "AudioClient", "OpenAIResponseClient"]);

/**
 * Call arguments given by name, in parameter order, per (namespace, method): named arguments are
 * folded back into positional `args` so rules can use argN / argLiteral for both call styles.
 */
const PARAM_ORDER: Record<string, Record<string, string[]>> = {
  "RabbitMQ.Client": {
    BasicPublish: ["exchange", "routingKey"],
    BasicPublishAsync: ["exchange", "routingKey"],
    BasicConsume: ["queue"],
    BasicConsumeAsync: ["queue"],
    BasicGet: ["queue"],
    BasicGetAsync: ["queue"],
  },
};

const DYNAMO_CONTEXT_METHODS = /^(?:Load|Save|Delete|Query|Scan|FromQuery|FromScan)(?:Async)?$/;

/** Result type of well-known factory/derivation methods (for semantic checks). */
const DERIVED_TYPE: Record<string, string> = {
  CreateClient: "HttpClient",
  GetDatabase: "IDatabase",
  CreateSender: "ServiceBusSender",
  CreateReceiver: "ServiceBusReceiver",
  CreateProcessor: "ServiceBusProcessor",
  GetBlobContainerClient: "BlobContainerClient",
  GetBlobClient: "BlobClient",
  GetSendEndpoint: "ISendEndpoint",
  CreateCommand: "DbCommand",
  CreateDbCommand: "DbCommand",
};

/** Methods returning a handle on a named resource: `db.GetCollection<T>("users")` -> constructor IMongoCollection, ctorArg0 "users". */
function handleOf(module: string | undefined, method: string): string | undefined {
  if (module?.startsWith("MongoDB.")) return method === "GetCollection" ? "IMongoCollection" : undefined;
  return undefined;
}

/** Name arguments of a handle: positional, or `Index(name: "docs")`; `Index(host: url)` has no name. */
const handleArgs = (c: CallInfo): SyntaxNode[] => (c.args.length ? c.args : c.kwargs.filter(([k]) => k === "name").map(([, v]) => v));

const HTTP_METHODS: Record<string, string> = {
  GetAsync: "GET", GetStringAsync: "GET", GetStreamAsync: "GET", GetByteArrayAsync: "GET", GetFromJsonAsync: "GET",
  PostAsync: "POST", PostAsJsonAsync: "POST",
  PutAsync: "PUT", PutAsJsonAsync: "PUT",
  PatchAsync: "PATCH", PatchAsJsonAsync: "PATCH",
  DeleteAsync: "DELETE", DeleteFromJsonAsync: "DELETE",
};
/** Calls that map the attribute-routed controllers of the application. */
const MAP_CONTROLLERS = /^Map(?:Controllers|ControllerRoute|DefaultControllerRoute|AreaControllerRoute)$/;
const MAP_METHODS: Record<string, string> = { MapGet: "GET", MapPost: "POST", MapPut: "PUT", MapDelete: "DELETE", MapPatch: "PATCH", Map: "ANY" };
// ------------------------------------------------------------------ IConfiguration resolution hook

function findAppSettings(ctx: ExtractContext, abs: string): string | undefined {
  const files = new Set(ctx.files);
  let dir = abs.replace(/[\\/][^\\/]*$/, "");
  for (let i = 0; i < 30; i++) {
    const cand = `${dir}/appsettings.json`;
    if (files.has(cand)) return cand;
    if (ctx.roots.some((r) => r.replace(/[\\/]+$/, "") === dir)) return undefined;
    const up = dir.replace(/[\\/][^\\/]*$/, "");
    if (up === dir || !up) return undefined;
    dir = up;
  }
  return undefined;
}

function configLookup(ctx: ExtractContext, abs: string, key: string): Resolved | undefined {
  for (const envName of [...new Set([key.replace(/:/g, "__"), key])]) {
    const hit = ctx.config?.lookup(envName, abs);
    if (hit) {
      const r = emptyRes(hit.value);
      r.evidence!.push(`${hit.file}:${hit.line}`);
      if (hit.kind === "env" || hit.kind === "compose") r.notes.push(`config ${key} from ${hit.file}`);
      return r;
    }
  }
  const settings = findAppSettings(ctx, abs);
  if (!settings) return undefined;
  let text: string;
  let json: unknown;
  try {
    text = ctx.readText(settings);
    json = JSON.parse(text.replace(/^\s*\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "").replace(/,(\s*[}\]])/g, "$1"));
  } catch {
    return undefined;
  }
  let cur: unknown = json;
  const segs = key.split(":");
  for (const s of segs) {
    if (!cur || typeof cur !== "object" || Array.isArray(cur)) return undefined;
    const k = Object.keys(cur).find((x) => x.toLowerCase() === s.toLowerCase());
    if (k === undefined) return undefined;
    cur = (cur as Record<string, unknown>)[k];
  }
  if (typeof cur !== "string" && typeof cur !== "number" && typeof cur !== "boolean") return undefined;
  const rel = ctx.relPath(settings);
  const idx = text.search(new RegExp(`"${segs[segs.length - 1].replace(/[^\w]/g, "\\$&")}"\\s*:`, "i"));
  const line = idx < 0 ? 1 : text.slice(0, idx).split("\n").length;
  const r = emptyRes(String(cur));
  r.notes.push(`config ${key} from ${rel}`);
  r.evidence!.push(`${rel}:${line}`);
  return r;
}

/** `config["A:B"]`, `builder.Configuration["A:B"]`, `cfg.GetValue<string>("A:B")`, `cfg.GetConnectionString("X")`, `cfg.GetSection("A")["B"]`. */
function configKey(file: SitterFile, n: SyntaxNode): string | undefined {
  const isCfg = (e: SyntaxNode | null) => !!e && /(?:^|\.)_?(?:config|configuration|cfg|Configuration|Config)$/i.test(e.text.replace(/\s+/g, ""));
  if (n.type === "element_access_expression") {
    const recv = n.childForFieldName("expression");
    const arg = named(n.childForFieldName("subscript")).find((a) => a.type === "argument");
    const k = arg ? file.stringLiteral(arg) : undefined;
    if (k === undefined || !recv) return undefined;
    if (isCfg(recv)) return k;
    const inner = recv.type === "invocation_expression" ? file.call(recv) : undefined;
    if (inner?.chain && inner.chain.path[inner.chain.path.length - 1] === "GetSection" && inner.args[0] && isCfg(recv.childForFieldName("function")?.childForFieldName("expression") ?? null)) {
      const sec = file.stringLiteral(inner.args[0]);
      return sec !== undefined ? `${sec}:${k}` : undefined;
    }
    return undefined;
  }
  if (n.type === "invocation_expression") {
    const fn = n.childForFieldName("function");
    if (fn?.type !== "member_access_expression" || !isCfg(fn.childForFieldName("expression"))) return undefined;
    const c = file.call(n);
    const m = c?.chain?.path[c.chain.path.length - 1];
    const k = c?.args[0] ? file.stringLiteral(c.args[0]) : undefined;
    if (k === undefined) return undefined;
    if (m === "GetValue") return k;
    if (m === "GetConnectionString") return `ConnectionStrings:${k}`;
  }
  return undefined;
}

/** Per-file scopes, for names the file-wide constant table cannot tell apart. */
const scopes = new WeakMap<SitterFile, CsFile>();

const HOOKS: SitterHooks = {
  resolve(file, node, depth) {
    const n = file.unwrap(node);
    if (n.type === "member_access_expression") {
      // `Topics.Orders` declared in another file
      const m = /(\w+)\.(\w+)$/.exec(n.text);
      if (!m || file.constNode(m[2])) return undefined;
      const v = indexCache.get(file.ctx)?.consts.get(`${m[1]}.${m[2]}`);
      return v ? { text: v.text, notes: [`const ${m[1]}.${m[2]}`], problems: [], evidence: [v.at] } : undefined;
    }
    if (n.type === "identifier") {
      const own = scopes.get(file);
      const param = own?.marking ? own.stringParam(n) : undefined;
      if (param) return param;
      // `var sql = ".."` in several methods: the declaration in scope, unless it is reassigned
      if (depth > 5 || file.constNode(n.text)) return undefined;
      const cs = scopes.get(file);
      const e = cs?.lookup(n.text, n);
      if (!e?.init || cs?.assigns.has(n.text) || (n.startIndex >= e.decl.startIndex && n.endIndex <= e.decl.endIndex)) return undefined;
      const r = file.resolve(e.init, depth + 1);
      return r.problems.length || !file.view(e.init).isStringLike() ? undefined : { ...r, notes: [...r.notes, `const ${n.text}`] };
    }
    if (n.type !== "element_access_expression" && n.type !== "invocation_expression") return undefined;
    const key = configKey(file, n);
    if (key === undefined) return undefined;
    const hit = configLookup(file.ctx, file.abs, key);
    if (hit) return hit;
    return { text: "${" + lastSeg(key.replace(/:/g, ".")) + "}", notes: [], problems: [`unresolved config key: ${key}`], evidence: [] };
  },
};

// ------------------------------------------------------------------ scan-wide index (EF Core, typed clients)

/** Schema of a table; `text` undefined when it is not statically known. */
interface SchemaName {
  text?: string;
  notes: string[];
}

interface TableName {
  name: string;
  schema?: SchemaName;
}

function schemaName(f: SitterFile, n: SyntaxNode): SchemaName {
  const r = f.resolve(n);
  return r.problems.length || r.text.includes("${") ? { notes: [`table schema not statically resolvable: ${n.text.slice(0, 60)}`] } : { text: r.text, notes: r.notes };
}

/** `ToTable("Inv", "sales")`, `ToTable("Inv", schema: "sales", ..)`, `ToTable("Inv", t => ..)`. */
function toTableName(f: SitterFile, c: CallInfo): TableName | undefined {
  const arg = (k: string) => c.kwargs.find(([x]) => x === k)?.[1];
  const nameArg = c.args[0] ?? arg("name");
  const name = nameArg && f.stringLiteral(nameArg);
  if (!name) return undefined;
  const second = arg("schema") ?? c.args[1];
  const schema = second && !/lambda|null_literal|anonymous/.test(f.unwrap(second).type) ? schemaName(f, second) : undefined;
  return { name, ...(schema ? { schema } : {}) };
}

interface CsIndex {
  /** Entity class -> [Table("x")]. */
  tableAttr: Map<string, TableName>;
  /** Entity class -> ToTable("x"). */
  toTable: Map<string, TableName>;
  /** DbContext class -> DbSet property -> entity class. */
  contexts: Map<string, Map<string, string>>;
  /** Typed / named HttpClient -> resolved BaseAddress. */
  typedBase: Map<string, Resolved>;
  namedBase: Map<string, Resolved>;
  /** DynamoDB object-persistence model class -> [DynamoDBTable("x")]. */
  dynamoTable: Map<string, string>;
  /** `Class.NAME` -> `const string` value; ambiguous names are left out. */
  consts: Map<string, { text: string; at: string }>;
  /** Service -> namespaces of its `global using` directives. */
  globalUsings: Map<string, string[]>;
  /** Class -> base type names. */
  bases: Map<string, string[]>;
  controllers: ControllerIndex;
  /** DbContext class -> HasDefaultSchema(..). */
  defaultSchema: Map<string, SchemaName>;
  routes: RouteFlow;
  connections: ConnectionIndex;
}

const LAMBDAS = new Set(["lambda_expression"]);
const FOREACH = new Set(["for_each_statement", "foreach_statement"]);
const ROUTE_BUILDER = /^(?:WebApplication|RouteGroupBuilder|IEndpointRouteBuilder)$/;

const indexCache = new WeakMap<ExtractContext, CsIndex>();

function uriArg(file: SitterFile, n: SyntaxNode): SyntaxNode {
  const u = file.unwrap(n);
  if (u.type === "object_creation_expression") {
    const c = file.call(u);
    if (c?.typeName === "Uri" && c.args[0]) return c.args[0];
  }
  return u;
}

/** `x.BaseAddress = <expr>` inside `scope` -> the address expression (Uri unwrapped). */
function baseAddressIn(file: SitterFile, scope: SyntaxNode): SyntaxNode | undefined {
  let found: SyntaxNode | undefined;
  file.walk((n) => {
    if (found) return false;
    if (n.type !== "assignment_expression") return;
    const l = n.childForFieldName("left");
    const r = n.childForFieldName("right");
    if (l && r && /(?:^|\.)BaseAddress$/.test(l.text.replace(/\s+/g, ""))) found = uriArg(file, r);
  }, scope);
  return found;
}

function buildIndex(ctx: ExtractContext): CsIndex {
  const idx: CsIndex = { tableAttr: new Map(), toTable: new Map(), contexts: new Map(), typedBase: new Map(), namedBase: new Map(), dynamoTable: new Map(), consts: new Map(), globalUsings: new Map(), bases: new Map(), controllers: new ControllerIndex(), defaultSchema: new Map(), routes: new RouteFlow(), connections: new ConnectionIndex() };
  indexCache.set(ctx, idx);
  const bases = idx.bases;
  const routeFiles: { cs: CsFile; service: string }[] = [];
  textIndex(ctx, idx);
  const dbSets = new Map<string, Map<string, string>>();
  const firstWins = <K, V>(m: Map<K, V>, k: K, v: V) => {
    if (!m.has(k)) m.set(k, v);
  };
  for (const abs of ctx.files) {
    if (!/\.cs$/.test(abs)) continue;
    let source: string;
    try {
      source = ctx.readText(abs);
    } catch {
      continue;
    }
    if (!/\bTable\b|ToTable|DbSet|DbContext|AddHttpClient|DynamoDBTable|HasDefaultSchema|\[Route\b|\[Http[A-Z]|AcceptVerbs|Controller(?:Base)?\b|\bpartial\s+(?:class|record)\s+\w+[^{;]*:/.test(source) && !ROUTE_SOURCE.test(source)) continue;
    const tree = PARSER.parse(source);
    if (!tree) continue;
    const forRoutes = ROUTE_SOURCE.test(source);
    try {
      const file = new SitterFile(ctx, abs, ctx.relPath(abs), source, "cs", tree, HOOKS);
      if (forRoutes) {
        const cs = new CsFile(file, idx);
        cs.declare();
        routeFiles.push({ cs, service: ctx.serviceOf(abs) });
      }
      file.walk((n) => {
        if (CLASS_TYPES.has(n.type)) {
          const name = n.childForFieldName("name")?.text;
          if (!name) return;
          const bt = baseTypes(n);
          idx.controllers.collect(file, n, ctx.serviceOf(abs));
          bases.set(name, [...(bases.get(name) ?? []), ...bt.map((b) => b.name)]);
          for (const a of attributes(n)) {
            if (a.name === "DynamoDBTable") {
              const dv = a.args[0] ? file.stringLiteral(a.args[0]) : undefined;
              if (dv) firstWins(idx.dynamoTable, name, dv);
              continue;
            }
            if (a.name !== "Table") continue;
            const v = a.args[0] ?? a.namedArgs.get("Name");
            const t = v ? file.stringLiteral(v) : undefined;
            const schema = a.namedArgs.get("Schema");
            if (t) firstWins(idx.tableAttr, name, { name: t, ...(schema ? { schema: schemaName(file, schema) } : {}) });
          }
          // IEntityTypeConfiguration<E> { builder.ToTable("x") }
          const etc = bt.find((b) => b.name === "IEntityTypeConfiguration" && b.typeArgs.length === 1);
          if (etc) {
            const ent = typeRef(etc.typeArgs[0])?.name;
            for (const inv of file.nodesOfType("invocation_expression", n)) {
              const c = file.call(inv);
              if (ent && c?.chain?.path[c.chain.path.length - 1] === "ToTable") {
                const t = toTableName(file, c);
                if (t) firstWins(idx.toTable, ent, t);
              }
            }
          }
          const body = n.childForFieldName("body");
          for (const m of named(body)) {
            if (m.type !== "property_declaration") continue;
            const t = typeRef(m.childForFieldName("type"));
            const pn = m.childForFieldName("name")?.text;
            if (t?.name === "DbSet" && t.typeArgs.length === 1 && pn) {
              const ent = typeRef(t.typeArgs[0])?.name;
              if (ent) {
                const mm = dbSets.get(name) ?? new Map<string, string>();
                firstWins(mm, pn, ent);
                dbSets.set(name, mm);
              }
            }
          }
          return;
        }
        if (n.type !== "invocation_expression") return;
        const fn = n.childForFieldName("function");
        const nameNode = fn?.type === "member_access_expression" ? fn.childForFieldName("name") : fn;
        if (!nameNode) return;
        const mname = nameNode.type === "generic_name" ? (named(nameNode)[0]?.text ?? "") : nameNode.text;
        const c = file.call(n);
        if (!c) return;
        if (mname === "HasDefaultSchema" && c.args[0]) {
          const cls = enclosing(n, CLASS_TYPES)?.childForFieldName("name")?.text;
          if (cls) firstWins(idx.defaultSchema, cls, schemaName(file, c.args[0]));
        }
        // modelBuilder.Entity<E>().ToTable("x"), modelBuilder.Entity<E>(e => e.ToTable("x"))
        if (mname === "ToTable" && fn?.type === "member_access_expression") {
          const recv = file.unwrap(fn.childForFieldName("expression")!);
          let entity = recv.type === "invocation_expression" ? recv : undefined;
          for (let l = enclosing(n, LAMBDAS); l && !entity; l = enclosing(l, LAMBDAS)) {
            if (recv.type === "identifier" && named(l)[0]?.text === recv.text && l.parent?.type === "argument") entity = l.parent.parent?.parent ?? undefined;
          }
          const em = entity?.type === "invocation_expression" ? methodName(entity.childForFieldName("function")) : undefined;
          const ent = em?.name === "Entity" ? typeRef(em.typeArg)?.name : undefined;
          const t = ent ? toTableName(file, c) : undefined;
          if (ent && t) firstWins(idx.toTable, ent, t);
        }
        // services.AddHttpClient<T>(c => c.BaseAddress = ...) / AddHttpClient("name", ...) [.ConfigureHttpClient(...)]
        if (mname === "AddHttpClient") {
          const targs = nameNode.type === "generic_name" ? named(named(nameNode).find((x) => x.type === "type_argument_list")).map((t) => typeRef(t)?.name).filter((x): x is string => !!x) : [];
          const nm = c.args[0] ? file.stringLiteral(c.args[0]) : undefined;
          let addr: SyntaxNode | undefined;
          for (let cur: SyntaxNode | null = n; cur && !addr; ) {
            const cc = file.call(cur);
            for (const a of cc?.args ?? []) if (!addr && file.unwrap(a).type === "lambda_expression") addr = baseAddressIn(file, a);
            const p: SyntaxNode | null = cur.parent;
            cur = p?.type === "member_access_expression" && p.parent?.type === "invocation_expression" ? p.parent : null;
          }
          if (!addr) return;
          const r = file.resolve(addr);
          for (const t of targs) firstWins(idx.typedBase, t, r);
          if (nm) firstWins(idx.namedBase, nm, r);
        }
      });
    } finally {
      if (!forRoutes) tree.delete();
    }
  }
  try {
    for (const { cs, service } of routeFiles) idx.routes.collect(cs, service);
    for (const { cs } of routeFiles) idx.routes.collectForwards(cs);
    for (const { cs, service } of routeFiles) idx.routes.collectFlows(cs, service);
    // `app.MapGroup("/pre").MapControllers()`
    for (const { cs, service } of routeFiles) {
      for (const n of cs.f.nodesOfType("invocation_expression")) {
        const m = methodName(n.childForFieldName("function"));
        if (!m?.recv || !MAP_CONTROLLERS.test(m.name)) continue;
        const group = cs.groupPrefix(m.recv);
        idx.controllers.mount(service, () => idx.routes.paths(group, emptyRes()));
      }
    }
  } finally {
    for (const { cs } of routeFiles) cs.f.tree.delete();
  }
  // DbContext subclasses (transitively)
  const isCtx = new Map<string, boolean>();
  const check = (name: string, seen: Set<string>): boolean => {
    if (isCtx.has(name)) return isCtx.get(name)!;
    if (seen.has(name)) return false;
    seen.add(name);
    const r = (bases.get(name) ?? []).some((b) => /DbContext$/.test(b) || check(b, seen));
    isCtx.set(name, r);
    return r;
  };
  for (const name of [...bases.keys()].sort()) {
    if (!check(name, new Set())) continue;
    const sets = new Map<string, string>();
    // inherited DbSets
    const collect = (n: string, seen: Set<string>) => {
      if (seen.has(n)) return;
      seen.add(n);
      for (const [p, e] of dbSets.get(n) ?? []) firstWins(sets, p, e);
      for (const b of bases.get(n) ?? []) collect(b, seen);
    };
    collect(name, new Set());
    idx.contexts.set(name, sets);
  }
  return idx;
}

const usesNamespace = (usings: string[] | undefined, ns: string) => !!usings?.some((u) => u === ns || u.startsWith(ns + "."));

/** String constants of classes and `global using` directives of every file, read from the source text. */
function textIndex(ctx: ExtractContext, idx: CsIndex): void {
  const ambiguous = new Set<string>();
  for (const abs of ctx.files) {
    if (!/\.cs$/.test(abs)) continue;
    let source: string;
    try {
      source = ctx.readText(abs);
    } catch {
      continue;
    }
    idx.connections.collect(source);
    for (const m of source.matchAll(/^\s*global\s+using\s+([\w.]+)\s*;/gm)) {
      const service = ctx.serviceOf(abs);
      idx.globalUsings.set(service, [...(idx.globalUsings.get(service) ?? []), m[1]]);
    }
    if (!/\bconst\s+string\b|\breadonly\s+string\b/.test(source)) continue;
    let cls: string | undefined;
    for (const m of source.matchAll(/\b(?:class|struct|record|interface)\s+(\w+)|\b(?:const|static\s+readonly)\s+string\s+(\w+)\s*=\s*"((?:[^"\\\n])*)"\s*;/g)) {
      if (m[1]) cls = m[1];
      else if (cls) {
        const key = `${cls}.${m[2]}`;
        const old = idx.consts.get(key);
        if (old && old.text !== m[3]) ambiguous.add(key);
        else if (!old) idx.consts.set(key, { text: m[3], at: `${ctx.relPath(abs)}:${source.slice(0, m.index).split("\n").length}` });
      }
    }
  }
  for (const key of ambiguous) idx.consts.delete(key);
}

function getIndex(ctx: ExtractContext): CsIndex {
  let idx = indexCache.get(ctx);
  if (!idx) {
    idx = buildIndex(ctx);
    indexCache.set(ctx, idx);
  }
  return idx;
}

/** Table for an EF entity: [Table] > ToTable > DbSet property name (convention, inferred), below its schema or the default one of the context. */
function tableFor(idx: CsIndex, ctxClass: string, entity: string | undefined, prop: string | undefined): { table: string; notes: string[] } | undefined {
  const own = entity === undefined ? undefined : (idx.tableAttr.get(entity) ?? idx.toTable.get(entity));
  const name = own?.name ?? prop ?? entity;
  if (!name) return undefined;
  const notes = own ? [] : [`EF Core convention: table name from ${prop ? `DbSet property ${prop}` : `entity ${entity}`}`];
  const schema = own?.schema ?? defaultSchema(idx, ctxClass);
  return { table: schema?.text ? `${schema.text}.${name}` : name, notes: [...notes, ...(schema?.notes ?? [])] };
}

function defaultSchema(idx: CsIndex, ctxClass: string, seen = new Set<string>()): SchemaName | undefined {
  if (seen.has(ctxClass)) return undefined;
  seen.add(ctxClass);
  const own = idx.defaultSchema.get(ctxClass);
  if (own) return own;
  for (const b of idx.bases.get(ctxClass) ?? []) {
    const s = defaultSchema(idx, b, seen);
    if (s) return s;
  }
  return undefined;
}

// ------------------------------------------------------------------ per-file extraction

interface Entry {
  name: string;
  scope: SyntaxNode;
  decl: SyntaxNode;
  typeNode?: SyntaxNode;
  init?: SyntaxNode;
  /** Declaring class (fields/params), for typed-client BaseAddress. */
  cls?: string;
  info?: Info | null;
  busy?: boolean;
}

interface Info {
  type?: string;
  typeArgs: number;
  module?: string;
  fact?: LangBindingFact;
  /** MapGroup prefix carried by the variable. */
  group?: RoutePrefix;
  /** HttpClient BaseAddress. */
  base?: Resolved;
}

class CsFile {
  readonly usings: string[] = [];
  readonly aliases = new Map<string, string>();
  readonly entries: Entry[] = [];
  readonly byName = new Map<string, Entry[]>();
  readonly ns: string | undefined;
  private readonly globals: string[];
  /** Assignments `x.BaseAddress = e` by variable name (last wins). */
  readonly baseAssign = new Map<string, SyntaxNode>();
  /** Plain assignments `x = e` / `this.x = e` by target name (fields assigned in a constructor). */
  readonly assigns = new Map<string, SyntaxNode[]>();
  /** The same inside lambdas (`Action set = () => { g = app.MapGroup("/x"); }`), only read for route groups. */
  private readonly lambdaAssigns = new Map<string, SyntaxNode[]>();
  /** Results of assignedGroup by use (a chain of `if (x) g = g.MapGroup(..)` would otherwise be evaluated 2^n times). */
  private readonly held = new Map<number, RoutePrefix | null>();

  /** Set while a route path is resolved: string parameters then resolve to markers (route-params.ts). */
  marking = false;

  constructor(
    readonly f: SitterFile,
    readonly idx: CsIndex,
  ) {
    let ns: string | undefined;
    f.walk((n) => {
      if ((n.type === "namespace_declaration" || n.type === "file_scoped_namespace_declaration") && !ns) ns = n.childForFieldName("name")?.text;
    });
    this.ns = ns;
    this.globals = idx.globalUsings.get(f.ctx.serviceOf(f.abs)) ?? [];
    scopes.set(f, this);
  }

  /** Usings, declarations and plain assignments of the file; imports and alias bindings go to `facts`. */
  declare(facts?: LangFileFacts): void {
    const f = this.f;
    f.walk((n) => {
      const t = n.type;
      if (t === "using_directive") {
        const kids = named(n);
        const ne = kids.find((k) => k.type === "name_equals");
        const target = kids.filter((k) => k !== ne).pop();
        if (!target) return false;
        const module = target.text.replace(/\s+/g, "").replace(/^global::/, "");
        const isStatic = n.children.some((c) => c && !c.isNamed && c.type === "static");
        const imp: LangImportFact = { module, kind: "namespace", importedName: "*", loc: f.loc(n) };
        if (ne) {
          const local = (named(ne)[0] ?? ne).text;
          imp.local = local;
          this.aliases.set(local, module);
          facts?.bindings.push({ name: local, module, importedName: "*", ctorArgs: [], origin: "import" });
        } else if (!isStatic) this.usings.push(module);
        facts?.imports.push(imp);
        return false;
      }
      if (t === "field_declaration" || t === "event_field_declaration") {
        const cls = enclosing(n, CLASS_TYPES);
        const vd = named(n).find((k) => k.type === "variable_declaration");
        const ty = vd?.childForFieldName("type");
        for (const d of named(vd)) {
          if (d.type !== "variable_declarator" || !cls) continue;
          const id = named(d).find((k) => k.type === "identifier");
          const eq = named(d).find((k) => k.type === "equals_value_clause");
          if (id) this.add({ name: id.text, scope: cls, decl: d, typeNode: ty ?? undefined, init: eq?.namedChild(0) ?? undefined, cls: cls.childForFieldName("name")?.text });
        }
        return;
      }
      if (t === "property_declaration") {
        const cls = enclosing(n, CLASS_TYPES);
        const id = n.childForFieldName("name");
        const ty = n.childForFieldName("type");
        if (cls && id && ty) this.add({ name: id.text, scope: cls, decl: n, typeNode: ty, cls: cls.childForFieldName("name")?.text });
        return;
      }
      if (t === "parameter") {
        const id = n.childForFieldName("name");
        const ty = n.childForFieldName("type");
        const owner = n.parent?.parent;
        if (!id || !owner) return;
        const scope = CLASS_TYPES.has(owner.type) ? owner : SCOPE_TYPES.has(owner.type) ? owner : enclosing(n, SCOPE_TYPES);
        if (!scope) return;
        const cls = enclosing(n, CLASS_TYPES);
        this.add({ name: id.text, scope, decl: n, typeNode: ty ?? undefined, cls: cls?.childForFieldName("name")?.text });
        return;
      }
      if (t === "variable_declarator" && n.parent?.type === "variable_declaration" && n.parent.parent?.type !== "field_declaration" && n.parent.parent?.type !== "event_field_declaration") {
        const id = named(n).find((k) => k.type === "identifier");
        const eq = named(n).find((k) => k.type === "equals_value_clause");
        const ty = n.parent.childForFieldName("type");
        const scope = enclosing(n, new Set(["block", "lambda_expression", "compilation_unit", "switch_section"])) ?? f.root;
        const cls = enclosing(n, CLASS_TYPES);
        if (id) this.add({ name: id.text, scope, decl: n, typeNode: ty ?? undefined, init: eq?.namedChild(0) ?? undefined, cls: cls?.childForFieldName("name")?.text });
        return;
      }
      if (t === "assignment_expression") {
        const l = n.childForFieldName("left");
        const r = n.childForFieldName("right");
        if (l?.type === "member_access_expression" && l.childForFieldName("name")?.text === "BaseAddress" && r) {
          const recv = l.childForFieldName("expression");
          const name = recv?.type === "identifier" ? recv.text : recv?.type === "member_access_expression" && recv.childForFieldName("expression")?.type === "this_expression" ? recv.childForFieldName("name")?.text : undefined;
          if (name && !enclosing(n, new Set(["lambda_expression"]))) this.baseAssign.set(name, uriArg(f, r));
        }
        if (l && r && n.parent?.type !== "initializer_expression") {
          const target = enclosing(n, new Set(["lambda_expression"])) ? this.lambdaAssigns : this.assigns;
          const name = l.type === "identifier" ? l.text : l.type === "member_access_expression" && l.childForFieldName("expression")?.type === "this_expression" ? l.childForFieldName("name")?.text : undefined;
          const op = n.children.find((c) => c && (c.type === "assignment_operator" || !c.isNamed))?.text;
          if (name && (op === "=" || (op === "??=" && !target.has(name)))) target.set(name, [...(target.get(name) ?? []), r]);
        }
      }
    });
  }

  hasUsing(ns: string): boolean {
    return [...this.usings, ...this.globals].some((u) => u === ns || u.startsWith(ns + ".") || ns.startsWith(u + "."));
  }

  /** The file (or a `global using` of its project) imports `ns` or a namespace below it. */
  imports(ns: string): boolean {
    return usesNamespace(this.usings, ns) || usesNamespace(this.globals, ns);
  }

  /** Namespace of a type, or undefined. */
  moduleOf(t: TypeRef, fallback = true): string | undefined {
    if (t.qualifier) {
      const head = t.qualifier.split(".")[0];
      const al = this.aliases.get(head);
      const ns = al ? [al, ...t.qualifier.split(".").slice(1)].join(".") : t.qualifier;
      return SAME_NS[ns] ?? ns;
    }
    const al = this.aliases.get(t.name);
    if (al && al.includes(".")) return al.slice(0, al.lastIndexOf("."));
    if (this.idx.contexts.has(t.name)) return EF;
    const usingExactly = (ns: string) => this.imports(ns);
    if (NMS_TYPES.has(t.name) && usingExactly("Apache.NMS")) return "Apache.NMS";
    if (/Resource$/.test(t.name) && usingExactly("Twilio")) return "Twilio.Rest";
    if ((t.name === "AnthropicClient" || t.name === "IAnthropicClient") && usingExactly("Anthropic.SDK")) return "Anthropic.SDK";
    if (OPENAI_TYPES.has(t.name) && usingExactly("Azure.AI.OpenAI")) return "Azure.AI.OpenAI";
    if (t.name === "IConsumer" && t.typeArgs.length === 1) return "MassTransit";
    const k = KNOWN[t.name];
    if (k && (!k.needsUsing || this.hasUsing(k.ns))) return k.ns;
    if (/Service$/.test(t.name) && this.hasUsing("Stripe")) return "Stripe";
    if (k || !fallback) return undefined;
    if (!/^[A-Z]/.test(t.name)) return undefined;
    const own = this.ns?.split(".")[0];
    const cands = this.usings.filter((u) => !/^(?:System|Microsoft)(?:\.|$)/.test(u) && (!own || u.split(".")[0] !== own));
    return cands.length === 1 ? cands[0] : undefined;
  }

  /** Real type name (resolving `using X = A.B.T` type aliases). */
  realName(t: TypeRef): string {
    const al = !t.qualifier ? this.aliases.get(t.name) : undefined;
    return al && /^[A-Z]/.test(lastSeg(al)) && al.includes(".") ? lastSeg(al) : t.name;
  }

  ctorNameOf(t: TypeRef): string {
    return this.idx.contexts.has(t.name) ? "DbContext" : this.realName(t);
  }

  add(e: Entry) {
    this.entries.push(e);
    const list = this.byName.get(e.name) ?? [];
    list.push(e);
    this.byName.set(e.name, list);
  }

  /** Innermost visible declaration of `name` at `at`. */
  lookup(name: string, at: SyntaxNode): Entry | undefined {
    const nm = name.replace(/^this\./, "");
    let best: Entry | undefined;
    for (const e of this.byName.get(nm) ?? []) {
      if (at.startIndex < e.scope.startIndex || at.startIndex >= e.scope.endIndex) continue;
      // locals are visible only after their declaration
      if (!e.typeNode && !e.init) continue;
      if (e.scope.type === "block" || e.scope.type === "compilation_unit") {
        if (e.decl.startIndex > at.startIndex && !this.isFieldLike(e)) continue;
      }
      if (!best || e.scope.endIndex - e.scope.startIndex <= best.scope.endIndex - best.scope.startIndex) best = e;
    }
    return best;
  }

  private isFieldLike(e: Entry): boolean {
    return CLASS_TYPES.has(e.scope.type);
  }

  infoOf(e: Entry): Info | undefined {
    if (e.info !== undefined) return e.info ?? undefined;
    if (e.busy) return undefined;
    e.busy = true;
    let info: Info | undefined;
    const t = e.typeNode && e.typeNode.type !== "implicit_type" ? typeRef(e.typeNode) : undefined;
    let fromInit = e.init ? this.infoOfExpr(e.init, e.decl) : undefined;
    // a field without initializer assigned exactly once in its class (`_users = db.GetCollection<U>("users")`
    // in the constructor): the assignment carries the resource arguments
    if (!e.init && this.isFieldLike(e)) {
      const asg = (this.assigns.get(e.name) ?? []).filter((r) => r.startIndex >= e.scope.startIndex && r.endIndex <= e.scope.endIndex);
      if (asg.length === 1) {
        const ai = this.infoOfExpr(asg[0], asg[0]);
        if (ai?.fact && ai.fact.ctorArgs.length > 0) fromInit = ai;
      }
    }
    if (t) {
      const module = this.moduleOf(t);
      info = { type: this.realName(t), typeArgs: t.typeArgs.length, module };
      if (fromInit?.fact && fromInit.module) info = { ...fromInit, type: info.type, typeArgs: info.typeArgs };
      else if (module) {
        info.fact = { name: e.name, module, importedName: this.realName(t), ctorName: this.ctorNameOf(t), ctorArgs: [], origin: "inject" };
      }
      if (fromInit?.base) info.base = fromInit.base;
      if (fromInit?.group) info.group = fromInit.group;
      const origin = builderOrigin(this.f.rel, e.decl);
      if (origin) info.group = { origin, res: emptyRes() };
    } else info = fromInit;
    if (info) {
      info = { ...info };
      if (info.fact) info.fact = { ...info.fact, name: e.name };
      // HttpClient BaseAddress: assignment in this file, typed client registration, named client
      if (info.type === "HttpClient" && !info.base) {
        const asg = this.baseAssign.get(e.name);
        if (asg) info.base = this.f.resolve(asg);
        else if (e.cls && this.idx.typedBase.has(e.cls)) info.base = this.idx.typedBase.get(e.cls);
      }
    }
    e.busy = false;
    e.info = info ?? null;
    return info;
  }

  /** Info for a static type used as a call root (`ConnectionMultiplexer.Connect`, `new T()`). */
  staticInfo(typeText: string, args: SyntaxNode[] = [], origin: LangBindingFact["origin"] = "import", kwargs?: CallInfo): Info | undefined {
    const segs = typeText.replace(/<[\s\S]*$/, "").split(".");
    const t: TypeRef = { name: segs[segs.length - 1], qualifier: segs.length > 1 ? segs.slice(0, -1).join(".") : undefined, typeArgs: [] };
    const gm = /<([\s\S]*)>\s*$/.exec(typeText);
    if (gm) t.typeArgs = gm[1].split(",").map(() => null as unknown as SyntaxNode);
    if (!/^[A-Z]/.test(t.name) && !t.qualifier) return undefined;
    // static roots (`Console.WriteLine`) never use the single-`using` fallback; constructed types do
    const module = this.moduleOf(t, origin !== "import");
    if (!module) return undefined;
    const name = this.realName(t);
    const fact: LangBindingFact = {
      name: segs[0],
      module,
      importedName: name,
      ctorName: this.ctorNameOf(t),
      ctorArgs: args.map((a) => this.f.view(a)),
      ...(kwargs && kwargs.kwargs.length ? { ctorKwargs: kwargsRecord(this.f, kwargs) } : {}),
      origin,
    };
    return { type: name, typeArgs: t.typeArgs.length, module, fact };
  }

  /** Route text: string parameters of the enclosing methods stand as markers. */
  path(expr: SyntaxNode): Resolved {
    const was = this.marking;
    this.marking = true;
    try {
      return this.f.resolve(expr);
    } finally {
      this.marking = was;
    }
  }

  /** `foreach (var p in new[] { "/a", "/b" })`: marker of the loop variable, bound once per element. */
  private loopVariable(n: SyntaxNode): Resolved | undefined {
    for (let l = enclosing(n, FOREACH); l; l = enclosing(l, FOREACH)) {
      const body = l.childForFieldName("body");
      const right = l.childForFieldName("right");
      if (!body || !right || l.childForFieldName("left")?.text !== n.text || n.startIndex < body.startIndex) continue;
      const items = this.elements(right);
      if (!items?.length) return unknownParam(n.text, "comes from a collection that is not statically known");
      const scope = `${this.f.rel}:${l.startIndex}`;
      this.idx.routes.loop(scope, () => items.map((x) => new Map([[paramKey(scope, n.text), this.path(x)]])));
      return paramMarker(scope, n.text);
    }
    return undefined;
  }

  /** Elements of `new[] {..}`, `new List<string> {..}`, `{..}`, `[..]`, or of a variable holding one that nothing changes. */
  elements(expr: SyntaxNode, depth = 0): SyntaxNode[] | undefined {
    const u = this.f.unwrap(expr);
    if (u.type === "initializer_expression") return named(u);
    // the grammar reads a collection expression as an element binding
    if (u.type === "element_binding_expression") return named(named(u)[0]).map((a) => named(a).pop() ?? a);
    if (/^(?:implicit_)?(?:array|object)_creation_expression$/.test(u.type)) {
      const init = named(u).find((k) => k.type === "initializer_expression");
      return init && named(init);
    }
    const name = u.type === "identifier" ? u.text : u.type === "member_access_expression" && u.childForFieldName("expression")?.type === "this_expression" ? u.childForFieldName("name")?.text : undefined;
    const e = name && depth < 3 ? this.lookup(name, u) : undefined;
    if (!name || !e?.init || this.changed(name)) return undefined;
    return this.elements(e.init, depth + 1);
  }

  /** `ps = ..`, `ps[0] = ..`, `ps.Add(..)` anywhere in the file. */
  private changed(name: string): boolean {
    if (this.assigns.has(name)) return true;
    const re = new RegExp(`(?<![\\w.])(?:this\\.)?${name}\\s*(?:\\[[^\\]]*\\]\\s*\\??\\??=(?!=)|\\.\\s*(?:Add|Insert|Remove|Clear|Push|Enqueue)\\w*\\s*\\()`);
    return re.test(this.f.root.text);
  }

  /** Marker of a string parameter of a method. */
  stringParam(n: SyntaxNode): Resolved | undefined {
    const loop = this.loopVariable(n);
    if (loop) return loop;
    const e = this.lookup(n.text, n);
    const scope = e && stringParamScope(this.f.rel, e.decl);
    if (!scope) return undefined;
    const reassigned = (this.assigns.get(n.text) ?? []).some((r) => r.startIndex >= scope.method.startIndex && r.endIndex <= scope.method.endIndex);
    return reassigned ? unknownParam(n.text, "is reassigned") : paramMarker(scope.key, n.text);
  }

  /** Class whose member an expression names: a declared type, `new T()`, `this`, or a static class. */
  private classOfExpr(expr: SyntaxNode | undefined, at: SyntaxNode, depth = 0): string | undefined {
    const n = expr && this.f.unwrap(expr);
    if (!n || n.type === "this_expression" || n.type === "base_expression" || n.type === "this" || n.type === "base") return enclosing(at, CLASS_TYPES)?.childForFieldName("name")?.text;
    if (n.type === "object_creation_expression") return typeRef(n.childForFieldName("type"))?.name;
    const own = n.type === "member_access_expression" && n.childForFieldName("expression")?.type === "this_expression" ? n.childForFieldName("name")?.text : undefined;
    if (n.type === "identifier" || own) {
      const e = this.lookup(own ?? n.text, at);
      if (!e) return own ? undefined : n.text;
      if (e.typeNode && e.typeNode.type !== "implicit_type") return typeRef(e.typeNode)?.name;
      return e.init && depth < 4 ? this.classOfExpr(e.init, e.decl, depth + 1) : undefined;
    }
    if (n.type === "invocation_expression") {
      const m = methodName(n.childForFieldName("function"));
      if (m?.typeArg && /^Get(?:Required)?Service$/.test(m.name)) return typeRef(m.typeArg)?.name;
    }
    return undefined;
  }

  /** `_factory.Create()`, `await _factory.OpenAsync()`, `_db.Connection`, `CreateConnection()` of a project class. */
  projectConnection(expr: SyntaxNode, at: SyntaxNode): Info | undefined {
    const n = this.f.unwrap(expr);
    let member: string | undefined;
    let recv: SyntaxNode | undefined;
    if (n.type === "invocation_expression") {
      const m = methodName(n.childForFieldName("function"));
      if (m?.name === "ConfigureAwait" && m.recv) return this.projectConnection(m.recv, at);
      member = m?.name;
      recv = m?.recv;
    } else if (n.type === "member_access_expression") {
      member = n.childForFieldName("name")?.text;
      recv = n.childForFieldName("expression") ?? undefined;
    } else if (n.type === "identifier" && !this.lookup(n.text, at)) member = n.text;
    if (!member || !this.idx.connections.mentions(member)) return undefined;
    const cls = this.classOfExpr(recv, at);
    const type = cls && this.idx.connections.typeOf(cls, member);
    return type ? this.connection(type) : undefined;
  }

  /** `Twilio.Rest.Api.V2010.Account.MessageResource`: a static SDK type written with its namespace. */
  qualifiedType(root: string, path: string[], at: SyntaxNode): { info: Info; length: number } | undefined {
    if (!/^[A-Z]/.test(root) || this.lookup(root, at)) return undefined;
    const segs = [root, ...path];
    for (let i = 1; i < segs.length && /^[A-Z]/.test(segs[i]); i++) {
      const sdk = KNOWN[segs[i]]?.ns.split(".")[0] ?? (NMS_TYPES.has(segs[i]) ? "Apache" : /Resource$/.test(segs[i]) ? "Twilio" : undefined);
      if (sdk !== root) continue;
      const info = this.staticInfo(segs.slice(0, i + 1).join("."));
      return info && { info, length: i };
    }
    return undefined;
  }

  /** Info of an expression (variable initializer / call receiver). */
  infoOfExpr(expr: SyntaxNode, at: SyntaxNode): Info | undefined {
    const f = this.f;
    const n = f.unwrap(expr);
    const connection = this.projectConnection(n, at);
    if (connection) return connection;
    if (n.type === "identifier") {
      const e = this.lookup(n.text, at);
      if (e) return this.infoOf(e);
      return this.staticInfo(n.text);
    }
    if (n.type === "member_access_expression" && n.childForFieldName("expression")?.type === "this_expression") {
      const e = this.lookup(n.childForFieldName("name")?.text ?? "", at);
      return e ? this.infoOf(e) : undefined;
    }
    if (n.type === "member_access_expression") {
      const ch = csChain(f, n);
      const q = ch && !ch.creation && this.qualifiedType(ch.root, ch.path, at);
      return q && q.length === ch.path.length ? q.info : undefined;
    }
    if (n.type === "object_creation_expression") {
      const c = f.call(n);
      const tn = n.childForFieldName("type");
      if (!c || !tn) return undefined;
      const info = this.staticInfo(tn.text, c.args.length ? c.args : c.initializer ? [c.initializer] : [], "new", c);
      if (!info) return undefined;
      if (info.type === "HttpClient" && c.initializer) {
        const addr = f.objectEntries(c.initializer)?.entries.get("BaseAddress");
        if (addr) info.base = f.resolve(uriArg(f, addr));
      }
      return info;
    }
    if (n.type === "conditional_expression" || n.type === "binary_expression") {
      const group = this.groupPrefix(n);
      return group.origin || group.res.text ? { typeArgs: 0, group } : undefined;
    }
    if (n.type === "invocation_expression") {
      const fn = n.childForFieldName("function");
      if (fn?.type !== "member_access_expression") return undefined;
      const nameNode = fn.childForFieldName("name");
      const method = nameNode?.type === "generic_name" ? (named(nameNode)[0]?.text ?? "") : (nameNode?.text ?? "");
      const typeArg = nameNode?.type === "generic_name" ? named(named(nameNode).find((x) => x.type === "type_argument_list"))[0] : undefined;
      const recv = fn.childForFieldName("expression")!;
      const c = f.call(n)!;
      if (method === "MapGroup") return { typeArgs: 0, group: this.groupPrefix(n) };
      if ((method === "GetRequiredService" || method === "GetService") && typeArg) {
        const t = typeRef(typeArg);
        if (!t) return undefined;
        const module = this.moduleOf(t);
        return {
          type: this.realName(t),
          typeArgs: t.typeArgs.length,
          module,
          fact: module ? { name: "", module, importedName: this.realName(t), ctorName: this.ctorNameOf(t), ctorArgs: [], origin: "inject" } : undefined,
        };
      }
      let owner = f.unwrap(recv);
      if (method === "GetDbConnection") {
        // `db.Database.GetDbConnection()`, or `Database.GetDbConnection()` inside the DbContext
        const cls = enclosing(n, CLASS_TYPES)?.childForFieldName("name")?.text;
        if (/^(?:this\.)?Database$/.test(owner.text) && cls && this.idx.contexts.has(cls)) return this.connection();
        if (owner.type === "member_access_expression") owner = owner.childForFieldName("expression")!;
      } else if (method === "Use" && owner.type === "member_access_expression" && owner.childForFieldName("name")?.text === "Collections") owner = owner.childForFieldName("expression")!;
      const r = this.infoOfExpr(owner, at);
      if (r?.module === EF && method === "GetDbConnection") return this.connection();
      if (!r) {
        // fluent chains on a group (`app.MapGroup("/x").WithTags("t")`)
        return undefined;
      }
      if (r.group && !r.fact) return { typeArgs: 0, group: r.group };
      const recvU = f.unwrap(recv);
      const isStatic = (recvU.type === "identifier" && !this.lookup(recvU.text, at)) || (recvU.type === "member_access_expression" && r.fact?.origin === "import");
      let type = r.type;
      if (DERIVED_TYPE[method]) type = DERIVED_TYPE[method];
      else if (method === "Build" && type && /Builder$/.test(type)) type = type === "WebApplicationBuilder" ? "WebApplication" : `I${type.replace(/Builder$/, "")}`;
      const out: Info = { type, typeArgs: r.typeArgs, module: r.module, group: r.group };
      if (r.fact) {
        out.fact = isStatic
          ? { ...r.fact, ctorArgs: c.args.map((a) => f.view(resourceArg(f, a))), ...(c.kwargs.length ? { ctorKwargs: kwargsRecord(f, c) } : {}), origin: "factory" }
          : { ...r.fact, origin: r.fact.origin === "new" && method === "Build" ? "new" : "derived" };
        // MongoDB collection: the handle carries the resource name
        const handle = handleOf(r.module, method);
        if (handle) {
          out.type = handle;
          out.fact = { ...out.fact, ctorName: handle, ctorArgs: handleArgs(c).map((a) => f.view(a)) };
        }
      }
      if (method === "CreateClient") {
        const nm = c.args[0] ? f.stringLiteral(c.args[0]) : undefined;
        if (nm !== undefined && this.idx.namedBase.has(nm)) out.base = this.idx.namedBase.get(nm);
      }
      return out;
    }
    return undefined;
  }

  /** A connection of the given type; by default the plain ADO.NET one of an EF Core context. */
  private connection(type = "System.Data.Common.DbConnection"): Info {
    const name = lastSeg(type);
    const module = type === name ? KNOWN[name].ns : type.slice(0, -name.length - 1);
    return { type: name, typeArgs: 0, module, fact: { name: "", module, importedName: name, ctorName: name, ctorArgs: [], origin: "derived" } };
  }

  private oneOf(alts: RoutePrefix[], note: string): RoutePrefix {
    const distinct = [...new Map(alts.map((a) => [`${a.origin ?? ""}\u0000${a.res.text}`, a])).values()];
    return distinct.length === 1 ? distinct[0] : this.idx.routes.join(distinct, note);
  }

  /** Group held by a variable that is assigned after its declaration: the value, or values, that reach `use`. */
  private assignedGroup(e: Entry, use: SyntaxNode): RoutePrefix | undefined {
    if (!this.assigns.has(e.name) && !this.lambdaAssigns.has(e.name)) return undefined;
    if (!this.held.has(use.id)) {
      this.held.set(use.id, null); // `g = g.MapGroup("/x")` in a closure that runs again: one more level, not endless
      this.held.set(use.id, this.groupAt(e, use) ?? null);
    }
    return this.held.get(use.id) ?? undefined;
  }

  private groupAt(e: Entry, use: SyntaxNode): RoutePrefix | undefined {
    const inLambdas = this.isFieldLike(e) ? [] : (this.lambdaAssigns.get(e.name) ?? []);
    const assigned = [...(this.assigns.get(e.name) ?? []), ...inLambdas].filter((r) => this.lookup(e.name, r) === e);
    if (!assigned.length || e.busy) return undefined;
    const note = `${e.name} holds one of several route groups`;
    if (this.isFieldLike(e)) {
      const isGroup = typeRef(e.typeNode)?.name === "RouteGroupBuilder";
      return isGroup && !e.init ? this.oneOf(assigned.map((r) => this.assignedValue(e, r)), note) : undefined;
    }
    type Value = Write & { value?: SyntaxNode; param?: boolean };
    const param = e.decl.type === "parameter";
    const writes: Value[] = [
      param ? { node: e.scope, param } : { node: e.decl, ...(e.init ? { value: e.init } : {}) },
      ...assigned.map((r) => ({ node: r.parent!, value: r, ...(/\?\?=/.test(r.parent!.text.slice(0, r.startIndex - r.parent!.startIndex)) ? { maybe: true } : {}) })),
    ];
    const reach = reachingWrites(e.scope, writes, use).filter((w) => w.param || w.value);
    if (!reach.length) return undefined;
    return this.oneOf(reach.map((w) => (w.value ? this.assignedValue(e, w.value) : (this.infoOf(e)?.group ?? { res: emptyRes() }))), note);
  }

  /** `g = PickGroup(app)`: the result of a project method is not followed. */
  private assignedValue(e: Entry, value: SyntaxNode): RoutePrefix {
    const p = this.groupPrefix(value);
    const m = methodName(this.f.unwrap(value).childForFieldName("function"));
    if (p.origin || p.res.text || p.res.problems.length || !m || (m.recv && !/^[A-Z]\w*$/.test(m.recv.text))) return p;
    return { res: { ...p.res, problems: [`${e.name} is assigned a route group that is not statically known`] } };
  }

  /** Prefix of a route builder expression. */
  groupPrefix(expr: SyntaxNode): RoutePrefix {
    const f = this.f;
    const n = f.unwrap(expr);
    const none = { res: emptyRes() };
    if (n.type === "identifier" || (n.type === "member_access_expression" && n.childForFieldName("expression")?.type === "this_expression")) {
      const name = n.type === "identifier" ? n.text : (n.childForFieldName("name")?.text ?? "");
      const e = this.lookup(name, n);
      // parameter of a callback: `app.UseEndpoints(e => ..)`, `app.Map("/x", b => ..)`
      if (n.type === "identifier" && (!e || enclosing(e.decl, SCOPE_TYPES)?.type === "lambda_expression")) {
        const cb = callbackOf(f, name, n);
        if (cb) {
          const before = this.groupPrefix(cb.recv);
          return cb.path ? { ...before, res: mergeRes([before.res, this.path(cb.path)]) } : before;
        }
      }
      return (e && (this.assignedGroup(e, n) ?? this.infoOf(e)?.group)) || none;
    }
    if (n.type === "conditional_expression") {
      // `group is null ? app : group`: the optional group is the interesting one
      const branches = [n.childForFieldName("consequence"), n.childForFieldName("alternative")].filter((b): b is SyntaxNode => !!b);
      const group = branches.find((b) => typeRef(this.lookup(b.text, b)?.typeNode)?.name === "RouteGroupBuilder");
      const [a, b] = branches;
      if (group || !a || !b) return this.groupPrefix(group ?? a ?? n.namedChild(0)!);
      return this.oneOf([a, b].map((x) => this.groupPrefix(x)), "one of two route groups");
    }
    if (n.type === "binary_expression" && n.childForFieldName("operator")?.text === "??") return this.groupPrefix(n.childForFieldName("left")!);
    if (n.type === "invocation_expression") {
      const fn = n.childForFieldName("function");
      if (fn?.type !== "member_access_expression") return none;
      const before = this.groupPrefix(fn.childForFieldName("expression")!);
      if (fn.childForFieldName("name")?.text === "MapGroup") {
        const a = f.call(n)?.args[0];
        return a ? { ...before, res: mergeRes([before.res, this.path(a)]) } : before;
      }
      return before;
    }
    return none;
  }
}

function extractCs(f: SitterFile, abs: string, rel: string, service: string, ctx?: ExtractContext): LangFileFacts {
  const idx = getIndex(f.ctx);
  const cs = new CsFile(f, idx);
  const facts: LangFileFacts = {
    file: abs,
    rel,
    service,
    language: "cs",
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
  // ---------------------------------------------------------------- pass 1: usings + declarations
  cs.declare(facts);

  // bindings (document order)
  for (const e of [...cs.entries].sort((a, b) => a.decl.startIndex - b.decl.startIndex)) {
    const info = cs.infoOf(e);
    if (info?.fact) facts.bindings.push(info.fact);
  }

  const lookupFact = (rootName: string, at: SyntaxNode): Info | undefined => {
    const e = cs.lookup(rootName, at);
    if (e) return cs.infoOf(e);
    if (rootName.startsWith("this.")) return undefined;
    return cs.staticInfo(rootName);
  };

  // ---------------------------------------------------------------- pass 2: creations, calls, semantics
  const sql = new SqlCommands(cs);
  for (const a of sql.assigned) {
    const info = cs.infoOfExpr(a.receiver, a.at);
    if (!info?.fact || !ADO.test(info.fact.module)) continue;
    const t = sql.text(a);
    facts.calls.push({ root: a.receiver.text, binding: info.fact, calleePath: ["CommandText"], args: [t.view], ...(t.procedure ? { kwargs: { StoredProcedure: t.procedure } } : {}), isNew: false, loc: f.loc(a.at) });
  }
  const efCalls: LangCallFact[] = [];
  const creations: { pos: number; c: LangCreationFact }[] = [];
  f.walk((n) => {
    if (n.type === "object_creation_expression" || n.type === "implicit_object_creation_expression") {
      const made = creationOf(f, n);
      if (made) {
        const { c, type: ty } = made;
        const info = cs.staticInfo(ty.text, c.args.length ? c.args : c.initializer ? [c.initializer] : [], "new", c);
        if (info?.fact) {
          // initializer properties are named arguments, also next to constructor arguments: `new T(a) { P = v }`
          for (const [k, v] of (c.initializer && f.objectEntries(c.initializer)?.entries) || []) {
            if (!info.fact.ctorKwargs?.[k]) info.fact.ctorKwargs = { ...info.fact.ctorKwargs, [k]: f.view(v) };
          }
          const text = ADO.test(info.fact.module) && COMMAND_TYPE.test(info.type ?? "") ? sql.created(n, c) : undefined;
          if (text) {
            info.fact.ctorArgs = [text.view, ...info.fact.ctorArgs.slice(1)];
            if (text.procedure) info.fact.ctorKwargs = { ...info.fact.ctorKwargs, StoredProcedure: text.procedure };
          }
          creations.push({
            pos: n.startIndex,
            c: { module: info.fact.module, importedName: info.fact.importedName, ctorName: info.fact.ctorName, args: info.fact.ctorArgs, ...(info.fact.ctorKwargs ? { kwargs: info.fact.ctorKwargs } : {}), isNew: true, loc: f.loc(n), binding: info.fact },
          });
        }
      }
      return;
    }
    if (n.type === "variable_declarator") {
      // static factory initializers (`var redis = ConnectionMultiplexer.Connect(..)`)
      const eq = named(n).find((k) => k.type === "equals_value_clause");
      const init = eq?.namedChild(0) ? f.unwrap(eq.namedChild(0)!) : undefined;
      if (init?.type === "invocation_expression") {
        const fn = init.childForFieldName("function");
        const recv = fn?.type === "member_access_expression" ? f.unwrap(fn.childForFieldName("expression")!) : undefined;
        if ((recv?.type === "identifier" && !cs.lookup(recv.text, init)) || recv?.type === "member_access_expression") {
          const id = named(n).find((k) => k.type === "identifier");
          const e = id ? cs.lookup(id.text, n) : undefined;
          const info = e ? cs.infoOf(e) : undefined;
          if (info?.fact?.origin === "factory") {
            creations.push({ pos: init.startIndex, c: { module: info.fact.module, importedName: info.fact.importedName, ctorName: info.fact.ctorName, args: info.fact.ctorArgs, ...(info.fact.ctorKwargs ? { kwargs: info.fact.ctorKwargs } : {}), isNew: false, loc: f.loc(init), binding: info.fact } });
          }
        }
      }
      return;
    }
    if (n.type === "class_declaration" || n.type === "record_declaration") {
      facts.routes.push(...idx.controllers.routes(f, n, service));
      // Grpc.AspNetCore server: `class S : Pkg.X.XBase` -> overridden methods that are rpcs of X
      if (ctx) {
        const bl = n.childForFieldName("bases") ?? named(n).find((c) => c.type === "base_list");
        for (const b of named(bl)) {
          const m = /(?:^|\.)(\w+)\.\1Base$/.exec(b.text.replace(/\s+/g, ""));
          if (!m) continue;
          const p = lookupProtoService(ctx, m[1]);
          const body = n.childForFieldName("body") ?? named(n).find((c) => c.type === "declaration_list");
          for (const md of named(body)) {
            if (md.type !== "method_declaration") continue;
            const name = md.childForFieldName("name")?.text;
            const isOverride = named(md).some((c) => c.type === "modifier" && c.text === "override");
            if (!name || !isOverride || !p.rpcs.has(name)) continue;
            facts.rpcServers.push({ service: p.fqn, method: name, loc: f.loc(md), framework: "grpc-aspnetcore" });
          }
        }
      }
      // MassTransit consumer
      for (const b of baseTypes(n)) {
        if (b.name === "IConsumer" && b.typeArgs.length === 1) {
          const msg = typeRef(b.typeArgs[0]);
          const inner = msg?.typeArgs.length === 1 ? typeRef(msg.typeArgs[0]) : msg;
          if (inner) facts.consumers.push({ system: "masstransit", topic: inner.name, confidence: "exact", loc: f.loc(n), framework: "masstransit" });
        }
      }
      return;
    }
    if (n.type !== "invocation_expression") return;
    const fn = n.childForFieldName("function");
    const mn = methodName(fn);
    const c = f.call(n);
    if (!c) return;

    // generic call facts
    const ch = fn ? csChain(f, fn) : undefined;
    if (ch) {
      let info: Info | undefined;
      let path = ch.path;
      // `_factory.Create().Query(..)`, `Conn.Query(..)`: the call starts at the connection of a project class
      for (let recv = mn?.recv, names = 1; recv && !info; ) {
        const r = f.unwrap(recv);
        info = cs.projectConnection(r, n);
        if (info) path = ch.path.slice(-names);
        else if (r.type === "member_access_expression") {
          recv = r.childForFieldName("expression") ?? undefined;
          names++;
        } else recv = r.type === "invocation_expression" ? (r.childForFieldName("function") ?? undefined) : undefined;
      }
      const qualified = info || ch.creation ? undefined : cs.qualifiedType(ch.root, ch.path, n);
      if (info) info = { ...info, fact: info.fact && { ...info.fact, name: ch.root } };
      else if (qualified) {
        info = qualified.info;
        path = ch.path.slice(qualified.length);
      } else if (ch.creation) {
        const cc = f.call(ch.creation);
        const ty = ch.creation.childForFieldName("type");
        info = cc && ty ? cs.staticInfo(ty.text, cc.args.length ? cc.args : cc.initializer ? [cc.initializer] : [], "new", cc) : undefined;
      } else info = lookupFact(ch.root, n);
      if (info?.fact) {
        let binding = info.fact;
        let calleePath = path;
        // inline `db.GetCollection<T>("users").Find(..)`: the collection handle starts at GetCollection
        const gi = path.reduce((at, m, i) => (handleOf(binding.module, m) ? i : at), -1);
        if (gi >= 0 && gi < path.length - 1) {
          const inner = innerCall(f, n, path[gi]);
          const ic = inner ? f.call(inner) : undefined;
          if (ic) {
            binding = { ...binding, ctorName: handleOf(binding.module, path[gi]), ctorArgs: handleArgs(ic).map((a) => f.view(a)), origin: "derived" };
            calleePath = path.slice(gi + 1);
          }
        }
        // `db.Database.GetDbConnection().QueryAsync(..)` (Dapper on the EF Core connection)
        const ci = binding.module === EF ? path.lastIndexOf("GetDbConnection") : -1;
        if (ci >= 0 && ci < path.length - 1) {
          binding = { ...binding, module: "System.Data.Common", importedName: "DbConnection", ctorName: "DbConnection", origin: "derived" };
          calleePath = path.slice(ci + 1);
        }
        const last = path[path.length - 1] ?? "";
        const kwargs: Record<string, ArgView> = c.kwargs.length ? kwargsRecord(f, c) : Object.create(null);
        // EventBridge: the bus name sits in Entries[i] -> synthetic named arg `EventBusName` (first entry with one)
        if (binding.module === "Amazon.EventBridge" && /^PutEvents(?:Async)?$/.test(last) && c.args[0]) {
          const bus = deepAssign(f, c.args[0], "EventBusName");
          if (bus && !("EventBusName" in kwargs)) kwargs.EventBusName = f.view(bus);
        }
        // DynamoDBContext: table of the model type ([DynamoDBTable("x")] > class name) -> synthetic `TableName`
        if (binding.module === "Amazon.DynamoDBv2.DataModel" && DYNAMO_CONTEXT_METHODS.test(last) && !("TableName" in kwargs)) {
          const ent = messageType(cs, mn?.typeArg, c.args[0], n);
          if (ent) kwargs.TableName = idx.dynamoTable.has(ent) ? new TextView(idx.dynamoTable.get(ent)!, []) : new TextView(ent, [`DynamoDB object persistence: table name from class ${ent}`]);
        }
        if (/^(?:Elastic\.|Nest$)/.test(binding.module) && !("index" in kwargs)) {
          const index = elasticIndex(f, last, c.args);
          if (index) kwargs.index = f.view(index);
        }
        const args = callArgs(f, c, PARAM_ORDER[binding.module]?.[last]);
        if ((ADO.test(binding.module) || binding.module === EF) && SQL_METHOD.test(last)) {
          const text = sqlCallText(f, c.args, c.kwargs);
          if (text) args[0] = text.view;
          if (text?.procedure) kwargs.StoredProcedure = text.procedure;
        }
        facts.calls.push({ root: ch.root, binding, calleePath, args, ...(Object.keys(kwargs).length ? { kwargs } : {}), isNew: false, loc: f.loc(n) });
      }
      efUsage(cs, n, ch, info, c, efCalls);
    }
    if (!mn) return;
    const recvInfo = mn.recv ? cs.infoOfExpr(mn.recv, n) : undefined;
    const recvText = mn.recv ? f.unwrap(mn.recv).text : "";
    const unbound = !recvInfo?.fact;

    // minimal APIs
    if ((mn.name in MAP_METHODS || mn.name === "MapMethods") && mn.recv && c.args[0] && c.args.length >= (mn.name === "MapMethods" ? 3 : 2)) {
      if (!f.view(c.args[0]).isStringLike()) return;
      const group = cs.groupPrefix(mn.recv);
      const pathRes = cs.path(c.args[0]);
      // `Map(...)` is a common name (AutoMapper): require a literal-ish path there
      if (mn.name === "Map" && idx.routes.branch(f, c.args)) return;
      if (mn.name === "Map" && !group.origin && !ROUTE_BUILDER.test(recvInfo?.type ?? "") && (pathRes.problems.length || !pathRes.text.startsWith("/"))) return;
      const listed = mn.name === "MapMethods" ? (cs.elements(c.args[1]) ?? []).map((x) => verbOf(f, x)) : [{ method: MAP_METHODS[mn.name], notes: [] }];
      const verbs = listed.length ? distinctVerbs(listed) : [UNKNOWN_VERB];
      const { paths, capped } = idx.routes.paths(group, pathRes);
      if (capped) for (const { method: m } of verbs) facts.routes.push({ method: m, path: null, confidence: "dynamic", reason: capped, loc: f.loc(n), framework: "aspnet-minimal" });
      for (const r of paths) for (const { method: m, notes } of verbs) {
        const tgt = toHttpTarget(r, c.args[0].text, true);
        const unknown = tgt.path !== null && r.problems.length > 0;
        const reasons = [...new Set([...tgt.reasons, ...(unknown ? r.problems : []), ...notes])];
        facts.routes.push({ method: m, path: tgt.path, confidence: (unknown || notes.length) && tgt.confidence === "exact" ? "inferred" : tgt.confidence, reason: reasons.join("; ") || undefined, evidence: r.evidence?.length ? r.evidence : undefined, loc: f.loc(n), framework: "aspnet-minimal" });
      }
      return;
    }

    // Apache.NMS
    if (recvInfo?.module?.startsWith("Apache.NMS")) {
      const creates = /^Create(Producer|(?:Shared|Durable|SharedDurable)?Consumer)(?:Async)?$/.exec(mn.name);
      const sends = /^Send(?:Async)?$/.test(mn.name) && c.args.length > 1;
      // `CreateProducer()` has no destination: its `Send(destination, message)` calls do
      if (!c.args[0] || c.args[0].text === "null" || (!creates && !sends)) return;
      const dest = nmsDestination(cs, c.args[0]);
      if (dest === undefined && sends) return;
      const t = dest ? topicOf(f, dest) : { topic: null, confidence: "dynamic" as const, reason: `NMS destination not statically resolvable: ${c.args[0].text.slice(0, 60)}` };
      const fact = { system: "jms", ...t, topic: t.topic === null ? null : nmsName(t.topic), loc: f.loc(n), framework: "apache-nms" };
      (creates && creates[1] !== "Producer" ? facts.consumers : facts.producers).push(fact);
      return;
    }

    // HttpClient
    const isHttp = recvInfo?.type === "HttpClient" || (unbound && /http/i.test(recvText));
    if (isHttp && (mn.name in HTTP_METHODS || mn.name === "SendAsync" || mn.name === "Send") && c.args[0]) {
      let verb: Verb = { method: HTTP_METHODS[mn.name], notes: [] };
      let urlNode: SyntaxNode | undefined = c.args[0];
      if (!verb.method) {
        const req = httpRequest(cs, c.args[0], n);
        verb = req.verb;
        urlNode = req.url;
      }
      facts.httpCalls.push(httpFact(cs, verb, urlNode, recvInfo?.base, n));
      return;
    }

    // Confluent.Kafka
    const kafkaRecv = recvInfo?.module === "Confluent.Kafka" || (unbound && /consumer|producer|kafka/i.test(recvText));
    if (kafkaRecv && mn.name === "Subscribe" && c.args[0]) {
      for (const tf of topicsOf(f, c.args[0])) facts.consumers.push({ system: "kafka", ...tf, loc: f.loc(n), framework: "confluent-kafka" });
      return;
    }
    if (kafkaRecv && (mn.name === "Produce" || mn.name === "ProduceAsync") && c.args[0]) {
      let a = f.unwrap(c.args[0]);
      if (a.type === "object_creation_expression") {
        const cc = f.call(a);
        if (cc?.typeName === "TopicPartition" && cc.args[0]) a = cc.args[0];
      }
      facts.producers.push({ system: "kafka", ...topicOf(f, a), loc: f.loc(n), framework: "confluent-kafka" });
      return;
    }

    // MassTransit
    const mtRecv = recvInfo?.module === "MassTransit" || (unbound && /publishEndpoint|^_?bus$|sendEndpoint/i.test(recvText));
    if (mtRecv && (mn.name === "Publish" || mn.name === "Send")) {
      const t = messageType(cs, mn.typeArg, c.args[0], n);
      facts.producers.push({ system: "masstransit", topic: t, confidence: t ? "exact" : "dynamic", reason: t ? undefined : "MassTransit message type not statically resolvable", loc: f.loc(n), framework: "masstransit" });
      return;
    }
    if (mn.name === "ReceiveEndpoint" && c.args[0] && f.view(c.args[0]).isStringLike()) {
      const r = f.resolve(c.args[0]);
      const dyn = r.problems.length > 0;
      facts.consumers.push({
        system: "masstransit",
        topic: dyn ? null : r.text,
        confidence: dyn ? "dynamic" : "inferred",
        reason: dyn ? r.problems.join("; ") : "MassTransit receive endpoint: keyed by queue name, not message type",
        evidence: r.evidence?.length ? r.evidence : undefined,
        loc: f.loc(n),
        framework: "masstransit",
      });
    }
  });

  facts.creations = creations.sort((a, b) => a.pos - b.pos).map((x) => x.c);
  const byLoc = (a: LangCallFact, b: LangCallFact) => a.loc.line - b.loc.line || a.loc.column - b.loc.column;
  facts.calls = [...facts.calls, ...efCalls].sort(byLoc);
  return facts;
}

// ------------------------------------------------------------------ semantics helpers

const RESOURCE_NAME_TYPES = /^(?:TopicName|SubscriptionName)$/;

/**
 * Resource-name wrappers reduced to the name argument: `TopicName.FromProjectTopic(p, "t")` /
 * `new TopicName(p, "t")` / `SubscriptionName.FromProjectSubscription(p, "s")` -> the last argument,
 * `RedisChannel.Literal("c")` / `RedisChannel.Pattern("c.*")` / `new RedisChannel("c", mode)` -> the first.
 */
function resourceArg(f: SitterFile, n: SyntaxNode, depth = 0): SyntaxNode {
  const u = f.unwrap(n);
  if (u.type === "identifier" && depth < 3) {
    // `var topic = TopicName.FromProjectTopic(p, "t")` (same-file single assignment)
    const init = f.constNode(u.text);
    if (init && /invocation_expression|object_creation_expression/.test(f.unwrap(init).type)) {
      const r = resourceArg(f, init, depth + 1);
      return r === init ? n : r;
    }
    return n;
  }
  if (u.type !== "invocation_expression" && u.type !== "object_creation_expression") return n;
  const c = f.call(u);
  if (!c) return n;
  const type = c.isNew ? c.typeName : c.chain?.path.length === 1 ? c.chain.root : undefined;
  const method = c.isNew ? undefined : c.chain?.path[0];
  if (type && RESOURCE_NAME_TYPES.test(type) && (c.isNew || /^From/.test(method ?? "")) && c.args.length) return c.args[c.args.length - 1];
  if (type === "RedisChannel" && (c.isNew || method === "Literal" || method === "Pattern") && c.args[0]) return c.args[0];
  return n;
}

/**
 * Positional ArgViews of a call: named arguments folded in by `order` (parameter names), `string.Empty`
 * as "", resource-name wrappers unwrapped, and a same-file request variable (`var req = new X { .. }`)
 * replaced by its `new` expression so argNew / arg0.Prop see it.
 */
function callArgs(f: SitterFile, c: CallInfo, order?: string[]): ArgView[] {
  const nodes: SyntaxNode[] = [...c.args];
  if (order && c.kwargs.length) {
    for (let i = nodes.length; i < order.length; i++) {
      const kv = c.kwargs.find(([k]) => k === order[i]);
      if (!kv) break;
      nodes.push(kv[1]);
    }
  }
  return nodes.map((a) => {
    const u = f.unwrap(a);
    if (/^(?:string|String|System\.String)\.Empty$/.test(u.text)) return new TextView("", []);
    if (u.type === "identifier") {
      const init = f.constNode(u.text);
      if (init && f.unwrap(init).type === "object_creation_expression") return f.view(init);
    }
    return f.view(resourceArg(f, a));
  });
}

/**
 * Index of an Elasticsearch / NEST call: `s => s.Index("orders")` (`Indices` in v9), `new SearchRequest("orders")`,
 * `IndexAsync(doc, "orders")`, `GetAsync<T>("orders", id)`.
 */
function elasticIndex(f: SitterFile, method: string, args: SyntaxNode[]): SyntaxNode | undefined {
  const nodes = args.map((a) => f.unwrap(a));
  for (const u of nodes) {
    if (u.type === "object_creation_expression") {
      const c = f.call(u);
      if (!/Request$/.test(c?.typeName ?? "")) continue;
      const init = c?.initializer ? f.objectEntries(c.initializer)?.entries : undefined;
      const own = c?.args.find((a) => f.view(a).isStringLike()) ?? init?.get("Index") ?? init?.get("Indices");
      if (own) return own;
    }
    if (u.type !== "lambda_expression") continue;
    for (const inv of f.nodesOfType("invocation_expression", u)) {
      const m = methodName(inv.childForFieldName("function"));
      const a = f.call(inv)?.args[0];
      if (m?.recv && /^(?:Index|Indices)$/.test(m.name) && a && f.unwrap(a).type !== "lambda_expression" && f.view(a).isStringLike()) return a;
    }
  }
  const text = (i: number) => (nodes[i] && nodes[i].type !== "lambda_expression" && f.view(nodes[i]).isStringLike() ? nodes[i] : undefined);
  if (/^(?:Index|Create)(?:Async)?$/.test(method)) return nodes[1] && f.stringParts(nodes[1]) ? nodes[1] : undefined;
  if (/^(?:Get|Exists|Delete|Update)(?:Async)?$/.test(method) && nodes[1] && nodes[1].type !== "lambda_expression") return text(0);
  return undefined;
}

/** The invocation of `method` inside the receiver chain of call `n` (`a.M(x).N()` -> `a.M(x)`). */
function innerCall(f: SitterFile, n: SyntaxNode, method: string): SyntaxNode | undefined {
  let cur: SyntaxNode = n;
  for (let i = 0; i < 50; i++) {
    const fn = cur.childForFieldName("function");
    if (fn?.type !== "member_access_expression") return undefined;
    const recv = f.unwrap(fn.childForFieldName("expression")!);
    if (recv.type !== "invocation_expression") return undefined;
    if (methodName(recv.childForFieldName("function"))?.name === method) return recv;
    cur = recv;
  }
  return undefined;
}

/** First `Prop = value` initializer assignment anywhere inside `n` (or its same-file variable initializer). */
function deepAssign(f: SitterFile, n: SyntaxNode, prop: string): SyntaxNode | undefined {
  let u = f.unwrap(n);
  if (u.type === "identifier") {
    const init = f.constNode(u.text);
    if (!init) return undefined;
    u = init;
  }
  let found: SyntaxNode | undefined;
  f.walk((x) => {
    if (found) return false;
    if (x.type === "assignment_expression" && x.parent?.type === "initializer_expression" && x.childForFieldName("left")?.text === prop) found = x.childForFieldName("right") ?? undefined;
  }, u);
  return found;
}

function topicOf(f: SitterFile, n: SyntaxNode): Pick<ProducerFact, "topic" | "confidence" | "reason" | "evidence"> {
  const r = f.resolve(n);
  const evidence = r.evidence?.length ? r.evidence : undefined;
  if (r.problems.length || r.text.includes("${")) return { topic: null, confidence: "dynamic", reason: r.problems.join("; ") || `topic not statically resolvable: ${n.text.slice(0, 60)}`, evidence };
  return { topic: r.text, confidence: r.notes.length ? "inferred" : "exact", reason: r.notes.length ? r.notes.join("; ") : undefined, evidence };
}

/** Subscribe argument: a string, a string collection (array / List initializer), or a const of those. */
function topicsOf(f: SitterFile, n: SyntaxNode, depth = 0): Pick<ConsumerFact, "topic" | "confidence" | "reason" | "evidence">[] {
  const u = f.unwrap(n);
  const init =
    u.type === "initializer_expression"
      ? u
      : u.type === "implicit_array_creation_expression" || u.type === "array_creation_expression"
        ? named(u).find((k) => k.type === "initializer_expression")
        : u.type === "object_creation_expression"
          ? (u.childForFieldName("initializer") ?? undefined)
          : undefined;
  if (init) return named(init).map((e) => topicOf(f, e));
  if (u.type === "identifier" && depth < 4) {
    const c = f.constNode(u.text);
    if (c && f.unwrap(c).type !== "identifier") {
      const cu = f.unwrap(c);
      if (/creation_expression|initializer_expression/.test(cu.type)) return topicsOf(f, c, depth + 1);
    }
  }
  return [topicOf(f, u)];
}

function messageType(cs: CsFile, typeArg: SyntaxNode | undefined, arg: SyntaxNode | undefined, at: SyntaxNode): string | null {
  if (typeArg) {
    const t = typeRef(typeArg);
    if (t) return cs.realName(t);
  }
  if (!arg) return null;
  const f = cs.f;
  let u = f.unwrap(arg);
  if (u.type === "identifier") {
    const e = cs.lookup(u.text, at);
    if (e?.typeNode && e.typeNode.type !== "implicit_type") {
      const t = typeRef(e.typeNode);
      if (t) return cs.realName(t);
    }
    if (e?.init) u = f.unwrap(e.init);
  }
  if (u.type === "object_creation_expression") return f.call(u)?.typeName ?? null;
  return null;
}

function httpRequest(cs: CsFile, arg: SyntaxNode, at: SyntaxNode): { verb: Verb; url?: SyntaxNode } {
  const f = cs.f;
  let u = f.unwrap(arg);
  let assigned: SyntaxNode[] = [];
  if (u.type === "identifier") {
    const name = u.text;
    const e = cs.lookup(name, at);
    if (e?.init) u = f.unwrap(e.init);
    // `req.Method = HttpMethod.Post`
    if (e) assigned = f.nodesOfType("assignment_expression", e.scope).filter((a) => a.startIndex < at.startIndex && a.childForFieldName("left")?.text === `${name}.Method` && cs.lookup(name, a) === e);
  }
  const made = creationOf(f, u);
  if (made?.c.typeName !== "HttpRequestMessage") return { verb: UNKNOWN_VERB };
  const { c } = made;
  const init = c.initializer ? f.objectEntries(c.initializer)?.entries : undefined;
  const arg0 = (i: number, name: string) => c.args[i] ?? c.kwargs.find(([k]) => k === name)?.[1];
  const url = init?.get("RequestUri") ?? arg0(1, "requestUri");
  const own = init?.get("Method") ?? arg0(0, "method");
  // `new HttpRequestMessage()` is a GET
  let verb: Verb = own ? methodOf(cs, own, at) : { method: "GET", notes: [] };
  const last = assigned[assigned.length - 1];
  if (last) {
    const value = last.childForFieldName("right");
    // an assignment in a branch may not have run
    const sure = enclosing(last, BLOCKS)?.id === enclosing(at, BLOCKS)?.id && last.parent?.parent?.type !== "if_statement" && last.parent?.type === "expression_statement" && /^(?:block|global_statement)$/.test(last.parent.parent?.type ?? "");
    const next = value ? methodOf(cs, value, last) : UNKNOWN_VERB;
    verb = sure || next.method === verb.method ? next : UNKNOWN_VERB;
  }
  return { verb, url: url ? uriArg(f, url) : undefined };
}

const BLOCKS = new Set(["block", "compilation_unit"]);

/** HTTP method expression; a local holding one (`var post = HttpMethod.Post`) is followed. */
function methodOf(cs: CsFile, node: SyntaxNode, at: SyntaxNode): Verb {
  const u = cs.f.unwrap(node);
  const e = u.type === "identifier" ? cs.lookup(u.text, at) : undefined;
  if (!e?.init || cs.assigns.has(u.text)) return verbOf(cs.f, u);
  const v = verbOf(cs.f, e.init);
  return v.notes.length ? v : { ...v, notes: [`const ${u.text}`] };
}

/** Combine HttpClient BaseAddress with a request URI (System.Uri semantics) and build the fact. */
function httpFact(cs: CsFile, { method, notes }: Verb, urlNode: SyntaxNode | undefined, base: Resolved | undefined, at: SyntaxNode): HttpCallFact {
  const f = cs.f;
  const loc = f.loc(at);
  if (!urlNode) return { method, path: null, confidence: "dynamic", reason: "HttpRequestMessage URI not statically resolvable", loc, framework: "httpclient" };
  const u = uriArg(f, urlNode);
  const rel = f.resolve(u);
  let r: Resolved;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(rel.text) || rel.text.startsWith("${")) r = rel;
  else if (rel.text.startsWith("/")) r = { ...rel, evidence: [...(rel.evidence ?? []), ...(base?.evidence ?? [])] };
  else if (!base) r = { ...rel, text: "${BaseAddress}/" + rel.text, problems: [...rel.problems, "HttpClient BaseAddress unknown"] };
  else if (base.problems.length || base.text.includes("${")) r = mergeRes([base, rel], (a, b) => (a ? a.replace(/\/?$/, "/") + b : b));
  else r = mergeRes([base, rel], (a, b) => (a ? a.replace(/[^/]*$/, "") + b : b));
  const t = toHttpTarget(r, u.text);
  return { method, path: t.path, confidence: notes.length && t.confidence === "exact" ? "inferred" : t.confidence, reason: [...t.reasons, ...notes].join("; ") || undefined, evidence: r.evidence?.length ? [...new Set(r.evidence)].sort() : undefined, loc, framework: "httpclient" };
}

/** EF Core DbSet usage on the outermost call of a chain -> synthetic DbSet call fact. */
function efUsage(cs: CsFile, n: SyntaxNode, ch: CsChain, rootInfo: Info | undefined, c: CallInfo, out: LangCallFact[]): void {
  const p = n.parent;
  if (p && (p.type === "member_access_expression" || p.type === "conditional_access_expression") && p.parent?.type === "invocation_expression") return;
  if (ch.creation || !ch.path.length) return;
  const idx = cs.idx;
  let ctxClass: string | undefined;
  let path = ch.path;
  let prop: string | undefined;
  if (rootInfo?.fact?.ctorName === "DbContext" && rootInfo.type) {
    ctxClass = rootInfo.type;
    prop = path[0];
  } else {
    // inside the DbContext: `LedgerEntries.Add(..)` / `this.LedgerEntries.Add(..)`
    const cls = enclosing(n, CLASS_TYPES)?.childForFieldName("name")?.text;
    const bare = ch.root.replace(/^this\./, "");
    if (cls && idx.contexts.get(cls)?.has(bare)) {
      ctxClass = cls;
      prop = bare;
      path = [bare, ...path];
    } else if (cls && idx.contexts.has(cls) && ch.root === "Set") {
      ctxClass = cls;
      prop = "Set";
      path = ["Set", ...path];
    }
  }
  if (!ctxClass || !prop) return;
  let entity: string | undefined;
  let setProp: string | undefined;
  if (prop === "Set") {
    const m = /\bSet\s*<\s*([\w.]+)\s*>\s*\(/.exec(n.text);
    entity = m ? lastSeg(m[1]) : undefined;
  } else {
    entity = idx.contexts.get(ctxClass)?.get(prop);
    if (!entity) return;
    setProp = prop;
  }
  if (path.length < 2) return;
  const tbl = tableFor(idx, ctxClass, entity, setProp);
  if (!tbl) return;
  const f = cs.f;
  // `db.Orders.FromSqlRaw("EXEC p")` reads the procedure's result, not the table: calleePath [.., "StoredProcedure"]
  const raw = path.find((m) => /^FromSql/.test(m));
  const source = raw ? (path[path.length - 1] === raw ? n : innerCall(f, n, raw)) : undefined;
  const rc = source ? f.call(source) : undefined;
  const procedure = rc ? sqlCallText(f, rc.args, rc.kwargs)?.procedure : undefined;
  out.push({
    root: ch.root,
    binding: { name: ch.root, module: EF, importedName: "DbSet", ctorName: "DbSet", ctorArgs: [new TextView(tbl.table, tbl.notes)], origin: "derived" },
    calleePath: procedure ? [prop, "StoredProcedure"] : path,
    args: c.args.map((a) => f.view(a)),
    ...(procedure ? { kwargs: { StoredProcedure: procedure } } : c.kwargs.length ? { kwargs: kwargsRecord(f, c) } : {}),
    isNew: false,
    loc: f.loc(n),
  });
}

// ------------------------------------------------------------------ registration

registerLanguage({
  id: "cs",
  extensions: [".cs"],
  grammar: "c_sharp",
  hooks: HOOKS,
  extractFile({ file, abs, rel, service, ctx }) {
    return extractCs(file, abs, rel, service, ctx);
  },
});
