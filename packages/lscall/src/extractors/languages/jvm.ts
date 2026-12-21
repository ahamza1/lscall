import type { Confidence } from "../../core/types.js";
import { applyConfigHit, type Resolved } from "../ts-shared.js";
import { registerLanguage } from "./registry.js";
import { kwargsRecord, named, type SitterFile, type SitterHooks, type SyntaxNode } from "./sitter.js";
import { toHttpTarget } from "./semantic.js";
import { jvmIndex, MONGO_REPO_BASES, type JvmIndex } from "./jvm-index.js";
import type { ArgView, LangBindingFact, LangCreationFact, LangFileFacts, LanguageExtractInput, LanguageFactExtractor, ProducerFact } from "./index.js";

/**
 * Java + Kotlin fact extractor (Phase 3, M3). Registers two extractors ("java" / grammar java and
 * "kotlin" / grammar kotlin) sharing one implementation; grammar differences are confined to the small
 * adapters below (annotations, declarations, classes, call steps).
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
 *   ctorArgs: [<E's table>] } so `ctorArg0` captures the table.
 * - calls: every call rooted at a binding (`this.x` roots too). AWS-SDK-v2-style builder arguments
 *   (`X.builder().bucket("b").key(k).build()`, or a `b -> b.bucket("b")` lambda) are exposed as kwargs
 *   (`kwarg:bucket`), Kotlin named args natively.
 * - creations: `new T(..)` of imported types, plus one synthetic creation per JPA `@Entity` class
 *   ({ module: jakarta|javax.persistence, ctorName: "Entity", args: [<table>] }).
 *
 * Framework semantics (-> factsToGraph):
 * - Spring MVC/WebFlux routes: @RestController/@Controller (any class with mapping annotations),
 *   class-level @RequestMapping prefix(es), @Get/Post/Put/Delete/PatchMapping, @RequestMapping(method =
 *   RequestMethod.X | {..}), value/path attributes, arrays (cross product). Feign `@FeignClient`
 *   interfaces produce client calls instead.
 * - Listeners: @KafkaListener(topics = "a" | {"a","b"} | ["a"] | CONST | "${prop}") -> kafka consumes
 *   (topicPattern -> dynamic); @SqsListener / @RabbitListener / @JmsListener -> queue consumes.
 * - KafkaTemplate.send(topic | ProducerRecord) and kafka-clients KafkaProducer.send(ProducerRecord) ->
 *   publishes; KafkaConsumer.subscribe(List.of(..)) -> consumes.
 * - HTTP clients: RestTemplate verbs / exchange(url, HttpMethod.X); WebClient / RestClient
 *   `.get().uri("/p", ..)`, `.method(HttpMethod.X).uri(..)`, base URL from `WebClient.create(base)` /
 *   `.baseUrl(base)` (field, constructor assignment or inline); RestTemplateBuilder.rootUri(base).
 * - gRPC: `XGrpc.newBlockingStub(ch).charge(r)` (also newStub/newFutureStub, `with*` options, stub
 *   fields/locals, Kotlin `XGrpcKt.XCoroutineStub(ch)`) -> grpc:<pkg.X>/<Charge>, pkg from the .proto
 *   in the scan; `class S extends XGrpc.XImplBase` overrides -> rpcServers.
 * - Spring `${prop[:default]}` placeholders (in string literals and @Value-injected fields/params)
 *   resolve through application*.properties|yml of the owning service, then the relaxed env name
 *   (BILLING_URL) through ctx.config; unresolved -> placeholder + problem (=> inferred/dynamic).
 */

// ------------------------------------------------------------------ small values

const MAPPINGS: Record<string, string | null> = {
  GetMapping: "GET",
  PostMapping: "POST",
  PutMapping: "PUT",
  DeleteMapping: "DELETE",
  PatchMapping: "PATCH",
  RequestMapping: null,
};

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

/** Package of well-known types, used only to disambiguate wildcard imports. */
const KNOWN_PKGS: Record<string, string> = {
  KafkaTemplate: "org.springframework.kafka.core",
  RestTemplate: "org.springframework.web.client",
  RestClient: "org.springframework.web.client",
  WebClient: "org.springframework.web.reactive.function.client",
  JdbcTemplate: "org.springframework.jdbc.core",
  NamedParameterJdbcTemplate: "org.springframework.jdbc.core.namedparam",
  RedisTemplate: "org.springframework.data.redis.core",
  StringRedisTemplate: "org.springframework.data.redis.core",
  EntityManager: "jakarta.persistence",
  Connection: "java.sql",
  Statement: "java.sql",
  PreparedStatement: "java.sql",
  S3Client: "software.amazon.awssdk.services.s3",
  SqsClient: "software.amazon.awssdk.services.sqs",
  KafkaProducer: "org.apache.kafka.clients.producer",
  KafkaConsumer: "org.apache.kafka.clients.consumer",
  SqsTemplate: "io.awspring.cloud.sqs.operations",
  S3Template: "io.awspring.cloud.s3",
};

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

const isClassLiteral = (text: string) => /(?:\.class|::class(?:\.java)?)$/.test(text.trim());

const upperFirst = (s: string) => (s ? s[0].toUpperCase() + s.slice(1) : s);
const lastSeg = (s: string) => s.slice(s.lastIndexOf(".") + 1);

