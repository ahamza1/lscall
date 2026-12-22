import { registerLanguage } from "./registry.js";
import { kwargsRecord, named, type SitterFile, type SyntaxNode } from "./sitter.js";
import { ELASTIC_REPO_BASES, jvmIndex, MONGO_REPO_BASES, pick, type JvmIndex } from "./jvm-index.js";
import {
  annotationsOf,
  classLiteral,
  elements,
  emptyResolved,
  enclosingClass,
  entityTable,
  findClass,
  httpCall,
  importOf,
  isClassLiteral,
  isLambda,
  isOverride,
  lastSeg,
  LiteralView,
  mergeResolved,
  methodName,
  nestedAnnotations,
  reportGap,
  ResolvedView,
  stepsOf,
  topicFact,
  unitOf,
  upperFirst,
  urlOf,
  type Ann,
  type Jvm,
  type Step,
  type TypeInfo,
} from "./jvm-ast.js";
import { alternatives, possibleValues, resolveAll, viewNode } from "./jvm-branches.js";
import { jaxRsClient } from "./jvm-jaxrs-client.js";
import { callbackBinding, connectionBinding, implicitJdbc, jdbcChain, jdbcType, storedProcedures } from "./jvm-jdbc.js";
import { kotlinProperty, scopesOf, valueOf, type Decl } from "./jvm-scope.js";
import { injectValue, jvmHooks } from "./jvm-config.js";
import { jaxRs } from "./jvm-rest.js";
import { jms } from "./jvm-jms.js";
import { misreadDeclarations, repairKotlin } from "./jvm-kotlin.js";
import { ktor } from "./jvm-ktor.js";
import { httpClients } from "./jvm-http-clients.js";
import { ANY_METHOD, httpMethods, withMethod } from "./jvm-methods.js";
import { routerFunctions } from "./jvm-router-functions.js";
import { spring } from "./jvm-spring.js";
import { reactiveMessaging } from "./jvm-reactive.js";
import type { Resolved } from "../ts-shared.js";
import type { ArgView, LangBindingFact, LangCreationFact, LangFileFacts, LanguageExtractInput, LanguageFactExtractor } from "./types.js";

/**
 * Java + Kotlin fact extractor (Phase 3, M3). Registers two extractors ("java" / grammar java and
 * "kotlin" / grammar kotlin) sharing one implementation; grammar differences are confined to the
 * adapters in jvm-ast.ts. Further framework semantics live beside this file: jvm-rest.ts (JAX-RS, MicroProfile
 * REST clients), jvm-reactive.ts (reactive messaging), jvm-jms.ts (JMS API, @MessageDriven, Camel),
 * jvm-jaxrs-client.ts, jvm-branches.ts (SQL chosen by a
 * branch), jvm-ktor.ts and jvm-jdbc.ts (connection chains and callbacks, StoredProcedure subclasses).
 * Names are looked up lexically (jvm-scope.ts): the innermost declaration wins, also when its type is unknown.
 *
 * Rule-matcher facts (rules/jvm.yaml, `languages: [java, kotlin]`):
 * - imports: `import a.b.C` -> { module: "a.b" (package path), importedName: "C", local: "C" };
 *   `import a.b.*` -> namespace; Kotlin `import a.b.C as D` -> local D.
 * - bindings: every import (origin import); typed fields / constructor & method params / locals /
 *   Kotlin class params & properties whose type resolves to an import (origin inject, ctorName = the
 *   type's simple name, module = the import's package — so rules match by `constructor`);
 *   `new T(..)` / Kotlin `T(..)` (origin new); `Imported.factory(..)` (origin factory); calls on
 *   another binding (origin derived; a declared, imported type wins over the inherited constructor).
 *   Spring Data repositories (`interface XRepository extends JpaRepository<E, ID>`, any file of the
 *   scan) bind as { module: org.springframework.data.repository, ctorName: <base, e.g. JpaRepository>,
 *   ctorArgs: [<E's table>] } so `ctorArg0` captures the table. Quarkus Panache entities (the class and its
 *   instances) and repositories bind the same way with module io.quarkus.panache.
 * - calls: every call rooted at a binding (`this.x` roots too). AWS-SDK-v2-style builder arguments
 *   (`X.builder().bucket("b").key(k).build()`, or a `b -> b.bucket("b")` lambda) are exposed as kwargs
 *   (`kwarg:bucket`), Kotlin named args natively.
 * - creations: `new T(..)` of imported types, plus one synthetic creation per JPA `@Entity` class
 *   ({ module: jakarta|javax.persistence, ctorName: "Entity", args: [<table>] }), per
 *   @NamedStoredProcedureQuery and per Spring Data @Procedure (args: [<procedure>]).
 *
 * Framework semantics (-> factsToGraph):
 * - Spring MVC/WebFlux routes (jvm-spring.ts; functional endpoints: jvm-router-functions.ts): @RestController/@Controller
 *   (any concrete class with mapping annotations, its own or inherited), application base path, class-level @RequestMapping prefix(es), @Get/Post/Put/Delete/PatchMapping, @RequestMapping(method =
 *   RequestMethod.X | {..}), value/path attributes, arrays (cross product). Feign `@FeignClient`
 *   interfaces produce client calls instead.
 * - Listeners: @KafkaListener(topics = "a" | {"a","b"} | ["a"] | CONST | "${prop}") -> kafka consumes
 *   (topicPattern -> dynamic); @SqsListener / @RabbitListener / @JmsListener -> queue consumes.
 * - KafkaTemplate.send(topic | ProducerRecord) and kafka-clients KafkaProducer.send(ProducerRecord) ->
 *   publishes; KafkaConsumer.subscribe(List.of(..)) -> consumes.
 * - HTTP clients (java.net.http and OkHttp: jvm-http-clients.ts; method names: jvm-methods.ts): RestTemplate verbs / exchange(url, HttpMethod.X); WebClient / RestClient
 *   `.get().uri("/p", ..)`, `.method(HttpMethod.X).uri(..)`, base URL from `WebClient.create(base)` /
 *   `.baseUrl(base)` (field, constructor assignment or inline); RestTemplateBuilder.rootUri(base).
 * - gRPC: `XGrpc.newBlockingStub(ch).charge(r)` (also newStub/newFutureStub, `with*` options, stub
 *   fields/locals, Kotlin `XGrpcKt.XCoroutineStub(ch)`) -> grpc:<pkg.X>/<Charge>, pkg from the .proto
 *   in the scan; `class S extends XGrpc.XImplBase` overrides -> rpcServers.
 * - `${prop[:default]}` placeholders (string literals, @Value and @ConfigProperty fields/params) resolve
 *   through the configuration files of the module containing the source file (resolvers/properties.ts), then
 *   the env name (BILLING_URL) through ctx.config; unresolved -> placeholder + problem (=> inferred/dynamic).
 */

// ------------------------------------------------------------------ small values

const REST_TEMPLATE: Record<string, string> = {
  getForObject: "GET",
  getForEntity: "GET",
  postForObject: "POST",
  postForEntity: "POST",
  postForLocation: "POST",
  put: "PUT",
  delete: "DELETE",
  patchForObject: "PATCH",
  headForHeaders: "HEAD",
  optionsForAllow: "OPTIONS",
  exchange: "",
  execute: "",
};

const WEB_VERBS = new Set(["get", "post", "put", "patch", "delete", "head", "options"]);

const LISTENERS: Record<string, { system: string; attrs: string[]; positional: boolean; last?: boolean }> = {
  KafkaListener: { system: "kafka", attrs: ["topics"], positional: false },
  SqsListener: { system: "sqs", attrs: ["value", "queueNames"], positional: true, last: true },
  RabbitListener: { system: "rabbitmq", attrs: ["queues"], positional: false },
  JmsListener: { system: "jms", attrs: ["destination"], positional: false },
};

const KAFKA_TEMPLATES = new Set(["KafkaTemplate", "ReactiveKafkaProducerTemplate", "KafkaOperations"]);
const KAFKA_PRODUCERS = new Set(["KafkaProducer", "Producer"]);
const KAFKA_CONSUMERS = new Set(["KafkaConsumer", "Consumer"]);

// Spring AMQP / JMS templates (producers for @RabbitListener / @JmsListener consumers)
const RABBIT_TEMPLATES = new Set(["RabbitTemplate", "AmqpTemplate", "RabbitOperations", "RabbitMessagingTemplate", "AsyncRabbitTemplate"]);
const RABBIT_SEND = new Set(["convertAndSend", "send", "convertSendAndReceive", "convertSendAndReceiveAsType", "sendAndReceive"]);
const RABBIT_RECV = new Set(["receive", "receiveAndConvert", "receiveAndReply"]);
const JMS_TEMPLATES = new Set(["JmsTemplate", "JmsOperations", "JmsMessagingTemplate", "JmsMessageOperations"]);
const JMS_SEND = new Set(["convertAndSend", "send", "convertSendAndReceive", "sendAndReceive"]);
const JMS_RECV = new Set(["receive", "receiveAndConvert", "receiveSelected", "receiveSelectedAndConvert"]);

