import { registerLanguage } from "./registry.js";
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
 *             DbSet property name (EF convention => inferred). (The fact IR has no data facts, so table
 *             access goes through rules/dotnet.yaml `efcore-*` rules.)
 *
 * Semantic facts (factsToGraph):
 *   routes     ASP.NET Core controllers: class `[Route]` (+ `[controller]` = class name minus
 *              "Controller", LOWER-CASED; `[action]` = method name minus "Async", lower-cased; `[area]`)
 *              joined with `[HttpGet|Post|Put|Delete|Patch|Head|Options("tpl")]` / method `[Route]`
 *              (`/` or `~/` templates are absolute). Minimal APIs: `X.MapGet|MapPost|MapPut|MapDelete|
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
 * Known gaps (grammar tree-sitter-wasms 0.1.13): C# 12 primary constructors on classes and collection
 * expressions (`["a","b"]`) do not parse; conventional (non-attribute) MVC routing is not modelled;
 * route prefixes passed through helper methods (`MapLedger(this IEndpointRouteBuilder g)`) are lost;
 * types from SDKs not in the table need a fully-qualified name or a single non-System `using`.
 */

type Resolved = ReturnType<ArgView["resolveString"]>;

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
};

const HTTP_METHODS: Record<string, string> = {
  GetAsync: "GET", GetStringAsync: "GET", GetStreamAsync: "GET", GetByteArrayAsync: "GET", GetFromJsonAsync: "GET",
  PostAsync: "POST", PostAsJsonAsync: "POST",
  PutAsync: "PUT", PutAsJsonAsync: "PUT",
  PatchAsync: "PATCH", PatchAsJsonAsync: "PATCH",
  DeleteAsync: "DELETE", DeleteFromJsonAsync: "DELETE",
};
const MAP_METHODS: Record<string, string> = { MapGet: "GET", MapPost: "POST", MapPut: "PUT", MapDelete: "DELETE", MapPatch: "PATCH", Map: "ANY" };
const VERB_ATTRS: Record<string, string> = { HttpGet: "GET", HttpPost: "POST", HttpPut: "PUT", HttpDelete: "DELETE", HttpPatch: "PATCH", HttpHead: "HEAD", HttpOptions: "OPTIONS" };
const CLASS_TYPES = new Set(["class_declaration", "record_declaration", "struct_declaration", "interface_declaration"]);
const SCOPE_TYPES = new Set(["block", "method_declaration", "constructor_declaration", "lambda_expression", "local_function_statement", "accessor_declaration", "anonymous_method_expression"]);

// ------------------------------------------------------------------ small helpers

const emptyRes = (text = ""): Resolved => ({ text, notes: [], problems: [], evidence: [] });
const lastSeg = (s: string) => s.slice(s.lastIndexOf(".") + 1);
const stripAttr = (s: string) => lastSeg(s).replace(/Attribute$/, "");

interface TypeRef {
  name: string;
  qualifier?: string;
  typeArgs: SyntaxNode[];
}

/** Simple name / qualifier / type args of a type node (identifier, generic_name, qualified_name, nullable_type...). */
function typeRef(t: SyntaxNode | null | undefined): TypeRef | undefined {
  if (!t) return undefined;
  if (t.type === "nullable_type") return typeRef(t.namedChild(0));
  if (t.type === "identifier") return { name: t.text, typeArgs: [] };
  if (t.type === "generic_name") {
    const id = named(t).find((c) => c.type === "identifier");
    const tal = named(t).find((c) => c.type === "type_argument_list");
    return id ? { name: id.text, typeArgs: named(tal) } : undefined;
  }
  if (t.type === "qualified_name" || t.type === "alias_qualified_name") {
    const kids = named(t);
    const right = typeRef(kids[kids.length - 1]);
    if (!right) return undefined;
    const q = t.text.slice(0, t.text.length - kids[kids.length - 1].text.length).replace(/\.\s*$/, "").replace(/^global::/, "");
    return { ...right, qualifier: q || undefined };
  }
  return undefined;
}

function enclosing(n: SyntaxNode, types: Set<string>): SyntaxNode | undefined {
  for (let p = n.parent; p; p = p.parent) if (types.has(p.type)) return p;
  return undefined;
}

function attributes(decl: SyntaxNode): { name: string; args: SyntaxNode[]; namedArgs: Map<string, SyntaxNode>; node: SyntaxNode }[] {
  const out: { name: string; args: SyntaxNode[]; namedArgs: Map<string, SyntaxNode>; node: SyntaxNode }[] = [];
  for (const al of named(decl)) {
    if (al.type !== "attribute_list") continue;
    for (const a of named(al)) {
      if (a.type !== "attribute") continue;
      const nm = a.childForFieldName("name");
      const args: SyntaxNode[] = [];
      const namedArgs = new Map<string, SyntaxNode>();
      for (const aa of named(named(a).find((c) => c.type === "attribute_argument_list"))) {
        if (aa.type !== "attribute_argument") continue;
        const kids = named(aa);
        const key = kids.find((k) => k.type === "name_equals" || k.type === "name_colon");
        const val = kids.filter((k) => k !== key).pop();
        if (!val) continue;
        if (key) namedArgs.set((named(key)[0] ?? key).text.replace(/[:=]\s*$/, ""), val);
        else args.push(val);
      }
      if (nm) out.push({ name: stripAttr(nm.text.replace(/<[\s\S]*$/, "")), args, namedArgs, node: a });
    }
  }
  return out;
}

function baseTypes(cls: SyntaxNode): TypeRef[] {
  const bl = cls.childForFieldName("bases") ?? named(cls).find((c) => c.type === "base_list");
  const out: TypeRef[] = [];
  for (const b of named(bl)) {
    const t = typeRef(b.type === "primary_constructor_base_type" ? b.namedChild(0) : b);
    if (t) out.push(t);
  }
  return out;
}

function joinPath(a: string, b: string): string {
  if (!a) return b;
  if (!b) return a;
  return a.replace(/\/+$/, "") + "/" + b.replace(/^\/+/, "");
}

function mergeRes(parts: Resolved[], join: (a: string, b: string) => string = joinPath): Resolved {
  const out = emptyRes();
  for (const p of parts) {
    out.text = join(out.text, p.text);
    out.notes.push(...p.notes);
    out.problems.push(...p.problems);
    out.evidence!.push(...(p.evidence ?? []));
  }
  return out;
}

/** A synthetic string ArgView (EF Core table names). */
class TextView implements ArgView {
  constructor(
    readonly text: string,
    private readonly notes: string[],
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

const HOOKS: SitterHooks = {
  resolve(file, node) {
    const n = file.unwrap(node);
    if (n.type !== "element_access_expression" && n.type !== "invocation_expression") return undefined;
    const key = configKey(file, n);
    if (key === undefined) return undefined;
    const hit = configLookup(file.ctx, file.abs, key);
    if (hit) return hit;
    return { text: "${" + lastSeg(key.replace(/:/g, ".")) + "}", notes: [], problems: [`unresolved config key: ${key}`], evidence: [] };
  },
};

// ------------------------------------------------------------------ scan-wide index (EF Core, typed clients)

interface CsIndex {
  /** Entity class -> [Table("x")]. */
  tableAttr: Map<string, string>;
  /** Entity class -> ToTable("x"). */
  toTable: Map<string, string>;
  /** DbContext class -> DbSet property -> entity class. */
  contexts: Map<string, Map<string, string>>;
  /** Typed / named HttpClient -> resolved BaseAddress. */
  typedBase: Map<string, Resolved>;
  namedBase: Map<string, Resolved>;
  /** DynamoDB object-persistence model class -> [DynamoDBTable("x")]. */
  dynamoTable: Map<string, string>;
}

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
  const idx: CsIndex = { tableAttr: new Map(), toTable: new Map(), contexts: new Map(), typedBase: new Map(), namedBase: new Map(), dynamoTable: new Map() };
  const bases = new Map<string, string[]>();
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
    if (!/\bTable\b|ToTable|DbSet|DbContext|AddHttpClient|DynamoDBTable/.test(source)) continue;
    const tree = PARSER.parse(source);
    if (!tree) continue;
    try {
      const file = new SitterFile(ctx, abs, ctx.relPath(abs), source, "cs", tree, HOOKS);
      file.walk((n) => {
        if (CLASS_TYPES.has(n.type)) {
          const name = n.childForFieldName("name")?.text;
          if (!name) return;
          const bt = baseTypes(n);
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
            if (t) firstWins(idx.tableAttr, name, t);
          }
          // IEntityTypeConfiguration<E> { builder.ToTable("x") }
          const etc = bt.find((b) => b.name === "IEntityTypeConfiguration" && b.typeArgs.length === 1);
          if (etc) {
            const ent = typeRef(etc.typeArgs[0])?.name;
            for (const inv of file.nodesOfType("invocation_expression", n)) {
              const c = file.call(inv);
              if (ent && c?.chain?.path[c.chain.path.length - 1] === "ToTable" && c.args[0]) {
                const t = file.stringLiteral(c.args[0]);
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
        // modelBuilder.Entity<E>().ToTable("x")
        if (mname === "ToTable" && c.args[0] && fn?.type === "member_access_expression") {
          const recv = file.unwrap(fn.childForFieldName("expression")!);
          const rfn = recv.type === "invocation_expression" ? recv.childForFieldName("function") : null;
          const rname = rfn?.type === "member_access_expression" ? rfn.childForFieldName("name") : null;
          if (rname?.type === "generic_name" && named(rname)[0]?.text === "Entity") {
            const ent = typeRef(named(named(rname).find((x) => x.type === "type_argument_list"))[0])?.name;
            const t = file.stringLiteral(c.args[0]);
            if (ent && t) firstWins(idx.toTable, ent, t);
          }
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
      tree.delete();
    }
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

function getIndex(ctx: ExtractContext): CsIndex {
  let idx = indexCache.get(ctx);
  if (!idx) {
    idx = buildIndex(ctx);
    indexCache.set(ctx, idx);
  }
  return idx;
}

/** Table for an EF entity: [Table] > ToTable > DbSet property name (convention, inferred). */
function tableFor(idx: CsIndex, entity: string | undefined, prop: string | undefined): { table: string; notes: string[] } | undefined {
  if (entity && idx.tableAttr.has(entity)) return { table: idx.tableAttr.get(entity)!, notes: [] };
  if (entity && idx.toTable.has(entity)) return { table: idx.toTable.get(entity)!, notes: [] };
  if (prop) return { table: prop, notes: [`EF Core convention: table name from DbSet property ${prop}`] };
  if (entity) return { table: entity, notes: [`EF Core convention: table name from entity ${entity}`] };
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
  group?: Resolved;
  /** HttpClient BaseAddress. */
  base?: Resolved;
}

class CsFile {
  readonly usings: string[] = [];
  readonly aliases = new Map<string, string>();
  readonly entries: Entry[] = [];
  readonly byName = new Map<string, Entry[]>();
  readonly ns: string | undefined;
  /** Assignments `x.BaseAddress = e` by variable name (last wins). */
  readonly baseAssign = new Map<string, SyntaxNode>();
  /** Plain assignments `x = e` / `this.x = e` by target name (fields assigned in a constructor). */
  readonly assigns = new Map<string, SyntaxNode[]>();

  constructor(
    readonly f: SitterFile,
    readonly idx: CsIndex,
  ) {
    let ns: string | undefined;
    f.walk((n) => {
      if ((n.type === "namespace_declaration" || n.type === "file_scoped_namespace_declaration") && !ns) ns = n.childForFieldName("name")?.text;
    });
    this.ns = ns;
  }

  hasUsing(ns: string): boolean {
    return this.usings.some((u) => u === ns || u.startsWith(ns + ".") || ns.startsWith(u + "."));
  }

  /** Namespace of a type, or undefined. */
  moduleOf(t: TypeRef, fallback = true): string | undefined {
    if (t.qualifier) {
      const head = t.qualifier.split(".")[0];
      const al = this.aliases.get(head);
      return al ? [al, ...t.qualifier.split(".").slice(1)].join(".") : t.qualifier;
    }
    const al = this.aliases.get(t.name);
    if (al && al.includes(".")) return al.slice(0, al.lastIndexOf("."));
    if (this.idx.contexts.has(t.name)) return EF;
    const usingExactly = (ns: string) => this.usings.some((u) => u === ns || u.startsWith(ns + "."));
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

  /** Info of an expression (variable initializer / call receiver). */
  infoOfExpr(expr: SyntaxNode, at: SyntaxNode): Info | undefined {
    const f = this.f;
    const n = f.unwrap(expr);
    if (n.type === "identifier") {
      const e = this.lookup(n.text, at);
      if (e) return this.infoOf(e);
      return this.staticInfo(n.text);
    }
    if (n.type === "member_access_expression" && n.childForFieldName("expression")?.type === "this_expression") {
      const e = this.lookup(n.childForFieldName("name")?.text ?? "", at);
      return e ? this.infoOf(e) : undefined;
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
      const r = this.infoOfExpr(recv, at);
      if (!r) {
        // fluent chains on a group (`app.MapGroup("/x").WithTags("t")`)
        return undefined;
      }
      if (r.group && !r.fact) return { typeArgs: 0, group: r.group };
      const recvU = f.unwrap(recv);
      const isStatic = recvU.type === "identifier" && !this.lookup(recvU.text, at);
      let type = r.type;
      if (DERIVED_TYPE[method]) type = DERIVED_TYPE[method];
      else if (method === "Build" && type && /Builder$/.test(type)) type = type === "WebApplicationBuilder" ? "WebApplication" : `I${type.replace(/Builder$/, "")}`;
      const out: Info = { type, typeArgs: r.typeArgs, module: r.module, group: r.group };
      if (r.fact) {
        out.fact = isStatic
          ? { ...r.fact, ctorArgs: c.args.map((a) => f.view(resourceArg(f, a))), ...(c.kwargs.length ? { ctorKwargs: kwargsRecord(f, c) } : {}), origin: "factory" }
          : { ...r.fact, origin: r.fact.origin === "new" && method === "Build" ? "new" : "derived" };
        // MongoDB: the collection handle carries the collection name
        if (method === "GetCollection" && r.module?.startsWith("MongoDB.")) {
          out.type = "IMongoCollection";
          out.fact = { ...out.fact, ctorName: "IMongoCollection", ctorArgs: c.args.map((a) => f.view(a)) };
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

  /** MapGroup prefix of a route receiver expression. */
  groupPrefix(expr: SyntaxNode): Resolved {
    const f = this.f;
    const n = f.unwrap(expr);
    if (n.type === "identifier") {
      const e = this.lookup(n.text, n);
      return (e && this.infoOf(e)?.group) || emptyRes();
    }
    if (n.type === "invocation_expression") {
      const fn = n.childForFieldName("function");
      if (fn?.type !== "member_access_expression") return emptyRes();
      const recv = fn.childForFieldName("expression")!;
      const method = fn.childForFieldName("name")?.text;
      const before = this.groupPrefix(recv);
      if (method === "MapGroup") {
        const c = f.call(n);
        const a = c?.args[0];
        return a ? mergeRes([before, f.resolve(a)]) : before;
      }
      return before;
    }
    return emptyRes();
  }
}

/** Member chain with C# extras: `?.` conditional access and inline `new T(...)` roots. */
interface CsChain {
  root: string;
  path: string[];
  /** Inline `new T(...)` root. */
  creation?: SyntaxNode;
}

function csChain(file: SitterFile, expr: SyntaxNode): CsChain | undefined {
  const path: string[] = [];
  let cur = file.unwrap(expr);
  for (let i = 0; i < 100; i++) {
    const t = cur.type;
    if (t === "member_access_expression") {
      const nm = cur.childForFieldName("name");
      path.unshift(nm ? (nm.type === "generic_name" ? (named(nm)[0]?.text ?? nm.text) : nm.text) : "");
      cur = file.unwrap(cur.childForFieldName("expression")!);
    } else if (t === "conditional_access_expression") {
      const mb = named(cur).find((c) => c.type === "member_binding_expression");
      const nm = mb?.childForFieldName("name");
      if (nm) path.unshift(nm.type === "generic_name" ? (named(nm)[0]?.text ?? nm.text) : nm.text);
      const cond = cur.childForFieldName("condition");
      if (!cond) return undefined;
      cur = file.unwrap(cond);
    } else if (t === "invocation_expression") {
      const fn = cur.childForFieldName("function");
      if (!fn) return undefined;
      cur = file.unwrap(fn);
    } else if (t === "identifier") {
      return { root: cur.text, path };
    } else if (t === "generic_name") {
      return { root: named(cur)[0]?.text ?? cur.text, path };
    } else if (t === "this_expression") {
      if (!path.length) return undefined;
      return { root: `this.${path[0]}`, path: path.slice(1) };
    } else if (t === "object_creation_expression") {
      const ty = cur.childForFieldName("type");
      if (!ty) return undefined;
      return { root: ty.text.replace(/<[\s\S]*$/, "").split(".")[0], path, creation: cur };
    } else if (t === "qualified_name") {
      const segs = cur.text.split(".");
      return { root: segs[0], path: [...segs.slice(1), ...path] };
    } else return undefined;
  }
  return undefined;
}

function methodName(fn: SyntaxNode | null): { name: string; typeArg?: SyntaxNode; recv?: SyntaxNode } | undefined {
  if (!fn) return undefined;
  let nm: SyntaxNode | null = null;
  let recv: SyntaxNode | undefined;
  if (fn.type === "member_access_expression") {
    nm = fn.childForFieldName("name");
    recv = fn.childForFieldName("expression") ?? undefined;
  } else if (fn.type === "conditional_access_expression") {
    nm = named(fn).find((c) => c.type === "member_binding_expression")?.childForFieldName("name") ?? null;
    recv = fn.childForFieldName("condition") ?? undefined;
  } else if (fn.type === "identifier" || fn.type === "generic_name") nm = fn;
  if (!nm) return undefined;
  if (nm.type === "generic_name") {
    const id = named(nm)[0];
    const ta = named(named(nm).find((x) => x.type === "type_argument_list"))[0];
    return { name: id?.text ?? "", typeArg: ta, recv };
  }
  return { name: nm.text, recv };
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
  const root = f.root;

  // ---------------------------------------------------------------- pass 1: usings + declarations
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
        cs.aliases.set(local, module);
        facts.bindings.push({ name: local, module, importedName: "*", ctorArgs: [], origin: "import" });
      } else if (!isStatic) cs.usings.push(module);
      facts.imports.push(imp);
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
        if (id) cs.add({ name: id.text, scope: cls, decl: d, typeNode: ty ?? undefined, init: eq?.namedChild(0) ?? undefined, cls: cls.childForFieldName("name")?.text });
      }
      return;
    }
    if (t === "property_declaration") {
      const cls = enclosing(n, CLASS_TYPES);
      const id = n.childForFieldName("name");
      const ty = n.childForFieldName("type");
      if (cls && id && ty) cs.add({ name: id.text, scope: cls, decl: n, typeNode: ty, cls: cls.childForFieldName("name")?.text });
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
      cs.add({ name: id.text, scope, decl: n, typeNode: ty ?? undefined, cls: cls?.childForFieldName("name")?.text });
      return;
    }
    if (t === "variable_declarator" && n.parent?.type === "variable_declaration" && n.parent.parent?.type !== "field_declaration" && n.parent.parent?.type !== "event_field_declaration") {
      const id = named(n).find((k) => k.type === "identifier");
      const eq = named(n).find((k) => k.type === "equals_value_clause");
      const ty = n.parent.childForFieldName("type");
      const scope = enclosing(n, new Set(["block", "lambda_expression", "compilation_unit", "switch_section"])) ?? root;
      const cls = enclosing(n, CLASS_TYPES);
      if (id) cs.add({ name: id.text, scope, decl: n, typeNode: ty ?? undefined, init: eq?.namedChild(0) ?? undefined, cls: cls?.childForFieldName("name")?.text });
      return;
    }
    if (t === "assignment_expression") {
      const l = n.childForFieldName("left");
      const r = n.childForFieldName("right");
      if (l?.type === "member_access_expression" && l.childForFieldName("name")?.text === "BaseAddress" && r) {
        const recv = l.childForFieldName("expression");
        const name = recv?.type === "identifier" ? recv.text : recv?.type === "member_access_expression" && recv.childForFieldName("expression")?.type === "this_expression" ? recv.childForFieldName("name")?.text : undefined;
        if (name && !enclosing(n, new Set(["lambda_expression"]))) cs.baseAssign.set(name, uriArg(f, r));
      }
      if (l && r && n.parent?.type !== "initializer_expression" && !enclosing(n, new Set(["lambda_expression"]))) {
        const name = l.type === "identifier" ? l.text : l.type === "member_access_expression" && l.childForFieldName("expression")?.type === "this_expression" ? l.childForFieldName("name")?.text : undefined;
        const op = n.children.find((c) => c && (c.type === "assignment_operator" || !c.isNamed))?.text;
        if (name && op === "=") cs.assigns.set(name, [...(cs.assigns.get(name) ?? []), r]);
      }
    }
  });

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
  const efCalls: LangCallFact[] = [];
  const creations: { pos: number; c: LangCreationFact }[] = [];
  f.walk((n) => {
    if (n.type === "object_creation_expression") {
      const c = f.call(n);
      const ty = n.childForFieldName("type");
      if (c && ty) {
        const info = cs.staticInfo(ty.text, c.args.length ? c.args : c.initializer ? [c.initializer] : [], "new", c);
        if (info?.fact) {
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
        if (recv?.type === "identifier" && !cs.lookup(recv.text, init)) {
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
      controllerRoutes(cs, n, facts.routes);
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
      if (ch.creation) {
        const cc = f.call(ch.creation);
        const ty = ch.creation.childForFieldName("type");
        info = cc && ty ? cs.staticInfo(ty.text, cc.args.length ? cc.args : cc.initializer ? [cc.initializer] : [], "new", cc) : undefined;
      } else info = lookupFact(ch.root, n);
      if (info?.fact) {
        let binding = info.fact;
        let calleePath = ch.path;
        // inline `db.GetCollection<T>("users").Find(..)`: the collection handle starts at GetCollection
        const gi = binding.module.startsWith("MongoDB.") ? ch.path.lastIndexOf("GetCollection") : -1;
        if (gi >= 0 && gi < ch.path.length - 1) {
          const inner = innerCall(f, n, "GetCollection");
          const ic = inner ? f.call(inner) : undefined;
          if (ic) {
            binding = { ...binding, ctorName: "IMongoCollection", ctorArgs: ic.args.map((a) => f.view(a)), origin: "derived" };
            calleePath = ch.path.slice(gi + 1);
          }
        }
        const last = ch.path[ch.path.length - 1] ?? "";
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
        const args = callArgs(f, c, PARAM_ORDER[binding.module]?.[last]);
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
      const pathRes = f.resolve(c.args[0]);
      // `Map(...)` is a common name (AutoMapper): require a literal-ish path there
      if (mn.name === "Map" && (pathRes.problems.length || !pathRes.text.startsWith("/"))) return;
      const r = mergeRes([cs.groupPrefix(mn.recv), pathRes]);
      const tgt = toHttpTarget(r, c.args[0].text, true);
      const methods = mn.name === "MapMethods" ? listStrings(f, c.args[1]) ?? ["ANY"] : [MAP_METHODS[mn.name]];
      for (const m of methods) {
        facts.routes.push({ method: m, path: tgt.path, confidence: tgt.confidence, reason: tgt.reasons.join("; ") || undefined, evidence: r.evidence?.length ? r.evidence : undefined, loc: f.loc(n), framework: "aspnet-minimal" });
      }
      return;
    }

    // HttpClient
    const isHttp = recvInfo?.type === "HttpClient" || (unbound && /http/i.test(recvText));
    if (isHttp && (mn.name in HTTP_METHODS || mn.name === "SendAsync" || mn.name === "Send") && c.args[0]) {
      let method = HTTP_METHODS[mn.name];
      let urlNode: SyntaxNode | undefined = c.args[0];
      if (!method) {
        const req = httpRequest(cs, c.args[0], n);
        method = req.method;
        urlNode = req.url;
      }
      facts.httpCalls.push(httpFact(cs, method, urlNode, recvInfo?.base, n));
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

function listStrings(f: SitterFile, n: SyntaxNode): string[] | undefined {
  const u = f.unwrap(n);
  const init = u.type === "initializer_expression" ? u : named(u).find((k) => k.type === "initializer_expression");
  if (!init) return undefined;
  const out: string[] = [];
  for (const e of named(init)) {
    const s = f.stringLiteral(e);
    if (s === undefined) return undefined;
    out.push(s);
  }
  return out;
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

function httpRequest(cs: CsFile, arg: SyntaxNode, at: SyntaxNode): { method: string; url?: SyntaxNode } {
  const f = cs.f;
  let u = f.unwrap(arg);
  if (u.type === "identifier") {
    const e = cs.lookup(u.text, at);
    if (e?.init) u = f.unwrap(e.init);
  }
  if (u.type !== "object_creation_expression" || f.call(u)?.typeName !== "HttpRequestMessage") return { method: "ANY" };
  const c = f.call(u)!;
  const init = c.initializer ? f.objectEntries(c.initializer)?.entries : undefined;
  const mNode = c.args[0] ?? init?.get("Method");
  const url = c.args[1] ?? init?.get("RequestUri");
  let method = "ANY";
  if (mNode) {
    const mu = f.unwrap(mNode);
    if (mu.type === "member_access_expression") method = (mu.childForFieldName("name")?.text ?? "ANY").toUpperCase();
    else if (mu.type === "object_creation_expression") {
      const s = f.call(mu)?.args[0];
      method = (s ? f.stringLiteral(s) : undefined)?.toUpperCase() ?? "ANY";
    }
  }
  return { method, url: url ? uriArg(f, url) : undefined };
}

/** Combine HttpClient BaseAddress with a request URI (System.Uri semantics) and build the fact. */
function httpFact(cs: CsFile, method: string, urlNode: SyntaxNode | undefined, base: Resolved | undefined, at: SyntaxNode): HttpCallFact {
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
  return { method, path: t.path, confidence: t.confidence, reason: t.reasons.join("; ") || undefined, evidence: r.evidence?.length ? [...new Set(r.evidence)].sort() : undefined, loc, framework: "httpclient" };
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
  const tbl = tableFor(idx, entity, setProp);
  if (!tbl) return;
  const f = cs.f;
  out.push({
    root: ch.root,
    binding: { name: ch.root, module: EF, importedName: "DbSet", ctorName: "DbSet", ctorArgs: [new TextView(tbl.table, tbl.notes)], origin: "derived" },
    calleePath: path,
    args: c.args.map((a) => f.view(a)),
    ...(c.kwargs.length ? { kwargs: kwargsRecord(f, c) } : {}),
    isNew: false,
    loc: f.loc(n),
  });
}

/** ASP.NET Core attribute routing for one class. */
function controllerRoutes(cs: CsFile, cls: SyntaxNode, out: RouteFact[]): void {
  const f = cs.f;
  const clsName = cls.childForFieldName("name")?.text ?? "";
  const clsAttrs = attributes(cls);
  const isController = /Controller$/.test(clsName) || clsAttrs.some((a) => a.name === "ApiController" || a.name === "Controller") || baseTypes(cls).some((b) => /^(?:Controller|ControllerBase)$/.test(b.name));
  const body = cls.childForFieldName("body");
  const methods = named(body).filter((m) => m.type === "method_declaration");
  if (!methods.some((m) => attributes(m).some((a) => a.name in VERB_ATTRS))) return;
  const area = clsAttrs.find((a) => a.name === "Area")?.args[0];
  const areaName = area ? f.stringLiteral(area) : undefined;
  const ctrl = clsName.replace(/Controller$/, "").toLowerCase();
  const tmpl = (a: SyntaxNode | undefined): Resolved | undefined => (a && f.view(a).isStringLike() ? f.resolve(a) : undefined);
  const classRoutes = clsAttrs.filter((a) => a.name === "Route").map((a) => tmpl(a.args[0] ?? a.namedArgs.get("template")) ?? emptyRes());
  for (const m of methods) {
    const attrs = attributes(m);
    const verbs = attrs.filter((a) => a.name in VERB_ATTRS);
    if (!verbs.length) continue;
    const action = (m.childForFieldName("name")?.text ?? "").replace(/Async$/, "").toLowerCase();
    const methodRoutes = attrs.filter((a) => a.name === "Route").map((a) => tmpl(a.args[0] ?? a.namedArgs.get("template")) ?? emptyRes());
    for (const v of verbs) {
      const own = tmpl(v.args[0] ?? v.namedArgs.get("template"));
      const templates = own ? [own] : methodRoutes.length ? methodRoutes : [emptyRes()];
      for (const t of templates) {
        const absolute = /^~?\//.test(t.text);
        const prefixes = absolute ? [emptyRes()] : classRoutes.length ? classRoutes : [emptyRes()];
        for (const pre of prefixes) {
          const loc = f.loc(v.node);
          if (!absolute && !classRoutes.length && !own && !methodRoutes.length) {
            if (isController) out.push({ method: VERB_ATTRS[v.name], path: null, confidence: "dynamic", reason: `conventional routing not modelled (${clsName}.${m.childForFieldName("name")?.text})`, loc, framework: "aspnet-mvc" });
            continue;
          }
          const joined = mergeRes([pre, { ...t, text: t.text.replace(/^~/, "") }]);
          joined.text = joined.text.replace(/\[controller\]/gi, ctrl).replace(/\[action\]/gi, action).replace(/\[area\]/gi, (areaName ?? "[area]").toLowerCase());
          if (!joined.text.startsWith("/") && !joined.text.startsWith("${")) joined.text = "/" + joined.text;
          const tgt = toHttpTarget(joined, `${clsName}.${m.childForFieldName("name")?.text}`, true);
          out.push({ method: VERB_ATTRS[v.name], path: tgt.path, confidence: tgt.confidence, reason: tgt.reasons.join("; ") || undefined, evidence: joined.evidence?.length ? joined.evidence : undefined, loc, framework: "aspnet-mvc" });
        }
      }
    }
  }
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