/** A constant string as an ArgView (synthetic facts: entity / repository table names). */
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

// ------------------------------------------------------------------ Spring placeholders & @Value

const valueFields = new WeakMap<SitterFile, Map<string, SyntaxNode>>();

/** Substitute `${key[:default]}` Spring placeholders in a literal. */
function springResolve(file: SitterFile, text: string, depth: number): Resolved {
  const out: Resolved = { text: "", notes: [], problems: [], evidence: [] };
  const idx = jvmIndex(file.ctx);
  const props = idx.props.get(file.ctx.serviceOf(file.abs));
  const re = /\$\{([^}:]+)(?::([^}]*))?\}/g;
  let last = 0;
  for (let m: RegExpExecArray | null; (m = re.exec(text)); ) {
    out.text += text.slice(last, m.index);
    last = m.index + m[0].length;
    const key = m[1].trim();
    const p = props?.get(key);
    if (p && depth < 5) {
      const inner = p.value.includes("${") ? springResolve(file, p.value, depth + 1) : { text: p.value, notes: [], problems: [], evidence: [] };
      out.text += inner.text;
      out.notes.push(`spring property ${key} from ${p.rel}`, ...inner.notes);
      out.problems.push(...inner.problems);
      out.evidence!.push(`${p.rel}:${p.line}`, ...(inner.evidence ?? []));
      continue;
    }
    const envName = key.replace(/[.\-]/g, "_").toUpperCase();
    const tmp: Resolved = { text: "", notes: [], problems: [], evidence: [] };
    if (/^[A-Z_][A-Z0-9_]*$/.test(envName) && applyConfigHit(file.ctx, tmp, envName, file.abs, (f) => `env ${envName} from ${f}`)) {
      out.text += tmp.text;
      out.notes.push(...(tmp.notes.length ? tmp.notes : [`spring property ${key} via ${envName}`]));
      out.evidence!.push(...(tmp.evidence ?? []));
      continue;
    }
    if (m[2] !== undefined) {
      out.text += m[2];
      out.notes.push("fallback default used");
      continue;
    }
    out.text += "${" + key + "}";
    out.problems.push(`unresolved Spring property: ${key}`);
  }
  out.text += text.slice(last);
  return out;
}

const hooks: SitterHooks = {
  resolve(file, node, depth) {
    const u = file.unwrap(node);
    if (u.type === "string_literal" || u.type === "text_block") {
      const lit = file.stringLiteral(u);
      return lit !== undefined && lit.includes("${") ? springResolve(file, lit, depth) : undefined;
    }
    const vf = valueFields.get(file);
    if (!vf || !vf.size) return undefined;
    let name: string | undefined;
    if (u.type === "identifier" || u.type === "simple_identifier") name = u.text;
    else if (u.type === "field_access" || u.type === "navigation_expression") {
      const ch = file.chain(u);
      if (ch && ch.root.startsWith("this.") && !ch.path.length) name = ch.root.slice(5);
    }
    const v = name !== undefined ? vf.get(name) : undefined;
    if (!v || v.id === u.id) return undefined;
    const r = file.resolve(v, depth + 1);
    r.notes.unshift(`@Value ${name}`);
    return r;
  },
};

// ------------------------------------------------------------------ grammar adapters

interface Ann {
  name: string;
  node: SyntaxNode;
  positional: SyntaxNode[];
  named: Map<string, SyntaxNode>;
}

function parseAnn(file: SitterFile, a: SyntaxNode): Ann | undefined {
  const ann: Ann = { name: "", node: a, positional: [], named: new Map() };
  if (file.language === "java") {
    if (a.type !== "annotation" && a.type !== "marker_annotation") return undefined;
    ann.name = lastSeg(a.childForFieldName("name")?.text ?? "");
    for (const c of named(a.childForFieldName("arguments"))) {
      if (c.type === "element_value_pair") {
        const k = c.childForFieldName("key");
        const v = c.childForFieldName("value");
        if (k && v && !ann.named.has(k.text)) ann.named.set(k.text, v);
      } else ann.positional.push(c);
    }
    return ann.name ? ann : undefined;
  }
  if (a.type !== "annotation") return undefined;
  const kids = named(a);
  const ut = kids.find((k) => k.type === "user_type");
  const ci = kids.find((k) => k.type === "constructor_invocation");
  const typeNode = ut ?? (ci ? named(ci).find((k) => k.type === "user_type") : undefined);
  if (!typeNode) return undefined;
  ann.name = lastSeg(typeNode.text.replace(/<[\s\S]*$/, ""));
  const va = ci ? named(ci).find((k) => k.type === "value_arguments") : undefined;
  for (const arg of named(va)) {
    if (arg.type !== "value_argument") continue;
    const ak = named(arg);
    const hasEq = arg.children.some((c) => c && !c.isNamed && c.type === "=");
    if (hasEq && ak.length >= 2 && ak[0].type === "simple_identifier") {
      if (!ann.named.has(ak[0].text)) ann.named.set(ak[0].text, ak[ak.length - 1]);
    } else if (ak.length) ann.positional.push(ak[ak.length - 1]);
  }
  return ann;
}