// Redis pub/sub + streams (queue:redis:<name>; the generic db:redis rules exclude these calls via notCallPattern)
const SPRING_REDIS = new Set(["RedisTemplate", "StringRedisTemplate", "ReactiveRedisTemplate", "ReactiveStringRedisTemplate", "RedisOperations", "ReactiveRedisOperations"]);
const JEDIS = new Set(["Jedis", "JedisPooled", "JedisCluster", "UnifiedJedis"]);
const REDIS_LISTENER_CONTAINERS = new Set(["RedisMessageListenerContainer", "ReactiveRedisMessageListenerContainer"]);
const REDIS_STREAM_CONTAINERS = new Set(["StreamMessageListenerContainer", "StreamReceiver"]);

/**
 * Resource accessors on a client binding: `db.getCollection("users")` (Mongo), `enhanced.table("t", schema)`
 * (DynamoDB enhanced client), `blobService.getBlobContainerClient("c")`. The accessor's first argument is
 * exposed as `kwarg:<kw>` on every call made through the derived binding or the same chain, and a derived
 * binding gets `ctorName` = `ctor`, `ctorArgs` = the accessor's arguments.
 */
const ACCESSORS: Record<string, { kw: string; ctor: string; module: RegExp }> = {
  getCollection: { kw: "collection", ctor: "MongoCollection", module: /^(?:com\.mongodb|org\.springframework\.data\.mongodb)/ },
  table: { kw: "table", ctor: "DynamoDbTable", module: /^software\.amazon\.awssdk\.enhanced\.dynamodb/ },
  getBlobContainerClient: { kw: "container", ctor: "BlobContainerClient", module: /^com\.azure\.storage\.blob/ },
};

const MONGO_TEMPLATES = new Set(["MongoTemplate", "MongoOperations", "ReactiveMongoTemplate", "ReactiveMongoOperations"]);

/** `new ServiceBusClientBuilder().sender()...buildClient()`: the sub-builder decides the built client. */
const SERVICEBUS_SUBCLIENTS: Record<string, string> = {
  sender: "ServiceBusSenderClient",
  receiver: "ServiceBusReceiverClient",
  sessionReceiver: "ServiceBusReceiverClient",
  processor: "ServiceBusProcessorClient",
  sessionProcessor: "ServiceBusProcessorClient",
};


/** Methods a Panache entity / repository inherits and calls unqualified. */
const PANACHE_INHERITED = /^(?:find|findById|findByIdOptional|findByIds|findAll|list|listAll|stream|streamAll|count|persist|persistAndFlush|persistOrUpdate|update|delete|deleteAll|deleteById)$/;

/** SDKs whose first argument is SQL text. */
const SQL_MODULE = /^(?:java\.sql|org\.springframework\.jdbc|(?:jakarta|javax)\.persistence|org\.hibernate)\b/;

/** Builder setters / synthetic kwargs that name a queue, topic or subject. */
const NAME_KWARGS = ["subject", "queueUrl", "topicArn", "topic", "topicName", "queueName", "streamName"];

/** Types whose calls are usually chained on `new T(..)`. */
const CHAINED_CREATIONS = new Set(["SimpleJdbcCall", "SendGrid"]);

const dotted = (parts: Resolved[]): Resolved => {
  const out = emptyResolved();
  parts.forEach((p, i) => mergeResolved(out, i ? { ...p, text: "." + p.text } : p));
  return out;
};

// ------------------------------------------------------------------ extractor

interface Extra {
  client?: "webclient" | "restclient" | "resttemplate";
  builderOf?: "webclient" | "restclient" | "resttemplate";
  base?: SyntaxNode;
  grpc?: string;
}

function clientKind(simple: string, outer?: string): Pick<Extra, "client" | "builderOf"> {
  if (simple === "WebClient") return { client: "webclient" };
  if (simple === "RestClient") return { client: "restclient" };
  if (simple === "RestTemplate" || simple === "TestRestTemplate") return { client: "resttemplate" };
  if (simple === "RestTemplateBuilder") return { builderOf: "resttemplate" };
  if (simple === "Builder" && outer === "WebClient") return { builderOf: "webclient" };
  if (simple === "Builder" && outer === "RestClient") return { builderOf: "restclient" };
  return {};
}

/**
 * Declarations the parser could not read, reported once each because their routes and clients are missing from the
 * graph: ERROR nodes, and Kotlin declarations that jvm-kotlin.ts could not recover.
 */
function lostDeclarations(j: Jvm): void {
  const { file } = j;
  const DECL = /\b(?:interface|class|object|record|enum)\s+[A-Z]\w*/;
  const lost = j.java ? [] : misreadDeclarations(file.root);
  const broken = file.root.hasError ? file.nodesOfType("ERROR").filter((n) => /@[A-Z]\w*/.test(n.text)) : [];
  for (const { node, inner } of [...lost, ...broken.map((n) => ({ node: n, inner: n }))]) {
    const what = DECL.exec(inner.text)?.[0];
    if (what || node.type === "ERROR") reportGap(j, `${file.language} parser could not read ${what ?? "part of the file"}: routes, clients and messaging declared there are missing`, node, "parser");
  }
}