function annotationsOf(file: SitterFile, decl: SyntaxNode): Ann[] {
  const out: Ann[] = [];
  for (const mods of named(decl).filter((k) => k.type === "modifiers" || k.type === "parameter_modifiers")) {
    for (const a of named(mods)) {
      const p = parseAnn(file, a);
      if (p) out.push(p);
    }
  }
  return out;
}

/** Elements of an annotation array value (`{"a","b"}`, `["a"]`, `arrayOf("a")`), or the value itself. */
function elements(file: SitterFile, node: SyntaxNode): SyntaxNode[] {
  const u = file.unwrap(node);
  if (u.type === "element_value_array_initializer" || u.type === "collection_literal" || u.type === "array_initializer") return named(u);
  if (file.isCall(u)) {
    const c = file.call(u);
    const fn = c?.chain ? [c.chain.root, ...c.chain.path].join(".") : "";
    if (c && /^(?:arrayOf|listOf|setOf|List\.of|Set\.of|Arrays\.asList|Collections\.singletonList|Collections\.singleton|mutableListOf)$/.test(fn)) return c.args;
  }
  return [u];
}

const enumName = (n: SyntaxNode) => lastSeg(n.text.trim());

interface TypeInfo {
  base: string;
  simple: string;
  outer?: string;
  module?: string;
}

interface ClassInfo {
  node: SyntaxNode;
  name: string;
  anns: Ann[];
  supers: string[];
  isInterface: boolean;
  methods: SyntaxNode[];
}

function classesOf(file: SitterFile): ClassInfo[] {
  const out: ClassInfo[] = [];
  const java = file.language === "java";
  const types = java ? ["class_declaration", "interface_declaration", "record_declaration", "enum_declaration"] : ["class_declaration", "object_declaration"];
  for (const n of file.nodesOfType(types)) {
    const info: ClassInfo = { node: n, name: "", anns: annotationsOf(file, n), supers: [], isInterface: false, methods: [] };
    let body: SyntaxNode | null | undefined;
    if (java) {
      info.name = n.childForFieldName("name")?.text ?? "";
      info.isInterface = n.type === "interface_declaration";
      const sc = n.childForFieldName("superclass");
      if (sc) info.supers.push(...named(sc).map((t) => t.text));
      for (const k of named(n)) {
        if (k.type === "super_interfaces" || k.type === "extends_interfaces") {
          for (const tl of named(k)) info.supers.push(...(tl.type === "type_list" ? named(tl) : [tl]).map((t) => t.text));
        }
      }
      body = n.childForFieldName("body");
      info.methods = named(body).filter((m) => m.type === "method_declaration");
    } else {
      info.name = named(n).find((k) => k.type === "type_identifier")?.text ?? "";
      info.isInterface = n.children.some((c) => c?.type === "interface");
      for (const d of named(n).filter((k) => k.type === "delegation_specifier")) {
        const t = named(d)[0];
        if (!t) continue;
        const ut = t.type === "constructor_invocation" ? named(t).find((k) => k.type === "user_type") : t;
        if (ut) info.supers.push(ut.text);
      }
      body = named(n).find((k) => k.type === "class_body" || k.type === "enum_class_body");
      info.methods = named(body).filter((m) => m.type === "function_declaration");
    }
    out.push(info);
  }
  return out;
}

function methodName(file: SitterFile, m: SyntaxNode): string {
  if (file.language === "java") return m.childForFieldName("name")?.text ?? "";
  return named(m).find((k) => k.type === "simple_identifier")?.text ?? "";
}

function isOverride(file: SitterFile, m: SyntaxNode): boolean {
  if (file.language === "java") return annotationsOf(file, m).some((a) => a.name === "Override");
  const mods = named(m).find((k) => k.type === "modifiers");
  return !!mods && named(mods).some((k) => k.type === "member_modifier" && k.text === "override");
}

interface Step {
  name: string;
  node: SyntaxNode;
  args: SyntaxNode[];
}

/** Call steps of a fluent chain, innermost first, plus the non-call root expression (if any). */
function stepsOf(file: SitterFile, n: SyntaxNode): { root: SyntaxNode | null; steps: Step[] } {
  const steps: Step[] = [];
  let cur = file.unwrap(n);
  for (let guard = 0; guard < 100; guard++) {
    if (file.language === "java" && cur.type === "method_invocation") {
      steps.unshift({ name: cur.childForFieldName("name")?.text ?? "", node: cur, args: file.call(cur)?.args ?? [] });
      const obj = cur.childForFieldName("object");
      if (!obj) return { root: null, steps };
      cur = file.unwrap(obj);
      continue;
    }
    if (file.language === "kotlin" && cur.type === "call_expression") {
      const callee = cur.namedChild(0);
      const args = file.call(cur)?.args ?? [];
      if (callee?.type === "navigation_expression") {
        const suf = named(callee).find((c) => c.type === "navigation_suffix");
        const id = suf ? named(suf).find((c) => c.type === "simple_identifier") : undefined;
        steps.unshift({ name: id?.text ?? "", node: cur, args });
        const recv = callee.namedChild(0);
        if (!recv) return { root: null, steps };
        cur = file.unwrap(recv);
        continue;
      }
      if (callee?.type === "simple_identifier") steps.unshift({ name: callee.text, node: cur, args });
      return { root: null, steps };
    }
    return { root: cur, steps };
  }
  return { root: cur, steps };
}

function isLambda(n: SyntaxNode): boolean {
  return n.type === "lambda_expression" || n.type === "lambda_literal" || n.type === "annotated_lambda";
}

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