function extractFile(input: LanguageExtractInput): LangFileFacts {
  const { abs, rel, service, ctx, language } = input;
  const file = repairKotlin(input.file);
  const java = language === "java";
  const idx: JvmIndex = jvmIndex(ctx);
  const facts: LangFileFacts = {
    file: abs,
    rel,
    service,
    language,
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

  // ---------------------------------------------------------------- imports
  const unit = unitOf(file);
  const { imports, wildcards, typeInfo } = unit;
  for (const n of unit.importNodes) {
    const i = importOf(file, n);
    if (!i) continue;
    facts.imports.push(i.wildcard ? { module: i.module, kind: "namespace", importedName: "*", loc: file.loc(n) } : { module: i.module, kind: "named", local: i.local, importedName: i.name, loc: file.loc(n) });
  }

  // ---------------------------------------------------------------- bindings
  const scopes = scopesOf(file);
  /** Imported (and same-package Panache) classes, by local name; a declaration of that name hides them. */
  const types = new Map<string, LangBindingFact>();
  const bound = new Map<Decl, LangBindingFact>();
  const extras = new Map<Decl, Extra>();
  const createdAt = new Map<number, LangCreationFact>();
  /** Panache entity classes named without an import (same package) are bound on first use. */
  const bindingOf = (root: string, at: SyntaxNode): LangBindingFact | undefined => {
    const decl = scopes.lookup(root, at);
    if (decl) return bound.get(decl);
    const name = strip(root);
    const known = types.get(name);
    if (known || !/^[A-Z]/.test(name) || imports.has(name)) return known;
    let b = panacheBinding(name, { simple: name, module: undefined });
    if (!b && !idx.classes.get(name)?.some((c) => c.pkg === unit.pkg)) {
      // a wildcard-imported class used by name: `DriverManager.getConnection(..)` under `import java.sql.*`
      const module = typeInfo(name)?.module;
      if (module) b = { name, module, importedName: name, ctorArgs: [], origin: "import" };
    }
    if (b) types.set(name, b);
    return b;
  };
  const extraOf = (root: string, at: SyntaxNode): Extra | undefined => {
    const decl = scopes.lookup(root, at);
    return decl && extras.get(decl);
  };
  const strip = (root: string) => (root.startsWith("this.") ? root.slice(5) : root);

  const addBinding = (b: LangBindingFact, decl?: Decl) => {
    facts.bindings.push(b);
    if (!decl) types.set(b.name, types.get(b.name) ?? b);
    else if (!bound.has(decl)) bound.set(decl, b);
  };
  const mergeExtra = (decl: Decl, e: Extra) => {
    const cur = extras.get(decl) ?? {};
    for (const k of Object.keys(e) as (keyof Extra)[]) if (e[k] !== undefined && cur[k] === undefined) (cur as Record<string, unknown>)[k] = e[k];
    if (Object.keys(cur).length) extras.set(decl, cur);
  };

  /** Resource kwargs a variable inherits from an accessor (see ACCESSORS). */
  const accKw = new Map<Decl, Record<string, ArgView>>();
  const accOf = (root: string, at: SyntaxNode): Record<string, ArgView> | undefined => {
    const decl = scopes.lookup(root, at);
    return decl && accKw.get(decl);
  };

  /** Single-arg builder setters of `X.builder().a(1).build()` / `b -> b.a(1)` lambdas, then nested builders (first wins). */
  const collectSetters = (a: SyntaxNode, into: Record<string, ArgView>, depth = 0) => {
    let u = file.unwrap(a);
    if (depth > 0 && (u.type === "identifier" || u.type === "simple_identifier")) {
      const init = valueOf(file, u.text, u);
      if (init) u = file.unwrap(init);
    }
    let setters: Step[] = [];
    if (isLambda(u)) {
      const outer = file.nodesOfType(java ? "method_invocation" : "call_expression", u)[0];
      if (outer) setters = stepsOf(file, outer).steps;
    } else if (file.isCall(u)) {
      const { root, steps: st } = stepsOf(file, u);
      const bi = st.findIndex((s) => s.name === "builder" || (s.name === "of" && s.args.length === 1 && isLambda(file.unwrap(s.args[0]))));
      if (bi >= 0) setters = st[bi].name === "of" ? st.slice(bi, bi + 1) : st.slice(bi + 1);
      else if (root?.type === "object_creation_expression" && /\.Builder$/.test(root.childForFieldName("type")?.text ?? "")) setters = st;
      else if (depth > 0) {
        // nested collection of builders: `entries(List.of(Entry.builder()..build()))`
        for (const e of elements(file, u)) if (e.id !== u.id) collectSetters(e, into, depth + 1);
      }
    }
    const nested: SyntaxNode[] = [];
    for (const s of setters) {
      if (s.args.length !== 1 || s.name === "build") continue;
      if (!(s.name in into) && !isLambda(file.unwrap(s.args[0]))) into[s.name] = file.view(s.args[0]);
      nested.push(s.args[0]);
    }
    if (depth < 3) for (const n of nested) collectSetters(n, into, depth + 1);
  };

  /** `(Project)TopicName.of(p, "t")` / `(Project)SubscriptionName.of(p, "s")` arguments -> kwarg topic / subscription. */
  const resourceNameKw = (args: SyntaxNode[], into: Record<string, ArgView>) => {
    for (const a of args) {
      const u = file.unwrap(a);
      if (!file.isCall(u)) continue;
      const c = file.call(u);
      const m = c?.chain ? /^(?:Project)?(Topic|Subscription)Name$/.exec(c.chain.root) : null;
      if (!m || c!.chain!.path.join(".") !== "of" || !c!.args.length) continue;
      const kw = m[1].toLowerCase();
      if (!(kw in into)) into[kw] = file.view(c!.args[c!.args.length - 1]);
    }
  };

  /** Builder chains rooted at `new XBuilder()` (Kotlin `XBuilder()`) ending in `build*()` -> creation of the built client. */
  const builderCreation = (u: SyntaxNode): LangCreationFact | undefined => {
    const existing = createdAt.get(u.id);
    if (existing) return existing;
    if (!file.isCall(u)) return undefined;
    const { root, steps } = stepsOf(file, u);
    const last = steps[steps.length - 1];
    if (!last || !/^build(?:[A-Z]\w*)?$/.test(last.name)) return undefined;
    let typeText: string | undefined;
    let setters: Step[] = [];
    if (java && root?.type === "object_creation_expression") {
      typeText = root.childForFieldName("type")?.text;
      setters = steps.slice(0, -1);
    } else if (!java && !root && steps.length >= 2 && /^[A-Z]\w*Builder$/.test(steps[0].name)) {
      typeText = steps[0].name;
      setters = steps.slice(1, -1);
    }
    if (!typeText) return undefined;
    const ti = typeInfo(typeText);
    if (!ti?.module || !/Builder$/.test(ti.simple)) return undefined;
    let client = ti.simple.replace(/Builder$/, "");
    if (ti.simple === "ServiceBusClientBuilder") for (const s of setters) if (!s.args.length && SERVICEBUS_SUBCLIENTS[s.name]) client = SERVICEBUS_SUBCLIENTS[s.name];
    if (/Async/.test(last.name) && !client.includes("Async")) client = client.replace(/(Client)?$/, "Async$1");
    const kw: Record<string, ArgView> = Object.create(null);
    for (const s of setters) if (s.args.length === 1 && !(s.name in kw)) kw[s.name] = file.view(s.args[0]);
    for (const s of setters) if (s.args.length === 1) collectSetters(s.args[0], kw, 1);
    const cr: LangCreationFact = { module: ti.module, importedName: ti.simple, ctorName: client, args: [], kwargs: kw, isNew: false, loc: file.loc(u) };
    createdAt.set(u.id, cr);
    facts.creations.push(cr);
    return cr;
  };

  /** Declaration behind a type name used in this file. */
  const declared = <T extends { pkg: string; service: string }>(m: Map<string, T[]>, simple: string, module: string | undefined): T | undefined =>
    pick(m.get(simple), service, module ?? unit.pkg);
  /** Table / collection of an entity class; a name derived from the class carries a note (=> inferred). */
  const tableView = (kind: "entities" | "documents", simple: string): ArgView => {
    const found = kind === "entities" ? findClass(unit, simple) : undefined;
    const table = found && entityTable(found.unit, found.cls);
    if (table) return table;
    const e = declared(idx[kind], simple, imports.get(simple)?.module);
    if (!e) return new LiteralView(kind === "entities" ? simple.toLowerCase() : simple[0].toLowerCase() + simple.slice(1), [`${kind === "entities" ? "entity" : "document"} ${simple} has no ${kind === "entities" ? "@Entity" : "@Document"} in scan`]);
    if (e.constant) return new LiteralView(e.table, [`const ${e.constant}`]);
    return new LiteralView(e.table, e.explicit ? [] : [`${kind === "entities" ? "table" : "collection"} name derived from class ${simple}`]);
  };

  const repoBinding = (name: string, ti: Pick<TypeInfo, "simple" | "module">): LangBindingFact | undefined => {
    const repo = declared(idx.repos, ti.simple, ti.module);
    if (!repo) return undefined;
    const docs = MONGO_REPO_BASES.has(repo.base) || ELASTIC_REPO_BASES.has(repo.base) || repo.base === "PanacheMongoRepository";
    const module = repo.base.startsWith("Panache")
      ? "io.quarkus.panache"
      : MONGO_REPO_BASES.has(repo.base)
        ? "org.springframework.data.mongodb.repository"
        : ELASTIC_REPO_BASES.has(repo.base)
          ? "org.springframework.data.elasticsearch.repository"
          : repo.base.startsWith("Jpa")
            ? "org.springframework.data.jpa.repository"
            : "org.springframework.data.repository";
    return { name, module, importedName: repo.base, ctorName: repo.base, ctorArgs: [tableView(docs ? "documents" : "entities", repo.entity)], origin: "inject" };
  };

  /** Panache active record: the entity class itself (`Order.find(..)`) or a variable of that type (`order.persist()`). */
  const panacheBinding = (name: string, ti: Pick<TypeInfo, "simple" | "module">): LangBindingFact | undefined => {
    const c = declared(idx.classes, ti.simple, ti.module);
    const kind = c && (c.pkg === (ti.module ?? unit.pkg) || unit.wildcards.includes(c.pkg)) ? idx.panache.get(c) : undefined;
    if (!kind) return undefined;
    const base = kind === "mongo" ? "PanacheMongoEntity" : "PanacheEntity";
    return { name, module: "io.quarkus.panache", importedName: base, ctorName: base, ctorArgs: [tableView(kind === "mongo" ? "documents" : "entities", ti.simple)], origin: "inject" };
  };

  for (const [local, imp] of [...imports.entries()]) addBinding(panacheBinding(local, { simple: imp.name, module: imp.module }) ?? { name: local, module: imp.module, importedName: imp.name, ctorArgs: [], origin: "import" });

  /** gRPC service short name from `XGrpc.newBlockingStub(..)` / `XGrpcKt.XCoroutineStub(..)` chains. */
  const grpcChain = (rootName: string, path: string[], at: SyntaxNode): { svc: string; rest: string[] } | undefined => {
    const ex = extraOf(rootName, at);
    if (ex?.grpc) return { svc: ex.grpc, rest: path };
    const m = /^(\w+?)Grpc(Kt)?$/.exec(rootName);
    if (!m || !path.length) return undefined;
    if (/^new(?:Blocking|Future)?Stub$/.test(path[0]) || (m[2] && /Stub$/.test(path[0]))) return { svc: m[1], rest: path.slice(1) };
    return undefined;
  };
  const grpcOfType = (ti: TypeInfo): string | undefined => {
    const m = /^(\w+?)(?:Blocking|Future|Coroutine)?Stub$/.exec(ti.simple);
    if (!m) return undefined;
    if (ti.outer && /Grpc(?:Kt)?$/.test(ti.outer)) return m[1];
    const imp = imports.get(ti.simple);
    if (imp && /Grpc(?:Kt)?$/.test(imp.module)) return m[1];
    return undefined;
  };

  const creationFor = (u: SyntaxNode): LangCreationFact | undefined => {
    const existing = createdAt.get(u.id);
    if (existing) return existing;
    let typeText: string | undefined;
    if (java && u.type === "object_creation_expression") typeText = u.childForFieldName("type")?.text;
    else if (!java && u.type === "call_expression") {
      const callee = u.namedChild(0);
      if (callee?.type === "simple_identifier" && /^[A-Z]/.test(callee.text)) typeText = callee.text;
      else if (callee?.type === "navigation_expression" && /^[A-Z]/.test(lastSeg(callee.text)) && /^[a-z]/.test(callee.text)) typeText = callee.text;
    }
    if (!typeText) return undefined;
    const ti = typeInfo(typeText);
    if (!ti?.module) return undefined;
    const c = file.call(u);
    if (!c) return undefined;
    const kw = c.kwargs.length ? kwargsRecord(file, c) : undefined;
    const cr: LangCreationFact = { module: ti.module, importedName: ti.simple, ctorName: ti.simple, args: c.args.map((a) => file.view(a)), ...(kw ? { kwargs: kw } : {}), isNew: java, loc: file.loc(u) };
    createdAt.set(u.id, cr);
    facts.creations.push(cr);
    return cr;
  };

  /** Binding + extras implied by an initializer / assigned expression. */
  const fromExpr = (name: string, init: SyntaxNode, decl: Decl | undefined): { b?: LangBindingFact; extra: Extra } => {
    let u = file.unwrap(init);
    // Kotlin `HttpClient(CIO) { .. }`: the trailing lambda wraps the constructor call
    if (!java && u.type === "call_expression" && u.namedChild(0)?.type === "call_expression") u = u.namedChild(0)!;
    const extra: Extra = {};
    const cr = creationFor(u);
    if (cr) {
      const sqlType = jdbcType({ simple: cr.importedName, module: cr.module });
      const b: LangBindingFact = { name, module: sqlType?.module ?? cr.module, importedName: cr.importedName, ctorName: sqlType?.ctorName ?? cr.ctorName, ctorArgs: cr.args, ...(cr.kwargs ? { ctorKwargs: cr.kwargs } : {}), origin: "new" };
      cr.binding = b;
      Object.assign(extra, clientKind(cr.ctorName ?? ""));
      return { b, extra };
    }
    const bc = builderCreation(u);
    if (bc) {
      const b: LangBindingFact = { name, module: bc.module, importedName: bc.importedName, ctorName: bc.ctorName, ctorArgs: [], ...(bc.kwargs ? { ctorKwargs: bc.kwargs } : {}), origin: "new" };
      bc.binding = b;
      return { b, extra };
    }
    // `dataSource.getConnection()` / Kotlin `dataSource.connection`
    const conn = file.chain(u);
    if (conn && (jdbcChain(unit, conn.root, conn.path, bindingOf(conn.root, u), u) ?? implicitJdbc(unit, bindingOf, conn.root, conn.path, u))) return { b: connectionBinding(name), extra };
    if (!file.isCall(u)) return { extra };
    const c = file.call(u);
    if (!c?.chain) return { extra };
    if ((c.isNew || /^[A-Z]/.test(c.chain.root)) && !c.chain.path.length) {
      const pb = panacheBinding(name, { simple: c.chain.root, module: undefined });
      if (pb) return { b: pb, extra };
    }
    const { steps } = stepsOf(file, u);
    const rootName = strip(c.chain.root);
    const rootB = bindingOf(c.chain.root, u);
    const rootX = extraOf(c.chain.root, u);
    // gRPC stubs
    const g = grpcChain(c.chain.root, c.chain.path, u);
    if (g && g.rest.every((s) => /^with[A-Z]/.test(s))) extra.grpc = g.svc;
    // HTTP clients / builders
    const builds = c.chain.path[c.chain.path.length - 1] === "build";
    const baseStep = steps.find((s) => s.name === "baseUrl" || s.name === "rootUri");
    if (baseStep?.args[0]) extra.base = baseStep.args[0];
    if (rootName === "WebClient" || rootName === "RestClient") {
      const kind = rootName === "WebClient" ? "webclient" : "restclient";
      if (c.chain.path[0] === "create") {
        extra.client = kind;
        if (steps[0]?.args[0]) extra.base = steps[0].args[0];
      } else if (c.chain.path[0] === "builder") extra[builds ? "client" : "builderOf"] = kind;
    } else if (rootX?.builderOf) extra[builds ? "client" : "builderOf"] = rootX.builderOf;
    else if (rootX?.client && c.chain.path[0] === "mutate" && builds) extra.client = rootX.client;
    if (!rootB) return { extra };
    if (rootB.origin === "import") {
      const first = steps[0];
      const firstArgs = first?.args ?? c.args;
      // GCP Pub/Sub `Publisher.newBuilder(TopicName.of(p, "t"))` / `Subscriber.newBuilder("projects/p/subscriptions/s", r)`
      const kw: Record<string, ArgView> = Object.create(null);
      resourceNameKw(firstArgs, kw);
      if (/^com\.google\.cloud\.pubsub/.test(rootB.module) && first?.name === "newBuilder" && firstArgs[0] && file.view(firstArgs[0]).isStringLike()) {
        const k = rootB.importedName === "Subscriber" ? "subscription" : "topic";
        if (!(k in kw)) kw[k] = file.view(firstArgs[0]);
      }
      const hasKw = Object.keys(kw).length > 0;
      const b: LangBindingFact = { name, module: rootB.module, importedName: rootB.importedName, ctorName: rootB.importedName, ctorArgs: firstArgs.map((a) => file.view(a)), ...(hasKw ? { ctorKwargs: kw } : {}), origin: "factory" };
      facts.creations.push({ module: b.module, importedName: b.importedName, ctorName: b.ctorName, args: b.ctorArgs, ...(hasKw ? { kwargs: kw } : {}), isNew: false, loc: file.loc(u), binding: b });
      return { b, extra };
    }
    // resource accessors (`db.getCollection("users")`): the derived binding carries the resource name
    const lastStep = steps[steps.length - 1];
    const acc = lastStep ? ACCESSORS[lastStep.name] : undefined;
    const inherited = accOf(c.chain.root, u);
    if (acc && acc.module.test(rootB.module) && lastStep.args[0]) {
      if (decl && !accKw.has(decl)) accKw.set(decl, { ...inherited, [acc.kw]: file.view(lastStep.args[0]) });
      return { b: { ...rootB, name, ctorName: acc.ctor, importedName: acc.ctor, ctorArgs: lastStep.args.map((a) => file.view(a)), origin: "derived" }, extra };
    }
    if (inherited && decl && !accKw.has(decl)) accKw.set(decl, inherited);
    return { b: { ...rootB, name, origin: "derived" }, extra };
  };

  /** `x = <expr>` / `this.x = <expr>`: binds the variable or field when its declaration did not. */
  const bindAssigned = (target: string, value: SyntaxNode) => {
    const decl = scopes.lookup(target, value);
    if (!decl) return;
    const res = fromExpr(decl.name, value, decl);
    if (res.b && !bound.has(decl)) addBinding(res.b, decl);
    mergeExtra(decl, res.extra);
  };

  const bindDecl = (name: string, typeNode: SyntaxNode | null | undefined, init: SyntaxNode | null | undefined, anns: Ann[], at: SyntaxNode) => {
    const decl = name ? scopes.declared(name, at) : undefined;
    if (!decl) return;
    const value = anns.find((a) => a.name === "Value");
    const v = value && (value.positional[0] ?? value.named.get("value"));
    if (v) injectValue(decl, { node: v });
    const cfg = anns.find((a) => unit.is(a, "ConfigProperty", /^org\.eclipse\.microprofile\.config/));
    if (cfg) {
      // without a name the key is <fully qualified class>.<field>
      const owner = enclosingClass(unit, at);
      injectValue(decl, { key: cfg.named.get("name") ?? [unit.pkg, owner?.name, name].filter(Boolean).join("."), dflt: cfg.named.get("defaultValue") });
    }
    const ti = typeNode ? typeInfo(typeNode.text) : undefined;
    let b: LangBindingFact | undefined = ti ? (repoBinding(name, ti) ?? panacheBinding(name, ti)) : undefined;
    const extra: Extra = {};
    if (ti) {
      Object.assign(extra, clientKind(ti.simple, ti.outer));
      const g = grpcOfType(ti);
      if (g) extra.grpc = g;
    }
    if (!b && init) {
      const r = fromExpr(name, init, decl);
      b = r.b;
      for (const k of Object.keys(r.extra) as (keyof Extra)[]) if (extra[k] === undefined) (extra as Record<string, unknown>)[k] = r.extra[k];
      if (b && b.origin === "derived" && ti?.module) b = { ...b, module: ti.module, importedName: ti.simple, ctorName: ti.simple };
    }
    if (!b && ti?.module) b = { name, module: ti.module, importedName: ti.simple, ctorName: ti.simple, ctorArgs: [], origin: "inject" };
    const sqlType = ti && b && jdbcType(ti);
    if (sqlType) b = { ...b!, ...sqlType };
    if (b) addBinding(b, decl);
    mergeExtra(decl, extra);
  };

  /** Lambda parameters whose type follows from the call: JDBC callbacks, Kotlin `resource.use { r -> .. }` / `{ it.. }`. */
  const bindLambda = (lambda: SyntaxNode) => {
    const p = java ? lambda.childForFieldName("parameters") : named(lambda).find((k) => k.type === "lambda_parameters");
    const first = p?.type === "identifier" ? p : named(p)[0];
    const name = first ? (first.type === "identifier" ? first.text : named(first).find((k) => k.type === "simple_identifier")?.text) : java ? undefined : "it";
    const decl = name ? scopes.declared(name, first ?? lambda) : undefined;
    if (!decl || decl.type) return;
    let b = callbackBinding({ unit, file, binding: bindingOf }, lambda, decl.name);
    const call = java ? undefined : trailingLambdaCall(lambda);
    const receiver = call && /\.(?:use|let|also)$/.test(call.text) ? call.namedChild(0) : undefined;
    if (!b && receiver) {
      const r = fromExpr(decl.name, receiver, decl).b ?? (receiver.type === "simple_identifier" ? bindingOf(receiver.text, receiver) : undefined);
      // `let` / `also` are applied to any value: followed for JDBC objects only
      if (r && (/\.use$/.test(call!.text) || r.module === "java.sql")) b = { ...r, name: decl.name };
    }
    if (b) addBinding(b, decl);
  };
  /** Callee of the call a Kotlin trailing lambda belongs to: `a.use` in `a.use { .. }`. */
  const trailingLambdaCall = (lambda: SyntaxNode): SyntaxNode | undefined => {
    const suffix = lambda.parent?.type === "annotated_lambda" ? lambda.parent.parent : undefined;
    const callee = suffix?.type === "call_suffix" ? suffix.parent?.namedChild(0) : undefined;
    return callee?.type === "navigation_expression" ? callee : undefined;
  };

  // pass 1: declarations, assignments, creations (document order)
  file.walk((n) => {
    const t = n.type;
    if (t === "lambda_expression" || t === "lambda_literal") bindLambda(n);
    if (java) {
      if (t === "field_declaration" || t === "local_variable_declaration" || t === "constant_declaration") {
        const anns = annotationsOf(file, n);
        for (const d of n.childrenForFieldName("declarator")) if (d) bindDecl(d.childForFieldName("name")?.text ?? "", n.childForFieldName("type"), d.childForFieldName("value"), anns, d);
      } else if (t === "formal_parameter" || t === "resource") {
        bindDecl(n.childForFieldName("name")?.text ?? "", n.childForFieldName("type"), n.childForFieldName("value"), annotationsOf(file, n), n);
      } else if (t === "assignment_expression") {
        const l = n.childForFieldName("left");
        const r = n.childForFieldName("right");
        const ch = l ? file.chain(l) : undefined;
        if (r && ch && !ch.path.length) bindAssigned(ch.root, r);
      } else if (t === "object_creation_expression") creationFor(n);
      else if (t === "method_invocation") builderCreation(n);
    } else {
      if (t === "class_parameter" || t === "parameter") {
        const kids = named(n);
        const id = kids.find((k) => k.type === "simple_identifier");
        const ty = kids.find((k) => k.type === "user_type" || k.type === "nullable_type");
        const init = t === "class_parameter" && ty ? kids[kids.indexOf(ty) + 1] : undefined;
        bindDecl(id?.text ?? "", ty, init, annotationsOf(file, n), n);
      } else if (t === "property_declaration") {
        const p = kotlinProperty(n);
        if (p) bindDecl(p.name, p.type, p.init, annotationsOf(file, n), n);
      } else if (t === "assignment") {
        const kids = named(n);
        const l = kids.find((k) => k.type === "directly_assignable_expression");
        const r = kids[kids.length - 1];
        if (l && r && r.id !== l.id && /^(?:this\.)?\w+$/.test(l.text)) bindAssigned(l.text, r);
      } else if (t === "call_expression") {
        creationFor(n);
        builderCreation(n);
      }
    }
  });

  // ---------------------------------------------------------------- helpers for semantic facts
  const j: Jvm = { unit, file, ctx, service, java, facts, binding: bindingOf };

  const resolveUrl = (base: SyntaxNode | undefined, url: SyntaxNode | undefined, prefix?: Resolved): Resolved => urlOf(base && file.resolve(base), url ? file.resolve(url) : emptyResolved(), prefix);
  const pushHttp = (method: string, r: Resolved, exprText: string, n: SyntaxNode, fw: string) => httpCall(j, method, r, exprText, n, fw);

  const protoFor = (short: string): { fqn: string; rpcs?: Set<string>; reason?: string } => {
    const cands = idx.protos.get(short) ?? [];
    if (!cands.length) return { fqn: short, reason: `no .proto in the scan defines service ${short}; package unknown` };
    const pkgs = [...new Set(cands.map((c) => c.pkg))].sort();
    let pick = pkgs.length === 1 ? pkgs[0] : undefined;
    let reason: string | undefined;
    if (pick === undefined) {
      const same = [...new Set(cands.filter((c) => c.service === service).map((c) => c.pkg))].sort();
      pick = same.length === 1 ? same[0] : pkgs[0];
      if (same.length !== 1) reason = `service ${short} is defined in several proto packages (${pkgs.join(", ")})`;
    }
    const rpcs = new Set<string>();
    for (const c of cands) if (c.pkg === pick) c.rpcs.forEach((r) => rpcs.add(r));
    return { fqn: pick ? `${pick}.${short}` : short, rpcs, reason };
  };

  // ---------------------------------------------------------------- messaging templates (Rabbit / JMS / Redis pub-sub)
  const produce = (dir: "producers" | "consumers", node: SyntaxNode | ArgView | undefined, system: string, at: SyntaxNode, fw: string, why: string) => {
    const loc = file.loc(at);
    if (!node) {
      facts[dir].push({ system, topic: null, confidence: "dynamic", reason: why, loc, framework: fw });
      return;
    }
    for (const r of valuesOf(node)) facts[dir].push(topicFact(r, node.text, system, loc, fw));
  };
  /** Every value a branch may give a name argument. */
  const valuesOf = (v: SyntaxNode | ArgView): Resolved[] => {
    const n = "resolveString" in v ? viewNode(v) : v;
    return n ? resolveAll(file, n) : [(v as ArgView).resolveString(ctx)];
  };
  const isStr = (a: SyntaxNode | undefined) => !!a && !isLambda(file.unwrap(a)) && file.unwrap(a).type !== "method_reference" && file.view(a).isStringLike();
  const resolvesEmpty = (a: SyntaxNode) => {
    const r = file.resolve(a);
    return !r.problems.length && r.text === "";
  };

  /** Name argument of `new ChannelTopic("x")` / `ChannelTopic.of("x")` / `StreamOffset.create("s", ..)` / `Map.of("s", ..)` etc. */
  const ctorNameArg = (a: SyntaxNode, types: RegExp, factories: RegExp): SyntaxNode[] | undefined => {
    let u = file.unwrap(a);
    if (u.type === "identifier" || u.type === "simple_identifier") {
      const init = valueOf(file, u.text, u);
      if (init) u = file.unwrap(init);
    }
    if (!file.isCall(u)) return undefined;
    const c = file.call(u);
    if (!c?.chain) return undefined;
    const tn = c.isNew ? (c.typeName ?? "") : c.chain.path.length ? c.chain.root : "";
    if (c.isNew && types.test(tn)) return c.args.slice(0, 1);
    if (!c.isNew && !c.chain.path.length && types.test(c.chain.root)) return c.args.slice(0, 1); // Kotlin ChannelTopic("x")
    if (!c.isNew && types.test(tn) && c.chain.path.length === 1 && factories.test(c.chain.path[0])) return c.args.slice(0, 1);
    return undefined;
  };
  const redisTopics = (a: SyntaxNode) => elements(file, a).map((e) => ctorNameArg(e, /^(?:Channel|Pattern)Topic$/, /^of$/)?.[0]);
  const streamOffsets = (args: SyntaxNode[]) => args.flatMap((a) => elements(file, a).map((e) => ctorNameArg(e, /^StreamOffset$/, /^(?:create|latest|fromStart|lastConsumed)$/)?.[0]).filter((x): x is SyntaxNode => !!x));
  /** Stream keys of Jedis `xread(params, Map.of("s", id))` / `Map.entry("s", id)` / Kotlin `mapOf("s" to id)`. */
  const streamKeys = (args: SyntaxNode[]): SyntaxNode[] => {
    const out: SyntaxNode[] = [];
    for (const a of args) {
      const u = file.unwrap(a);
      if (!file.isCall(u)) continue;
      const c = file.call(u);
      const fn = c?.chain ? [c.chain.root, ...c.chain.path].join(".") : c?.typeName ?? "";
      if (!c) continue;
      if (/^(?:Map\.of|mapOf|hashMapOf|mutableMapOf)$/.test(fn)) {
        c.args.forEach((x, i) => {
          const xu = file.unwrap(x);
          if (xu.type === "infix_expression") out.push(named(xu)[0]);
          else if (fn === "Map.of" && i % 2 === 0) out.push(x);
        });
      } else if (/(?:^Map\.entry|SimpleEntry|SimpleImmutableEntry|^Pair|^entry)$/.test(fn) && c.args[0]) out.push(c.args[0]);
    }
    return out;
  };
  /** Stream key of `opsForStream().add(..)`: "s", `MapRecord.create("s", m)`, `StreamRecords.newRecord().in("s")`, `.withStreamKey("s")`. */
  const recordStream = (a: SyntaxNode | undefined): SyntaxNode | undefined => {
    if (!a) return undefined;
    const u = file.unwrap(a);
    if (!file.isCall(u)) return isStr(u) ? u : undefined;
    const { steps } = stepsOf(file, u);
    const ws = steps.find((s) => (s.name === "withStreamKey" || s.name === "in") && s.args[0]);
    if (ws) return ws.args[0];
    const c = file.call(u);
    if (c?.chain && /^(?:MapRecord|ObjectRecord|StreamRecords|Record)$/.test(c.chain.root) && c.chain.path.length === 1 && /^(?:create|of)$/.test(c.chain.path[0])) return c.args[0];
    return undefined;
  };

  const messaging = (b: LangBindingFact, path: string[], args: SyntaxNode[], n: SyntaxNode) => {
    const ctor = b.ctorName!;
    const method = path[path.length - 1] ?? "";
    // Spring AMQP: convertAndSend(routingKey, msg) uses the default exchange -> queue = routing key;
    // convertAndSend(exchange, routingKey, msg[, ..]) -> the exchange ("" = default -> routing key).
    if (RABBIT_TEMPLATES.has(ctor) && /^org\.springframework\.amqp/.test(b.module) && path.length === 1) {
      if (RABBIT_SEND.has(method)) {
        if (args.length >= 3 && isStr(args[0]) && isStr(args[1]) && !isLambda(file.unwrap(args[2])) && file.unwrap(args[2]).type !== "method_reference")
          produce("producers", resolvesEmpty(args[0]) ? args[1] : args[0], "rabbitmq", n, "spring-amqp", "");
        else if (args.length >= 2 && isStr(args[0])) produce("producers", args[0], "rabbitmq", n, "spring-amqp", "");
        else produce("producers", undefined, "rabbitmq", n, "spring-amqp", `rabbitmq ${method}(${args.map((a) => a.text).join(", ").slice(0, 60)}) uses the template's default exchange/routing key`);
      } else if (RABBIT_RECV.has(method)) {
        produce("consumers", isStr(args[0]) ? args[0] : undefined, "rabbitmq", n, "spring-amqp", `rabbitmq ${method} without a statically known queue`);
      }
      return;
    }
    // Spring JMS: JmsTemplate.convertAndSend("dest", msg) / receive("dest"); JmsClient.destination("dest").send(msg)
    if (JMS_TEMPLATES.has(ctor) && /^org\.springframework\.jms/.test(b.module) && path.length === 1) {
      if (JMS_SEND.has(method)) produce("producers", args.length >= 2 && isStr(args[0]) ? args[0] : undefined, "jms", n, "spring-jms", `jms ${method} to the default or a non-literal destination`);
      else if (JMS_RECV.has(method)) {
        const min = method.startsWith("receiveSelected") ? 2 : 1;
        produce("consumers", args.length >= min && isStr(args[0]) ? args[0] : undefined, "jms", n, "spring-jms", `jms ${method} from the default or a non-literal destination`);
      }
      return;
    }
    if (ctor === "JmsClient" && /^org\.springframework\.jms/.test(b.module) && path.length === 2 && path[0] === "destination") {
      const dest = stepsOf(file, n).steps.find((s) => s.name === "destination")?.args[0];
      const d = isStr(dest) ? dest : undefined;
      if (/^(?:send|sendAndReceive|convertAndSend)$/.test(method)) produce("producers", d, "jms", n, "spring-jms", "jms destination is not a literal");
      else if (/^receive/.test(method)) produce("consumers", d, "jms", n, "spring-jms", "jms destination is not a literal");
      return;
    }
    // Redis pub/sub + streams
    if (SPRING_REDIS.has(ctor) && /^org\.springframework\.data\.redis/.test(b.module)) {
      if (path.length === 1 && method === "convertAndSend" && args.length >= 2) produce("producers", isStr(args[0]) ? args[0] : undefined, "redis", n, "spring-data-redis", `redis channel not statically resolvable: ${args[0]?.text.slice(0, 60)}`);
      else if (path.length === 1 && /^listenTo(?:Channel|Pattern)$/.test(method)) {
        for (const a of args) produce("consumers", isStr(a) ? a : undefined, "redis", n, "spring-data-redis", `redis channel not statically resolvable: ${a.text.slice(0, 60)}`);
      } else if (path.length === 2 && path[0] === "opsForStream") {
        if (method === "add") produce("producers", recordStream(args[0]), "redis", n, "spring-data-redis", `redis stream not statically resolvable: ${args[0]?.text.slice(0, 60)}`);
        else if (/^read$/.test(method)) {
          const offs = streamOffsets(args);
          if (offs.length) for (const o of offs) produce("consumers", o, "redis", n, "spring-data-redis", "");
          else produce("consumers", undefined, "redis", n, "spring-data-redis", "redis stream offsets not statically resolvable");
        }
      }
      return;
    }
    if (REDIS_LISTENER_CONTAINERS.has(ctor) && path.length === 1 && /^(?:addMessageListener|receive|receiveLater)$/.test(method)) {
      const topicArgs = method === "addMessageListener" ? args.slice(1) : args;
      const names = topicArgs.flatMap(redisTopics);
      if (!names.length || names.some((x) => !x)) produce("consumers", undefined, "redis", n, "spring-data-redis", `redis topic not statically resolvable: ${topicArgs.map((a) => a.text).join(", ").slice(0, 60)}`);
      for (const x of names) if (x) produce("consumers", x, "redis", n, "spring-data-redis", "");
      return;
    }
    if (REDIS_STREAM_CONTAINERS.has(ctor) && path.length === 1 && /^(?:receive|receiveAutoAck|register)$/.test(method)) {
      const offs = streamOffsets(args);
      if (offs.length) for (const o of offs) produce("consumers", o, "redis", n, "spring-data-redis", "");
      else produce("consumers", undefined, "redis", n, "spring-data-redis", "redis stream offsets not statically resolvable");
      return;
    }
    if (JEDIS.has(ctor) && /^redis\.clients\.jedis/.test(b.module) && path.length === 1) {
      if ((method === "publish" || method === "xadd") && args[0]) produce("producers", isStr(args[0]) ? args[0] : undefined, "redis", n, "jedis", `redis ${method} target not statically resolvable: ${args[0].text.slice(0, 60)}`);
      else if (method === "subscribe" || method === "psubscribe") {
        const chans = args.slice(1);
        if (!chans.length || chans.some((a) => !isStr(a))) produce("consumers", undefined, "redis", n, "jedis", `redis channels not statically resolvable: ${args.map((a) => a.text).join(", ").slice(0, 60)}`);
        for (const a of chans) if (isStr(a)) produce("consumers", a, "redis", n, "jedis", "");
      } else if (/^xread(?:Group)?(?:AsMap)?$/.test(method)) {
        const keys = streamKeys(args);
        if (keys.length) for (const k of keys) produce("consumers", k, "redis", n, "jedis", "");
        else produce("consumers", undefined, "redis", n, "jedis", `redis ${method} streams not statically resolvable`);
      }
    }
  };

  /** Unqualified `find(..)` / `persist(..)` inside a Panache entity or repository class (inherited methods). */
  const inheritedPanache = (name: string, path: string[], at: SyntaxNode): LangBindingFact | undefined => {
    if (path.length || !PANACHE_INHERITED.test(name)) return undefined;
    const cls = enclosingClass(unit, at);
    if (!cls || cls.methods.some((m) => methodName(file, m) === name)) return undefined;
    const here = { simple: cls.name, module: unit.pkg };
    const b = panacheBinding(name, here) ?? repoBinding(name, here);
    return b?.module === "io.quarkus.panache" ? { ...b, origin: "class" } : undefined;
  };

  /** Java `new T(..).a().b()`, which has no named root: a chain rooted at T for the types used that way. */
  const newChain = (n: SyntaxNode) => {
    const { root, steps } = stepsOf(file, n);
    const type = root?.type === "object_creation_expression" ? root.childForFieldName("type") : null;
    return type && steps.length && CHAINED_CREATIONS.has(type.text) && types.has(type.text) ? { root: type.text, rootNode: type, path: steps.map((s) => s.name) } : undefined;
  };

  /** Extra kwargs for SDKs whose resource name sits in a request object or an overload-dependent position. */
  const requestKw = (b: LangBindingFact, path: string[], args: SyntaxNode[], n: SyntaxNode, kw: Record<string, ArgView>) => {
    const target = (a: SyntaxNode) => {
      const u = file.unwrap(a);
      return u.type === "identifier" || u.type === "simple_identifier" ? file.unwrap(valueOf(file, u.text, n) ?? u) : u;
    };
    if (/^org\.elasticsearch\.client/.test(b.module) && args[0]) {
      // RestHighLevelClient: new SearchRequest("products") / new IndexRequest("products")
      const req = target(args[0]);
      const nw = file.view(stepsOf(file, req).root ?? req).asNew();
      if (nw && /Request$/.test(nw.name) && nw.args[0]?.isStringLike()) kw.index = nw.args[0];
    } else if (/^co\.elastic\.clients/.test(b.module) && args[0] && !("index" in kw)) collectSetters(target(args[0]), kw);
    else if (/^org\.springframework\.jdbc\.core\.simple/.test(b.module)) {
      // the whole chain: withSchemaName / withCatalogName may follow withProcedureName
      const parent = java ? n.parent?.type === "method_invocation" && n.parent.childForFieldName("object")?.id === n.id : n.parent?.type === "navigation_expression";
      if (parent) return;
      const { steps } = stepsOf(file, n);
      const arg = (re: RegExp) => steps.find((s) => re.test(s.name))?.args[0];
      const proc = arg(/^with(?:Procedure|Function)Name$/);
      const parts = [arg(/^withSchemaName$/), arg(/^withCatalogName$/), proc].filter((x): x is SyntaxNode => !!x);
      if (proc) kw.procedure = new ResolvedView(() => dotted(parts.map((x) => file.resolve(x))), parts.map((x) => x.text).join(" + "));
    }
  };

  /** SQL chosen by a branch: every value the argument can have, when all of them are known. */
  const branchValues = (arg: SyntaxNode): { view: ArgView; loc: ReturnType<SitterFile["loc"]> }[] | undefined => {
    const u = file.unwrap(arg);
    if (!/^(?:identifier|simple_identifier|ternary_expression|if_expression|when_expression|switch_expression)$/.test(u.type)) return undefined;
    const alts = alternatives(file, u);
    if (!alts?.length || (alts.length === 1 && !file.resolve(u).problems.length)) return undefined;
    const values = alts.map((a) => ({ a, r: file.resolve(a) }));
    if (values.some(({ r }) => r.problems.length)) return undefined;
    const note = alts.length > 1 ? `one of ${alts.length} branch values of ${u.text.replace(/\s+/g, " ").slice(0, 60)}` : `const ${u.text}`;
    return values.map(({ a, r }) => ({ view: new ResolvedView(() => ({ ...r, notes: [note, ...r.notes] }), a.text), loc: file.loc(alts.length > 1 ? a : arg) }));
  };

  /** The same for a queue, topic or subject name passed to a client the rules match; an unknown value stays dynamic. */
  const nameBranches = (kwargs: Record<string, ArgView>): { kwargs: Record<string, ArgView>; loc: ReturnType<SitterFile["loc"]> }[] | undefined => {
    for (const k of NAME_KWARGS) {
      const node = k in kwargs ? viewNode(kwargs[k]) : undefined;
      const values = node ? possibleValues(file, node) : [];
      if (values.length < 2) continue;
      return values.map((v) => ({ kwargs: { ...kwargs, [k]: new ResolvedView(() => ({ ...file.resolve(v.node), notes: [v.note!, ...file.resolve(v.node).notes] }), v.node.text) }, loc: file.loc(v.node) }));
    }
    return undefined;
  };

  // ---------------------------------------------------------------- pass 2: calls
  file.walk((n) => {
    if (!file.isCall(n)) return;
    const c = file.call(n);
    if (c && !c.chain && java) c.chain = newChain(n);
    if (!c?.chain) return;
    const rootName = strip(c.chain.root);
    const rootB = bindingOf(c.chain.root, n) ?? inheritedPanache(rootName, c.chain.path, n);
    const jdbc = jdbcChain(unit, c.chain.root, c.chain.path, rootB, n) ?? (rootB ? undefined : implicitJdbc(unit, bindingOf, c.chain.root, c.chain.path, n));
    const b = jdbc?.b ?? rootB;
    const ex = extraOf(c.chain.root, n);
    const path = jdbc?.path ?? (b?.origin === "class" && !c.chain.path.length ? [rootName] : c.chain.path);

    // rule-matcher call fact (+ builder setters as kwargs)
    if (b) {
      const kw: Record<string, ArgView> = c.kwargs.length ? kwargsRecord(file, c) : Object.create(null);
      for (const a of c.args) collectSetters(a, kw);
      resourceNameKw(c.args, kw);
      // resource accessors: of the binding (`users = db.getCollection("users")`) or in the chain (`db.getCollection("users").find()`)
      for (const s of stepsOf(file, n).steps.slice(0, -1)) {
        const acc = ACCESSORS[s.name];
        if (acc && acc.module.test(b.module) && s.args[0] && !(acc.kw in kw)) kw[acc.kw] = file.view(s.args[0]);
      }
      for (const [k, v] of Object.entries(accOf(c.chain.root, n) ?? {})) if (!(k in kw)) kw[k] = v;
      // MongoTemplate: explicit collection name (last string argument) or the entity class's @Document collection
      if (b.ctorName && MONGO_TEMPLATES.has(b.ctorName) && path.length === 1 && !("collection" in kw)) {
        const lastArg = c.args[c.args.length - 1];
        const cls = c.args.find((a) => isClassLiteral(a.text));
        const strLit = c.args.slice(1).find((a) => file.unwrap(a).type === "string_literal");
        if (c.args.length >= 2 && lastArg && !isClassLiteral(lastArg.text) && file.view(lastArg).isStringLike()) kw.collection = file.view(lastArg);
        else if (strLit) kw.collection = file.view(strLit);
        else if (cls) {
          kw.collection = tableView("documents", lastSeg(classLiteral(cls) ?? cls.text));
        }
      }
      requestKw(b, path, c.args, n, kw);
      const kwargs = Object.keys(kw).length ? kw : undefined;
      const call = { root: c.chain.root, binding: b, calleePath: path, args: c.args.map((a) => file.view(a)), ...(kwargs ? { kwargs } : {}), isNew: c.isNew, loc: file.loc(n) };
      const branches = SQL_MODULE.test(b.module) && c.args[0] ? branchValues(c.args[0]) : undefined;
      // one call per value, located at the value: matches are unique per rule and position
      const chosen = kwargs && branches === undefined ? nameBranches(kwargs) : undefined;
      if (branches) for (const v of branches) facts.calls.push({ ...call, args: [v.view, ...call.args.slice(1)], loc: v.loc });
      else if (chosen) for (const v of chosen) facts.calls.push({ ...call, kwargs: v.kwargs, loc: v.loc });
      else facts.calls.push(call);
    }

    const method = path[path.length - 1] ?? "";

    // Kafka producers / consumers
    if (b?.ctorName && path.length === 1) {
      if ((KAFKA_TEMPLATES.has(b.ctorName) || KAFKA_PRODUCERS.has(b.ctorName)) && method === "send" && c.args[0]) {
        const v = file.view(c.args[0]);
        const nw = v.asNew();
        const fw = KAFKA_TEMPLATES.has(b.ctorName) ? "spring-kafka" : "kafka-clients";
        if (nw && nw.name === "ProducerRecord" && nw.args[0]) for (const r of valuesOf(nw.args[0])) facts.producers.push(topicFact(r, nw.args[0].text, "kafka", file.loc(n), fw));
        else if (!nw && KAFKA_TEMPLATES.has(b.ctorName) && v.isStringLike()) for (const r of valuesOf(c.args[0])) facts.producers.push(topicFact(r, c.args[0].text, "kafka", file.loc(n), fw));
        else if (KAFKA_TEMPLATES.has(b.ctorName) || nw) facts.producers.push({ system: "kafka", topic: null, confidence: "dynamic", reason: `kafka topic not statically resolvable: ${c.args[0].text.slice(0, 80)}`, loc: file.loc(n), framework: fw });
      } else if (KAFKA_CONSUMERS.has(b.ctorName) && method === "subscribe" && c.args[0]) {
        const els = elements(file, c.args[0]);
        const single = els.length === 1 && els[0].id === file.unwrap(c.args[0]).id;
        if (single && !file.view(els[0]).isStringLike()) {
          facts.consumers.push({ system: "kafka", topic: null, confidence: "dynamic", reason: `kafka topics not statically resolvable: ${c.args[0].text.slice(0, 80)}`, loc: file.loc(n), framework: "kafka-clients" });
        } else for (const e of els) for (const r of valuesOf(e)) facts.consumers.push(topicFact(r, e.text, "kafka", file.loc(n), "kafka-clients"));
      }
    }

    if (b?.ctorName) messaging(b, path, c.args, n);

    // RestTemplate
    const kind = ex?.client;
    if (kind === "resttemplate" && path.length === 1 && method in REST_TEMPLATE && c.args[0]) {
      const fixed = REST_TEMPLATE[method];
      const url = resolveUrl(ex?.base, c.args[0]);
      for (const m of fixed ? [{ method: fixed }] : c.args[1] ? httpMethods(unit, c.args[1]) : ANY_METHOD) pushHttp(m.method, withMethod(url, m), c.args[0].text, n, "resttemplate");
    }

    // WebClient / RestClient: <client>.get().uri(...)
    if (method === "uri" && path.length >= 2) {
      const { steps } = stepsOf(file, n);
      const uriStep = steps[steps.length - 1];
      const verbStep = steps[steps.length - 2];
      const inline = rootName === "WebClient" || rootName === "RestClient";
      const k = kind === "webclient" || kind === "restclient" ? kind : inline ? (rootName === "WebClient" ? "webclient" : "restclient") : undefined;
      if (k && verbStep && (WEB_VERBS.has(verbStep.name) || verbStep.name === "method")) {
        const verbs = verbStep.name !== "method" ? [{ method: verbStep.name.toUpperCase() }] : verbStep.args[0] ? httpMethods(unit, verbStep.args[0]) : ANY_METHOD;
        let base = inline ? undefined : ex?.base;
        for (const s of steps.slice(0, -2)) {
          if (s.name === "baseUrl" && s.args[0]) base = s.args[0];
          else if (s.name === "create" && inline && s.args[0]) base = s.args[0];
        }
        let url: SyntaxNode | undefined = uriStep.args[0];
        if (url && isLambda(file.unwrap(url))) {
          const inner = file.nodesOfType(java ? "method_invocation" : "call_expression", file.unwrap(url)).map((x) => stepsOf(file, x).steps).flat().find((s) => s.name === "path" && s.args[0]);
          url = inner?.args[0];
        }
        for (const m of verbs) if (url) pushHttp(m.method, withMethod(resolveUrl(base, url), m), url.text, n, k);
        else facts.httpCalls.push({ method: m.method, path: null, confidence: "dynamic", reason: `URL is not statically resolvable: ${uriStep.node.text.slice(0, 80)}`, loc: file.loc(n), framework: k });
      }
    }

    // gRPC client calls
    const g = grpcChain(c.chain.root, path, n);
    if (g && g.rest.length) {
      const last = g.rest[g.rest.length - 1];
      const mid = g.rest.slice(0, -1);
      if (!/^with[A-Z]/.test(last) && !/^new\w*Stub$/.test(last) && !/^(?:getChannel|getCallOptions|build)$/.test(last) && mid.every((s) => /^with[A-Z]/.test(s))) {
        const p = protoFor(g.svc);
        const m = upperFirst(last);
        if (!p.rpcs || !p.rpcs.size || p.rpcs.has(m)) {
          const reason = p.reason ?? (p.rpcs && p.rpcs.size ? undefined : `rpc ${m} not confirmed by a .proto`);
          facts.rpcCalls.push({ service: p.fqn, method: m, confidence: reason ? "inferred" : "exact", ...(reason ? { reason } : {}), loc: file.loc(n), framework: "grpc-java" });
        }
      }
    }
  });

  // ---------------------------------------------------------------- classes: routes, feign, listeners, entities, grpc servers
  const listen = (a: Ann, at: SyntaxNode) => {
    const spec = LISTENERS[a.name];
    if (!spec) return;
    let val: SyntaxNode | undefined;
    for (const k of spec.attrs) val ??= a.named.get(k);
    if (!val && spec.positional) val = a.positional[0];
    const fw = a.name === "KafkaListener" ? "spring-kafka" : a.name === "SqsListener" ? "spring-cloud-aws" : a.name === "RabbitListener" ? "spring-amqp" : "spring-jms";
    if (!val) {
      const pattern = a.named.get("topicPattern");
      facts.consumers.push({ system: spec.system, topic: null, confidence: "dynamic", reason: pattern ? `topicPattern ${pattern.text.slice(0, 60)} is not a fixed topic` : `@${a.name} without a statically known destination`, loc: file.loc(at), framework: fw });
      return;
    }
    for (const e of elements(file, val)) facts.consumers.push(topicFact(file.resolve(e), e.text, spec.system, file.loc(at), fw, spec.last));
  };

  for (const cls of unit.classes()) {
    for (const a of cls.anns) listen(a, a.node);

    // JPA entity -> synthetic creation fact (rules/jvm.yaml jpa-entity)
    const ent = cls.anns.find((a) => a.name === "Entity");
    if (ent) {
      const module = imports.get("Entity")?.module ?? wildcards.find((w) => /^(?:jakarta|javax)\.persistence$/.test(w)) ?? "jakarta.persistence";
      facts.creations.push({ module, importedName: "Entity", ctorName: "Entity", args: [entityTable(unit, cls)!], isNew: false, loc: file.loc(ent.node) });
    }

    // JPA stored procedures: declared on an entity, or a Spring Data repository method
    const jpa = /^(?:jakarta|javax)\.persistence$/;
    for (const a of cls.anns.flatMap((x) => (unit.is(x, "NamedStoredProcedureQueries", jpa) ? nestedAnnotations(file, x) : [x]))) {
      const proc = a.named.get("procedureName");
      if (!unit.is(a, "NamedStoredProcedureQuery", jpa) || !proc) continue;
      facts.creations.push({ module: "jakarta.persistence", importedName: "NamedStoredProcedureQuery", ctorName: "NamedStoredProcedureQuery", args: [file.view(proc)], isNew: false, loc: file.loc(a.node) });
    }
    for (const m of cls.methods) {
      const a = annotationsOf(file, m).find((x) => unit.is(x, "Procedure", /^org\.springframework\.data\.jpa\.repository/));
      if (!a || a.named.has("name")) continue; // `name` refers to a @NamedStoredProcedureQuery
      const proc = a.positional[0] ?? a.named.get("procedureName") ?? a.named.get("value");
      const view = proc ? file.view(proc) : new LiteralView(methodName(file, m), ["procedure name derived from the repository method"]);
      facts.creations.push({ module: "org.springframework.data.jpa.repository.query", importedName: "Procedure", ctorName: "Procedure", args: [view], isNew: false, loc: file.loc(m) });
    }

    // gRPC server implementation
    const implBase = cls.supers.map((s) => /(?:^|\.)(\w+?)(?:Coroutine)?ImplBase$/.exec(s.replace(/<[\s\S]*$/, "").replace(/\(.*$/, "").trim())).find(Boolean);
    if (implBase) {
      const p = protoFor(implBase[1]);
      for (const m of cls.methods) {
        const name = upperFirst(methodName(file, m));
        if (!name) continue;
        if (p.rpcs && p.rpcs.size ? !p.rpcs.has(name) : !isOverride(file, m)) continue;
        facts.rpcServers.push({ service: p.fqn, method: name, loc: file.loc(m), framework: "grpc-java" });
      }
    }

    for (const m of cls.methods) {
      const anns = annotationsOf(file, m);
      for (const a of anns) listen(a, m);
    }
  }

  spring(j);
  routerFunctions(j);
  storedProcedures(j);
  jaxRs(j);
  jaxRsClient(j);
  httpClients(j);
  jms(j);
  reactiveMessaging(j);
  if (!java) ktor(j);
  lostDeclarations(j);
  return facts;
}

const javaExtractor: LanguageFactExtractor = { id: "java", extensions: [".java"], grammar: "java", hooks: jvmHooks, extractFile };
const kotlinExtractor: LanguageFactExtractor = { id: "kotlin", extensions: [".kt", ".kts"], grammar: "kotlin", hooks: jvmHooks, extractFile };

registerLanguage(javaExtractor);
registerLanguage(kotlinExtractor);