function extractFile(input: LanguageExtractInput): LangFileFacts {
  const { file, abs, rel, service, ctx, language } = input;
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
  const framework = "spring";

  // ---------------------------------------------------------------- imports
  const imports = new Map<string, { module: string; name: string }>();
  const wildcards: string[] = [];
  let pkg = "";
  for (const n of named(file.root)) {
    if (java && n.type === "package_declaration") pkg = named(n).find((k) => k.type === "scoped_identifier" || k.type === "identifier")?.text ?? "";
    if (!java && n.type === "package_header") pkg = named(n).find((k) => k.type === "identifier")?.text ?? "";
  }
  const importNodes = java ? named(file.root).filter((n) => n.type === "import_declaration") : file.nodesOfType("import_header");
  for (const n of importNodes) {
    const idn = named(n).find((k) => k.type === "scoped_identifier" || k.type === "identifier");
    if (!idn) continue;
    const full = idn.text.replace(/\s+/g, "");
    const wildcard = java ? named(n).some((k) => k.type === "asterisk") : named(n).some((k) => k.type === "wildcard_import");
    const isStatic = java && n.children.some((c) => c?.type === "static");
    if (wildcard) {
      facts.imports.push({ module: full, kind: "namespace", importedName: "*", loc: file.loc(n) });
      if (!isStatic) wildcards.push(full);
      continue;
    }
    const module = full.slice(0, Math.max(0, full.lastIndexOf(".")));
    const name = lastSeg(full);
    const alias = !java ? named(named(n).find((k) => k.type === "import_alias")).find((k) => k.type === "type_identifier" || k.type === "simple_identifier")?.text : undefined;
    const local = alias ?? name;
    facts.imports.push({ module, kind: "named", local, importedName: name, loc: file.loc(n) });
    if (!imports.has(local)) imports.set(local, { module, name });
  }

  const typeInfo = (text: string): TypeInfo | undefined => {
    const base = text.replace(/<[\s\S]*$/, "").replace(/\[\s*\]/g, "").replace(/[?\s]/g, "").replace(/^@\w+/, "");
    if (!base || base === "var" || base === "val") return undefined;
    const segs = base.split(".");
    const simple = segs[segs.length - 1];
    if (segs.length > 1 && /^[a-z]/.test(segs[0])) {
      const firstUpper = segs.findIndex((s) => /^[A-Z]/.test(s));
      const module = segs.slice(0, firstUpper < 0 ? -1 : firstUpper).join(".");
      return { base, simple, outer: segs.length - firstUpper > 1 && firstUpper >= 0 ? segs[firstUpper] : undefined, module };
    }
    let outer = segs.length > 1 ? segs[0] : undefined;
    const head = outer ?? simple;
    const imp = imports.get(head);
    let module = imp?.module;
    if (!module && KNOWN_PKGS[head] && wildcards.includes(KNOWN_PKGS[head])) module = KNOWN_PKGS[head];
    // aliased imports (Kotlin `import a.B as C`): report the real class name
    if (imp && outer) outer = imp.name;
    return { base, simple: imp && !outer ? imp.name : simple, outer, module };
  };

  // ---------------------------------------------------------------- bindings
  const scope = new Map<string, LangBindingFact>();
  const extras = new Map<string, Extra>();
  const createdAt = new Map<number, LangCreationFact>();
  const strip = (root: string) => (root.startsWith("this.") ? root.slice(5) : root);
  const lookup = (root: string) => scope.get(strip(root));

  const addBinding = (b: LangBindingFact) => {
    facts.bindings.push(b);
    if (!scope.has(b.name)) scope.set(b.name, b);
  };
  const mergeExtra = (name: string, e: Extra) => {
    const cur = extras.get(name) ?? {};
    for (const k of Object.keys(e) as (keyof Extra)[]) if (e[k] !== undefined && cur[k] === undefined) (cur as Record<string, unknown>)[k] = e[k];
    if (Object.keys(cur).length) extras.set(name, cur);
  };

  for (const [local, imp] of [...imports.entries()]) addBinding({ name: local, module: imp.module, importedName: imp.name, ctorArgs: [], origin: "import" });

  /** binding name -> resource kwargs inherited from an accessor (see ACCESSORS). */
  const accKw = new Map<string, Record<string, ArgView>>();

  /** Single-arg builder setters of `X.builder().a(1).build()` / `b -> b.a(1)` lambdas, then nested builders (first wins). */
  const collectSetters = (a: SyntaxNode, into: Record<string, ArgView>, depth = 0) => {
    let u = file.unwrap(a);
    if (depth > 0 && (u.type === "identifier" || u.type === "simple_identifier")) {
      const init = file.constNode(u.text);
      if (init) u = file.unwrap(init);
    }
    let setters: Step[] = [];
    if (isLambda(u)) {
      const outer = file.nodesOfType(java ? "method_invocation" : "call_expression", u)[0];
      if (outer) setters = stepsOf(file, outer).steps;
    } else if (file.isCall(u)) {
      const st = stepsOf(file, u).steps;
      const bi = st.findIndex((s) => s.name === "builder");
      if (bi >= 0) setters = st.slice(bi + 1);
      else if (depth > 0) {
        // nested collection of builders: `entries(List.of(Entry.builder()..build()))`
        for (const e of elements(file, u)) if (e.id !== u.id) collectSetters(e, into, depth + 1);
      }
    }
    const nested: SyntaxNode[] = [];
    for (const s of setters) {
      if (s.args.length !== 1 || s.name === "build") continue;
      if (!(s.name in into)) into[s.name] = file.view(s.args[0]);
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

  const repoBinding = (name: string, ti: TypeInfo): LangBindingFact | undefined => {
    const repo = idx.repos.get(ti.simple);
    if (!repo) return undefined;
    if (MONGO_REPO_BASES.has(repo.base)) {
      const doc = idx.documents.get(repo.entity);
      const coll = doc?.table ?? repo.entity[0].toLowerCase() + repo.entity.slice(1);
      return { name, module: "org.springframework.data.mongodb.repository", importedName: repo.base, ctorName: repo.base, ctorArgs: [new LiteralView(coll, doc ? [] : [`document ${repo.entity} has no @Document in scan`])], origin: "inject" };
    }
    const ent = idx.entities.get(repo.entity);
    const table = ent?.table ?? repo.entity.toLowerCase();
    const module = repo.base.startsWith("Jpa") ? "org.springframework.data.jpa.repository" : "org.springframework.data.repository";
    return { name, module, importedName: repo.base, ctorName: repo.base, ctorArgs: [new LiteralView(table, ent ? [] : [`entity ${repo.entity} has no @Entity in scan`])], origin: "inject" };
  };

  /** gRPC service short name from `XGrpc.newBlockingStub(..)` / `XGrpcKt.XCoroutineStub(..)` chains. */
  const grpcChain = (rootName: string, path: string[]): { svc: string; rest: string[] } | undefined => {
    const ex = extras.get(strip(rootName));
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
  const fromExpr = (name: string, init: SyntaxNode): { b?: LangBindingFact; extra: Extra } => {
    const u = file.unwrap(init);
    const extra: Extra = {};
    const cr = creationFor(u);
    if (cr) {
      const b: LangBindingFact = { name, module: cr.module, importedName: cr.importedName, ctorName: cr.ctorName, ctorArgs: cr.args, ...(cr.kwargs ? { ctorKwargs: cr.kwargs } : {}), origin: "new" };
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
    if (!file.isCall(u)) return { extra };
    const c = file.call(u);
    if (!c?.chain) return { extra };
    const { steps } = stepsOf(file, u);
    const rootName = strip(c.chain.root);
    const rootB = scope.get(rootName);
    const rootX = extras.get(rootName);
    // gRPC stubs
    const g = grpcChain(c.chain.root, c.chain.path);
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
    const inherited = accKw.get(rootName);
    if (acc && acc.module.test(rootB.module) && lastStep.args[0]) {
      if (!accKw.has(name)) accKw.set(name, { ...inherited, [acc.kw]: file.view(lastStep.args[0]) });
      return { b: { ...rootB, name, ctorName: acc.ctor, importedName: acc.ctor, ctorArgs: lastStep.args.map((a) => file.view(a)), origin: "derived" }, extra };
    }
    if (inherited && !accKw.has(name)) accKw.set(name, inherited);
    return { b: { ...rootB, name, origin: "derived" }, extra };
  };

  const bindDecl = (name: string, typeNode: SyntaxNode | null | undefined, init: SyntaxNode | null | undefined, anns: Ann[]) => {
    if (!name) return;
    const value = anns.find((a) => a.name === "Value");
    if (value) {
      const v = value.positional[0] ?? value.named.get("value");
      if (v) {
        let vf = valueFields.get(file);
        if (!vf) valueFields.set(file, (vf = new Map()));
        if (!vf.has(name)) vf.set(name, v);
      }
    }
    const ti = typeNode ? typeInfo(typeNode.text) : undefined;
    let b: LangBindingFact | undefined = ti ? repoBinding(name, ti) : undefined;
    const extra: Extra = {};
    if (ti) {
      Object.assign(extra, clientKind(ti.simple, ti.outer));
      const g = grpcOfType(ti);
      if (g) extra.grpc = g;
    }
    if (!b && init) {
      const r = fromExpr(name, init);
      b = r.b;
      for (const k of Object.keys(r.extra) as (keyof Extra)[]) if (extra[k] === undefined) (extra as Record<string, unknown>)[k] = r.extra[k];
      if (b && b.origin === "derived" && ti?.module) b = { ...b, module: ti.module, importedName: ti.simple, ctorName: ti.simple };
    }
    if (!b && ti?.module) b = { name, module: ti.module, importedName: ti.simple, ctorName: ti.simple, ctorArgs: [], origin: "inject" };
    if (b) addBinding(b);
    mergeExtra(name, extra);
  };

  // pass 1: declarations, assignments, creations (document order)
  file.walk((n) => {
    const t = n.type;
    if (java) {
      if (t === "field_declaration" || t === "local_variable_declaration" || t === "constant_declaration") {
        const anns = annotationsOf(file, n);
        for (const d of n.childrenForFieldName("declarator")) if (d) bindDecl(d.childForFieldName("name")?.text ?? "", n.childForFieldName("type"), d.childForFieldName("value"), anns);
      } else if (t === "formal_parameter" || t === "resource") {
        bindDecl(n.childForFieldName("name")?.text ?? "", n.childForFieldName("type"), n.childForFieldName("value"), annotationsOf(file, n));
      } else if (t === "assignment_expression") {
        const l = n.childForFieldName("left");
        const r = n.childForFieldName("right");
        const ch = l ? file.chain(l) : undefined;
        if (r && ch && !ch.path.length) {
          const name = strip(ch.root);
          const res = fromExpr(name, r);
          if (res.b && !scope.has(name)) addBinding(res.b);
          mergeExtra(name, res.extra);
        }
      } else if (t === "object_creation_expression") creationFor(n);
      else if (t === "method_invocation") builderCreation(n);
    } else {
      if (t === "class_parameter" || t === "parameter") {
        const kids = named(n);
        const id = kids.find((k) => k.type === "simple_identifier");
        const ty = kids.find((k) => k.type === "user_type" || k.type === "nullable_type");
        const init = t === "class_parameter" && ty ? kids[kids.indexOf(ty) + 1] : undefined;
        bindDecl(id?.text ?? "", ty, init, annotationsOf(file, n));
      } else if (t === "property_declaration") {
        const kids = named(n);
        const vi = kids.findIndex((k) => k.type === "variable_declaration");
        if (vi >= 0) {
          const vd = named(kids[vi]);
          const id = vd.find((k) => k.type === "simple_identifier");
          const ty = vd.find((k) => k.type === "user_type" || k.type === "nullable_type");
          const init = kids.slice(vi + 1).find((k) => !/^(?:type_constraints|getter|setter|property_delegate|modifiers)$/.test(k.type));
          bindDecl(id?.text ?? "", ty, init, annotationsOf(file, n));
        }
      } else if (t === "assignment") {
        const kids = named(n);
        const l = kids.find((k) => k.type === "directly_assignable_expression");
        const r = kids[kids.length - 1];
        const lt = l?.text.replace(/^this\./, "");
        if (l && r && r.id !== l.id && lt && /^\w+$/.test(lt)) {
          const res = fromExpr(lt, r);
          if (res.b && !scope.has(lt)) addBinding(res.b);
          mergeExtra(lt, res.extra);
        }
      } else if (t === "call_expression") {
        creationFor(n);
        builderCreation(n);
      }
    }
  });

  // ---------------------------------------------------------------- helpers for semantic facts
  const merge = (out: Resolved, r: Resolved) => {
    out.text += r.text;
    out.notes.push(...r.notes);
    out.problems.push(...r.problems);
    out.evidence!.push(...(r.evidence ?? []));
  };

  const joinPaths = (parts: (SyntaxNode | null)[]): Resolved => {
    const out: Resolved = { text: "", notes: [], problems: [], evidence: [] };
    for (const p of parts) {
      if (!p) continue;
      const r = file.resolve(p);
      if (!r.text) {
        merge(out, r);
        continue;
      }
      if (out.text && !out.text.endsWith("/") && !r.text.startsWith("/")) out.text += "/";
      if (out.text.endsWith("/") && r.text.startsWith("/")) out.text = out.text.slice(0, -1);
      merge(out, r);
    }
    if (!out.text) out.text = "/";
    return out;
  };

  const topicFact = (r: Resolved, exprText: string, system: string, loc: ReturnType<SitterFile["loc"]>, fw: string, last = false): ProducerFact => {
    let text = r.text.trim();
    if (last && text) text = text.slice(Math.max(text.lastIndexOf("/"), text.lastIndexOf(":")) + 1);
    if (r.problems.length || !text || text.includes("${")) {
      const why = [...new Set(r.problems)];
      return { system, topic: null, confidence: "dynamic", reason: `${system} topic not statically resolvable: ${exprText.slice(0, 80)}${why.length ? " (" + why.join("; ") + ")" : ""}`, loc, framework: fw };
    }
    const conf: Confidence = r.notes.length ? "inferred" : "exact";
    const ev = r.evidence && r.evidence.length ? r.evidence : undefined;
    return { system, topic: text, confidence: conf, ...(r.notes.length ? { reason: r.notes.join("; ") } : {}), ...(ev ? { evidence: ev } : {}), loc, framework: fw };
  };

  const resolveUrl = (base: SyntaxNode | undefined, url: SyntaxNode | undefined, prefix?: Resolved): Resolved => {
    const out: Resolved = { text: "", notes: [], problems: [], evidence: [] };
    const ur = url ? file.resolve(url) : { text: "", notes: [], problems: [], evidence: [] };
    if (base && !/^[a-z][a-z0-9+.-]*:\/\//i.test(ur.text)) {
      merge(out, file.resolve(base));
      if (prefix) {
        if (out.text.endsWith("/") && prefix.text.startsWith("/")) out.text = out.text.slice(0, -1);
        merge(out, prefix);
      }
      if (ur.text && !out.text.endsWith("/") && !ur.text.startsWith("/")) out.text += "/";
      if (out.text.endsWith("/") && ur.text.startsWith("/")) out.text = out.text.slice(0, -1);
    } else if (prefix) merge(out, prefix);
    merge(out, ur);
    return out;
  };

  const pushHttp = (method: string, r: Resolved, exprText: string, n: SyntaxNode, fw: string, extraReason?: string) => {
    const t = toHttpTarget(r, exprText);
    const reasons = extraReason ? [...t.reasons, extraReason] : t.reasons;
    facts.httpCalls.push({
      method,
      path: t.path,
      confidence: t.confidence,
      reason: reasons.join("; ") || undefined,
      ...(r.evidence && r.evidence.length ? { evidence: [...r.evidence] } : {}),
      loc: file.loc(n),
      framework: fw,
    });
  };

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
    if ("resolveString" in node) facts[dir].push(topicFact(node.resolveString(ctx), node.text, system, loc, fw));
    else facts[dir].push(topicFact(file.resolve(node), node.text, system, loc, fw));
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
      const init = file.constNode(u.text);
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

  // ---------------------------------------------------------------- pass 2: calls
  file.walk((n) => {
    if (!file.isCall(n)) return;
    const c = file.call(n);
    if (!c?.chain) return;
    const rootName = strip(c.chain.root);
    const b = scope.get(rootName);
    const ex = extras.get(rootName);
    const path = c.chain.path;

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
      for (const [k, v] of Object.entries(accKw.get(rootName) ?? {})) if (!(k in kw)) kw[k] = v;
      // MongoTemplate: explicit collection name (last string argument) or the entity class's @Document collection
      if (b.ctorName && MONGO_TEMPLATES.has(b.ctorName) && path.length === 1 && !("collection" in kw)) {
        const lastArg = c.args[c.args.length - 1];
        const cls = c.args.find((a) => isClassLiteral(a.text));
        const strLit = c.args.slice(1).find((a) => file.unwrap(a).type === "string_literal");
        if (c.args.length >= 2 && lastArg && !isClassLiteral(lastArg.text) && file.view(lastArg).isStringLike()) kw.collection = file.view(lastArg);
        else if (strLit) kw.collection = file.view(strLit);
        else if (cls) {
          const ent = cls.text.trim().replace(/(?:\.class|::class(?:\.java)?)$/, "");
          const simple = lastSeg(ent);
          const doc = idx.documents.get(simple);
          kw.collection = new LiteralView(doc?.table ?? simple[0].toLowerCase() + simple.slice(1), doc ? [] : [`document ${simple} has no @Document in scan`]);
        }
      }
      const kwargs = Object.keys(kw).length ? kw : undefined;
      facts.calls.push({ root: c.chain.root, binding: b, calleePath: path, args: c.args.map((a) => file.view(a)), ...(kwargs ? { kwargs } : {}), isNew: c.isNew, loc: file.loc(n) });
    }

    const method = path[path.length - 1] ?? "";

    // Kafka producers / consumers
    if (b?.ctorName && path.length === 1) {
      if ((KAFKA_TEMPLATES.has(b.ctorName) || KAFKA_PRODUCERS.has(b.ctorName)) && method === "send" && c.args[0]) {
        const v = file.view(c.args[0]);
        const nw = v.asNew();
        const fw = KAFKA_TEMPLATES.has(b.ctorName) ? "spring-kafka" : "kafka-clients";
        if (nw && nw.name === "ProducerRecord" && nw.args[0]) facts.producers.push(topicFact(nw.args[0].resolveString(ctx), nw.args[0].text, "kafka", file.loc(n), fw));
        else if (!nw && KAFKA_TEMPLATES.has(b.ctorName) && v.isStringLike()) facts.producers.push(topicFact(file.resolve(c.args[0]), c.args[0].text, "kafka", file.loc(n), fw));
        else if (KAFKA_TEMPLATES.has(b.ctorName) || nw) facts.producers.push({ system: "kafka", topic: null, confidence: "dynamic", reason: `kafka topic not statically resolvable: ${c.args[0].text.slice(0, 80)}`, loc: file.loc(n), framework: fw });
      } else if (KAFKA_CONSUMERS.has(b.ctorName) && method === "subscribe" && c.args[0]) {
        const els = elements(file, c.args[0]);
        const single = els.length === 1 && els[0].id === file.unwrap(c.args[0]).id;
        if (single && !file.view(els[0]).isStringLike()) {
          facts.consumers.push({ system: "kafka", topic: null, confidence: "dynamic", reason: `kafka topics not statically resolvable: ${c.args[0].text.slice(0, 80)}`, loc: file.loc(n), framework: "kafka-clients" });
        } else for (const e of els) facts.consumers.push(topicFact(file.resolve(e), e.text, "kafka", file.loc(n), "kafka-clients"));
      }
    }

    if (b?.ctorName) messaging(b, path, c.args, n);

    // RestTemplate
    const kind = ex?.client;
    if (kind === "resttemplate" && path.length === 1 && method in REST_TEMPLATE && c.args[0]) {
      let verb = REST_TEMPLATE[method];
      let why: string | undefined;
      if (!verb) {
        verb = c.args[1] ? enumName(file.unwrap(c.args[1])).toUpperCase() : "ANY";
        if (!/^[A-Z]+$/.test(verb)) {
          why = `HTTP method not statically resolvable: ${c.args[1]?.text.slice(0, 40)}`;
          verb = "ANY";
        }
      }
      pushHttp(verb, resolveUrl(ex?.base, c.args[0]), c.args[0].text, n, "resttemplate", why);
    }

    // WebClient / RestClient: <client>.get().uri(...)
    if (method === "uri" && path.length >= 2) {
      const { steps } = stepsOf(file, n);
      const uriStep = steps[steps.length - 1];
      const verbStep = steps[steps.length - 2];
      const inline = rootName === "WebClient" || rootName === "RestClient";
      const k = kind === "webclient" || kind === "restclient" ? kind : inline ? (rootName === "WebClient" ? "webclient" : "restclient") : undefined;
      if (k && verbStep && (WEB_VERBS.has(verbStep.name) || verbStep.name === "method")) {
        let verb = verbStep.name.toUpperCase();
        let why: string | undefined;
        if (verbStep.name === "method") {
          verb = verbStep.args[0] ? enumName(file.unwrap(verbStep.args[0])).toUpperCase() : "ANY";
          if (!/^[A-Z]+$/.test(verb)) {
            why = `HTTP method not statically resolvable: ${verbStep.args[0]?.text.slice(0, 40)}`;
            verb = "ANY";
          }
        }
        let base = inline ? undefined : ex?.base;
        for (const s of steps.slice(0, -2)) {
          if (s.name === "baseUrl" && s.args[0]) base = s.args[0];
          else if (s.name === "create" && inline && s.args[0]) base = s.args[0];
        }
        let url: SyntaxNode | undefined = uriStep.args[0];
        if (url && isLambda(file.unwrap(url))) {
          const inner = file.nodesOfType(java ? "method_invocation" : "call_expression", file.unwrap(url)).map((x) => stepsOf(file, x).steps).flat().find((s) => s.name === "path" && s.args[0]);
          url = inner?.args[0];
          why = [why, "URI from uriBuilder lambda (.path)"].filter(Boolean).join("; ");
        }
        if (url) pushHttp(verb, resolveUrl(base, url), url.text, n, k);
        else facts.httpCalls.push({ method: verb, path: null, confidence: "dynamic", reason: `URL is not statically resolvable: ${uriStep.node.text.slice(0, 80)}`, loc: file.loc(n), framework: k });
      }
    }

    // gRPC client calls
    const g = grpcChain(c.chain.root, path);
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
  const mappingOf = (a: Ann): { methods: string[]; paths: (SyntaxNode | null)[] } | undefined => {
    if (!(a.name in MAPPINGS)) return undefined;
    const pv = a.positional[0] ?? a.named.get("value") ?? a.named.get("path");
    const paths = pv ? elements(file, pv) : [null];
    let methods: string[];
    const fixed = MAPPINGS[a.name];
    if (fixed) methods = [fixed];
    else {
      const mv = a.named.get("method");
      methods = mv ? elements(file, mv).map((e) => enumName(e).toUpperCase()) : ["ANY"];
    }
    return { methods, paths: paths.length ? paths : [null] };
  };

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

  for (const cls of classesOf(file)) {
    const annNames = new Set(cls.anns.map((a) => a.name));
    const classMap = cls.anns.find((a) => a.name === "RequestMapping");
    const prefixes = classMap ? (mappingOf(classMap)?.paths ?? [null]) : [null];
    const feign = cls.anns.find((a) => a.name === "FeignClient");

    for (const a of cls.anns) listen(a, a.node);

    // JPA entity -> synthetic creation fact (rules/jvm.yaml jpa-entity)
    const ent = cls.anns.find((a) => a.name === "Entity");
    if (ent) {
      const tbl = cls.anns.find((a) => a.name === "Table");
      const nameNode = tbl?.named.get("name") ?? ent.named.get("name");
      const module = imports.get("Entity")?.module ?? wildcards.find((w) => /^(?:jakarta|javax)\.persistence$/.test(w)) ?? "jakarta.persistence";
      facts.creations.push({ module, importedName: "Entity", ctorName: "Entity", args: [nameNode ? file.view(nameNode) : new LiteralView(cls.name)], isNew: false, loc: file.loc(ent.node) });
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
      for (const a of anns) {
        const mp = mappingOf(a);
        if (!mp) continue;
        for (const pre of prefixes) {
          for (const p of mp.paths) {
            for (const verb of mp.methods) {
              const exprText = [pre?.text, p?.text].filter(Boolean).join(" + ") || '""';
              if (feign) {
                const fp = feign.named.get("path");
                const prefix = joinPaths([fp ?? null, pre, p]);
                const base = feign.named.get("url");
                const r = resolveUrl(base, undefined, prefix);
                pushHttp(verb === "ANY" ? "ANY" : verb, r, exprText, m, "feign");
              } else {
                const r = joinPaths([pre, p]);
                const t = toHttpTarget(r, exprText, true);
                facts.routes.push({
                  method: verb,
                  path: t.path,
                  confidence: t.confidence,
                  reason: t.reasons.join("; ") || undefined,
                  ...(r.evidence && r.evidence.length ? { evidence: [...r.evidence] } : {}),
                  loc: file.loc(m),
                  framework: annNames.has("RestController") || annNames.has("Controller") ? framework : "spring-mapping",
                });
              }
            }
          }
        }
      }
    }
  }

  return facts;
}

const javaExtractor: LanguageFactExtractor = { id: "java", extensions: [".java"], grammar: "java", hooks, extractFile };
const kotlinExtractor: LanguageFactExtractor = { id: "kotlin", extensions: [".kt", ".kts"], grammar: "kotlin", hooks, extractFile };

registerLanguage(javaExtractor);
registerLanguage(kotlinExtractor);
