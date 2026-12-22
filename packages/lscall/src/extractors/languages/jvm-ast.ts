import { Parser, type Language } from "web-tree-sitter";
import type { Confidence, SourceLocation } from "../../core/types.js";
import type { ExtractContext } from "../types.js";
import type { Resolved } from "../ts-shared.js";
import { jvmIndex, pick } from "./jvm-index.js";
import { jvmHooks } from "./jvm-config.js";
import { repairKotlin } from "./jvm-kotlin.js";
import { kotlinProperty } from "./jvm-scope.js";
import { toHttpTarget } from "./semantic.js";
import { loadGrammar, named, SitterFile, type SyntaxNode } from "./sitter.js";
import type { ArgView, LangBindingFact, LangFileFacts, ProducerFact } from "./types.js";

/**
 * Shared by the JVM extractor modules (jvm.ts and jvm-*.ts):
 * - adapters that hide the Java / Kotlin grammar differences (annotations, classes, fluent chains);
 * - `JvmUnit`: one parsed file with its imports and type lookup; `findClass` opens the file that declares a
 *   class named in another file (interfaces, constant holders, implementation classes);
 * - `Jvm`: what a framework module gets to work on the current file, and the fact helpers it reports with.
 */

/** Package of well-known types, used only to disambiguate wildcard imports. */
export const KNOWN_PKGS: Record<string, string> = {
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

/** More wildcard-imported types; the same simple name (`Connection`, `Client`) may exist in several packages. */
const WILDCARD_TYPES: [RegExp, Set<string>][] = [
  [
    /^(?:javax|jakarta)\.jms$/,
    new Set(
      ("Connection ConnectionFactory Session Queue Topic Destination JMSContext JMSProducer JMSConsumer MessageProducer MessageConsumer QueueConnection QueueConnectionFactory " +
        "TopicConnection TopicConnectionFactory QueueSession TopicSession QueueSender QueueReceiver TopicPublisher TopicSubscriber").split(" "),
    ),
  ],
  [/^(?:javax|jakarta)\.ws\.rs\.client$/, new Set(["Client", "ClientBuilder", "WebTarget", "Invocation"])],
  [/^java\.net\.http$/, new Set(["HttpRequest"])],
  [/^okhttp3$/, new Set(["Request"])],
  [/^io\.ktor\.client$/, new Set(["HttpClient"])],
  [/^java\.sql$/, new Set(["CallableStatement", "DriverManager"])],
  [/^javax\.sql$/, new Set(["DataSource"])],
  [/^com\.microsoft\.sqlserver\.jdbc$/, new Set(["SQLServerDataSource", "SQLServerConnection", "SQLServerStatement", "SQLServerPreparedStatement", "SQLServerCallableStatement"])],
  [/^com\.ibm\.db2\.jcc$/, new Set(["DB2DataSource", "DB2SimpleDataSource", "DB2ConnectionPoolDataSource", "DB2Connection", "DB2Statement", "DB2PreparedStatement"])],
  [/^org\.springframework\.jdbc\.core$/, new Set(["JdbcOperations", "ConnectionCallback", "StatementCallback", "PreparedStatementCreator", "CallableStatementCreator"])],
  [/^org\.hibernate$/, new Set(["Session", "StatelessSession"])],
  [/^org\.hibernate\.jdbc$/, new Set(["Work", "ReturningWork"])],
  [/^org\.springframework\.jdbc\.object$/, new Set(["StoredProcedure", "GenericStoredProcedure"])],
  [/^org\.springframework\.jdbc\.core\.simple$/, new Set(["SimpleJdbcCall"])],
  [/^org\.apache\.camel$/, new Set(["ProducerTemplate", "FluentProducerTemplate"])],
  [/^io\.smallrye\.reactive\.messaging$/, new Set(["MutinyEmitter"])],
  [/^com\.sendgrid$/, new Set(["SendGrid"])],
  [/^org\.elasticsearch\.client$/, new Set(["RestHighLevelClient"])],
  [/^co\.elastic\.clients\.elasticsearch$/, new Set(["ElasticsearchClient", "ElasticsearchAsyncClient"])],
];

export const isClassLiteral = (text: string) => /(?:\.class|::class(?:\.java)?)$/.test(text.trim());

export const upperFirst = (s: string) => (s ? s[0].toUpperCase() + s.slice(1) : s);
export const lastSeg = (s: string) => s.slice(s.lastIndexOf(".") + 1);

/** A computed string as an ArgView (synthetic facts). */
export class ResolvedView implements ArgView {
  constructor(
    private readonly value: () => Resolved,
    readonly text: string,
  ) {}
  get bareText(): string {
    return this.text;
  }
  isStringLike(): boolean {
    return true;
  }
  resolveString(): Resolved {
    return this.value();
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

/** Table of an `@Entity` class, `[<schema>.]<name>`; undefined when the class is none. */
export function entityTable(unit: JvmUnit, cls: ClassInfo): ArgView | undefined {
  const ent = cls.anns.find((a) => a.name === "Entity");
  if (!ent) return undefined;
  const tbl = cls.anns.find((a) => a.name === "Table");
  const name = tbl?.named.get("name") ?? ent.named.get("name");
  const schema = tbl?.named.get("schema");
  return new ResolvedView(
    () => {
      const r = name ? unit.file.resolve(name) : { ...emptyResolved(cls.name), notes: [`table name derived from class ${cls.name}`] };
      const s = schema && unit.file.resolve(schema);
      if (!s?.text) return r;
      const out = emptyResolved();
      [s, { ...r, text: "." + r.text }].forEach((x) => mergeResolved(out, x));
      return out;
    },
    [schema?.text, name?.text ?? cls.name].filter(Boolean).join("."),
  );
}

/** A constant string as an ArgView (entity / repository table names); notes say how it was derived. */
export class LiteralView extends ResolvedView {
  constructor(text: string, notes: string[] = []) {
    super(() => ({ text, notes: [...notes], problems: [], evidence: [] }), text);
  }
}

// ------------------------------------------------------------------ grammar adapters

export interface Ann {
  /** Simple name as written. */
  name: string;
  /** Name as written, qualified or not. */
  full: string;
  node: SyntaxNode;
  positional: SyntaxNode[];
  named: Map<string, SyntaxNode>;
}

export function parseAnn(file: SitterFile, a: SyntaxNode): Ann | undefined {
  const ann: Ann = { name: "", full: "", node: a, positional: [], named: new Map() };
  if (file.language === "java") {
    if (a.type !== "annotation" && a.type !== "marker_annotation") return undefined;
    ann.full = a.childForFieldName("name")?.text ?? "";
    ann.name = lastSeg(ann.full);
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
  ann.full = typeNode.text.replace(/<[\s\S]*$/, "");
  ann.name = lastSeg(ann.full);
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

export function annotationsOf(file: SitterFile, decl: SyntaxNode): Ann[] {
  const out: Ann[] = [];
  for (const mods of named(decl).filter((k) => k.type === "modifiers" || k.type === "parameter_modifiers")) {
    for (const a of named(mods)) {
      const p = parseAnn(file, a);
      if (p) out.push(p);
    }
  }
  return out;
}

/**
 * Annotations of a class. In a Kotlin file with a syntax error anywhere, the grammar may read `@A @B(["/x"])` as an
 * expression of its own (`@A @B (["/x"])`) and leave the class behind it without them; jvm-kotlin.ts cannot repair that.
 */
export function classAnnotations(file: SitterFile, cls: SyntaxNode): Ann[] {
  const own = annotationsOf(file, cls);
  let cur = file.language === "kotlin" && cls.previousNamedSibling?.type === "prefix_expression" ? cls.previousNamedSibling : null;
  const split: Ann[] = [];
  while (cur?.type === "prefix_expression" && cur.namedChild(0)?.type === "annotation") {
    const a = parseAnn(file, cur.namedChild(0)!);
    if (a) split.push(a);
    cur = cur.namedChild(1);
  }
  if (!split.length || cur?.type !== "parenthesized_expression") return own;
  split[split.length - 1].positional.push(...named(cur));
  return [...split, ...own];
}

/** Annotations written as arguments of another one: `@A({@B(..), @B(..)})`, Kotlin `@A(B(..), x = [B(..)])`. */
export function nestedAnnotations(file: SitterFile, a: Ann): Ann[] {
  const out: Ann[] = [];
  for (const v of [...a.positional, ...a.named.values()].flatMap((x) => elements(file, x))) {
    const p = parseAnn(file, v);
    if (p) out.push(p);
    else if (file.language === "kotlin" && file.isCall(v)) {
      const c = file.call(v);
      if (c?.chain) out.push({ name: c.chain.path[c.chain.path.length - 1] ?? c.chain.root, full: [c.chain.root, ...c.chain.path].join("."), node: v, positional: c.args, named: new Map(c.kwargs) });
    }
  }
  return out;
}

/** Elements of an annotation array value (`{"a","b"}`, `["a"]`, `arrayOf("a")`), or the value itself. */
export function elements(file: SitterFile, node: SyntaxNode): SyntaxNode[] {
  const u = file.unwrap(node);
  if (u.type === "element_value_array_initializer" || u.type === "collection_literal" || u.type === "array_initializer") return named(u);
  if (file.isCall(u)) {
    const c = file.call(u);
    const fn = c?.chain ? [c.chain.root, ...c.chain.path].join(".") : "";
    if (c && /^(?:arrayOf|listOf|setOf|List\.of|Set\.of|Arrays\.asList|Collections\.singletonList|Collections\.singleton|mutableListOf)$/.test(fn)) return c.args;
  }
  return [u];
}

export const enumName = (n: SyntaxNode) => lastSeg(n.text.trim());

export interface TypeInfo {
  base: string;
  simple: string;
  outer?: string;
  module?: string;
}

export interface ClassInfo {
  node: SyntaxNode;
  name: string;
  anns: Ann[];
  supers: string[];
  isInterface: boolean;
  isAbstract: boolean;
  methods: SyntaxNode[];
}

export function classesOf(file: SitterFile): ClassInfo[] {
  const out: ClassInfo[] = [];
  const java = file.language === "java";
  const types = java ? ["class_declaration", "interface_declaration", "record_declaration", "enum_declaration"] : ["class_declaration", "object_declaration"];
  for (const n of file.nodesOfType(types)) {
    const info: ClassInfo = { node: n, name: "", anns: classAnnotations(file, n), supers: [], isInterface: false, isAbstract: false, methods: [] };
    info.isAbstract = named(n).some((k) => k.type === "modifiers" && k.children.some((c) => c?.text === "abstract" || c?.text === "sealed"));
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

export function methodName(file: SitterFile, m: SyntaxNode): string {
  if (file.language === "java") return m.childForFieldName("name")?.text ?? "";
  return named(m).find((k) => k.type === "simple_identifier")?.text ?? "";
}

/** Number of parameters, to match an implementation with the method it overrides. */
export function arity(m: SyntaxNode): number {
  const params = m.childForFieldName("parameters") ?? named(m).find((k) => k.type === "function_value_parameters");
  return named(params).filter((p) => /parameter$/.test(p.type)).length;
}

export function isOverride(file: SitterFile, m: SyntaxNode): boolean {
  if (file.language === "java") return annotationsOf(file, m).some((a) => a.name === "Override");
  const mods = named(m).find((k) => k.type === "modifiers");
  return !!mods && named(mods).some((k) => k.type === "member_modifier" && k.text === "override");
}

export interface Step {
  name: string;
  node: SyntaxNode;
  args: SyntaxNode[];
}

/** Call steps of a fluent chain, innermost first, plus the non-call root expression (if any). */
export function stepsOf(file: SitterFile, n: SyntaxNode): { root: SyntaxNode | null; steps: Step[] } {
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

export function isLambda(n: SyntaxNode): boolean {
  return n.type === "lambda_expression" || n.type === "lambda_literal" || n.type === "annotated_lambda";
}

// ------------------------------------------------------------------ files & cross-file classes

export interface JvmUnit {
  file: SitterFile;
  pkg: string;
  imports: Map<string, { module: string; name: string }>;
  wildcards: string[];
  /** `import static a.b.C.*` -> `a.b.C` */
  staticWildcards: string[];
  importNodes: SyntaxNode[];
  classes(): ClassInfo[];
  typeInfo(text: string): TypeInfo | undefined;
  /** Is this annotation `<module>.<name>` (imported, aliased, wildcard-imported or fully qualified)? */
  is(a: Ann, name: string, module: RegExp): boolean;
}

export function makeUnit(file: SitterFile): JvmUnit {
  const java = file.language === "java";
  const imports = new Map<string, { module: string; name: string }>();
  const wildcards: string[] = [];
  const staticWildcards: string[] = [];
  let pkg = "";
  for (const n of named(file.root)) {
    if (java && n.type === "package_declaration") pkg = named(n).find((k) => k.type === "scoped_identifier" || k.type === "identifier")?.text ?? "";
    if (!java && n.type === "package_header") pkg = named(n).find((k) => k.type === "identifier")?.text ?? "";
  }
  const importNodes = java ? named(file.root).filter((n) => n.type === "import_declaration") : file.nodesOfType("import_header");
  for (const n of importNodes) {
    const i = importOf(file, n);
    if (!i) continue;
    if (i.wildcard) (i.isStatic ? staticWildcards : wildcards).push(i.module);
    else if (!imports.has(i.local)) imports.set(i.local, { module: i.module, name: i.name });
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
    module ??= wildcards.find((w) => WILDCARD_TYPES.some(([re, names]) => re.test(w) && names.has(head)));
    // aliased imports (Kotlin `import a.B as C`): report the real class name
    if (imp && outer) outer = imp.name;
    return { base, simple: imp && !outer ? imp.name : simple, outer, module };
  };

  let classes: ClassInfo[] | undefined;
  return {
    file,
    pkg,
    imports,
    wildcards,
    staticWildcards,
    importNodes,
    typeInfo,
    classes: () => (classes ??= classesOf(file)),
    is(a, name, module) {
      const dot = a.full.lastIndexOf(".");
      if (dot > 0) return a.name === name && module.test(a.full.slice(0, dot));
      const imp = imports.get(a.name);
      return imp ? imp.name === name && module.test(imp.module) : a.name === name && wildcards.some((w) => module.test(w));
    },
  };
}

export function importOf(file: SitterFile, n: SyntaxNode): { module: string; name: string; local: string; wildcard: boolean; isStatic: boolean } | undefined {
  const java = file.language === "java";
  const idn = named(n).find((k) => k.type === "scoped_identifier" || k.type === "identifier");
  if (!idn) return undefined;
  const full = idn.text.replace(/[\s`]+/g, "");
  const wildcard = named(n).some((k) => k.type === (java ? "asterisk" : "wildcard_import"));
  const isStatic = java && n.children.some((c) => c?.type === "static");
  if (wildcard) return { module: full, name: "*", local: "*", wildcard, isStatic };
  const name = lastSeg(full);
  const alias = !java ? named(named(n).find((k) => k.type === "import_alias")).find((k) => k.type === "type_identifier" || k.type === "simple_identifier")?.text : undefined;
  return { module: full.slice(0, Math.max(0, full.lastIndexOf("."))), name, local: alias ?? name, wildcard, isStatic };
}

interface UnitCache {
  units: Map<string, JvmUnit | null>;
  byFile: WeakMap<SitterFile, JvmUnit>;
}
const unitCaches = new WeakMap<ExtractContext, UnitCache>();
const unitCache = (ctx: ExtractContext): UnitCache => {
  let c = unitCaches.get(ctx);
  if (!c) unitCaches.set(ctx, (c = { units: new Map(), byFile: new WeakMap() }));
  return c;
};

/**
 * Grammars for files opened on demand. Both are loaded up front, so that a Java class can be read together with the
 * Kotlin interface it implements whatever the file order. Kotlin is an optional pack; the registry reports it missing.
 */
const grammars = new Map<string, Language>();
await Promise.all(
  ["java", "kotlin"].map((g) =>
    loadGrammar(g).then(
      (l) => void grammars.set(g, l),
      () => undefined,
    ),
  ),
);

/** The unit of the file being extracted. */
export function unitOf(file: SitterFile): JvmUnit {
  const c = unitCache(file.ctx);
  let u = c.byFile.get(file);
  if (!u) {
    if (file.tree.language) grammars.set(file.language, file.tree.language);
    u = makeUnit(file);
    c.byFile.set(file, u);
    c.units.set(file.abs, u);
  }
  return u;
}

export function openUnit(ctx: ExtractContext, abs: string): JvmUnit | undefined {
  const { units } = unitCache(ctx);
  const known = units.get(abs);
  if (known !== undefined) return known ?? undefined;
  units.set(abs, null);
  const language = /\.kts?$/.test(abs) ? "kotlin" : "java";
  const grammar = grammars.get(language);
  if (!grammar) return undefined;
  try {
    const source = ctx.readText(abs);
    const parser = new Parser();
    parser.setLanguage(grammar);
    const tree = parser.parse(source);
    parser.delete();
    return tree ? unitOf(repairKotlin(new SitterFile(ctx, abs, ctx.relPath(abs), source, language, tree, jvmHooks))) : undefined;
  } catch {
    return undefined;
  }
}

export interface FoundClass {
  unit: JvmUnit;
  cls: ClassInfo;
}

/** The scanned declaration of the class that `typeText` names in `unit`. */
export function findClass(unit: JvmUnit, typeText: string): FoundClass | undefined {
  const ti = unit.typeInfo(typeText);
  if (!ti) return undefined;
  const { ctx } = unit.file;
  const decls = jvmIndex(ctx).classes.get(ti.simple);
  if (!decls) return undefined;
  const outer = ti.module === undefined && ti.outer ? unit.imports.get(ti.outer) : undefined;
  const pkgs = ti.module !== undefined ? [ti.module] : outer ? [outer.module] : [unit.pkg, ...unit.wildcards];
  for (const p of pkgs) {
    const pkg = p.replace(/(?:(?:^|\.)[A-Z]\w*)+$/, ""); // `import lib.Api.Transfer`: a class nested in lib.Api
    const decl = pick(
      decls.filter((d) => d.pkg === pkg),
      ctx.serviceOf(unit.file.abs),
    );
    const u = decl && (decl.abs === unit.file.abs ? unit : openUnit(ctx, decl.abs));
    const cls = u?.classes().find((c) => c.name === ti.simple);
    if (u && cls) return { unit: u, cls };
  }
  return undefined;
}

/** The scanned declaration of an annotation type (`@interface X` / `annotation class X`). */
export function findAnnotation(unit: JvmUnit, a: Ann): { unit: JvmUnit; node: SyntaxNode } | undefined {
  const { ctx } = unit.file;
  const ti = unit.typeInfo(a.full);
  const decls = ti && jvmIndex(ctx).classes.get(ti.simple);
  if (!decls) return undefined;
  const pkgs = ti.module !== undefined ? [ti.module] : [unit.pkg, ...unit.wildcards];
  const decl = pick(
    decls.filter((d) => pkgs.includes(d.pkg)),
    ctx.serviceOf(unit.file.abs),
  );
  const u = decl && (decl.abs === unit.file.abs ? unit : openUnit(ctx, decl.abs));
  const node = u?.file.nodesOfType(["annotation_type_declaration", "class_declaration"]).find((n) => (n.childForFieldName("name") ?? named(n).find((k) => k.type === "type_identifier"))?.text === ti.simple);
  return u && node ? { unit: u, node } : undefined;
}

/** A constant of another scanned class: `Topics.ORDERS`, `import static a.Topics.ORDERS`, Kotlin top-level `const val`. */
export function foreignConst(unit: JvmUnit, holder: string | undefined, name: string): Resolved | undefined {
  const read = (u: JvmUnit | undefined): Resolved | undefined => {
    const init = u && u !== unit ? u.file.constNode(name) : undefined;
    return init ? u!.file.resolve(init, 1) : undefined;
  };
  if (holder !== undefined) return read(findClass(unit, holder)?.unit);
  const imp = unit.imports.get(name);
  const from = imp && imp.name === name ? [imp.module] : imp ? [] : unit.staticWildcards;
  for (const m of from) {
    if (/^[A-Z]/.test(lastSeg(m))) {
      const r = read(findClass(unit, m)?.unit);
      if (r) return r;
    }
  }
  return undefined;
}

// ------------------------------------------------------------------ declarations

export interface FieldInfo {
  name: string;
  type?: string;
  anns: Ann[];
  node: SyntaxNode;
}
const fieldCache = new WeakMap<SitterFile, FieldInfo[]>();

/** Annotated fields, properties and parameters (constructor injection), document order. */
export function annotatedFields(file: SitterFile): FieldInfo[] {
  let out = fieldCache.get(file);
  if (out) return out;
  const found: FieldInfo[] = [];
  out = found;
  fieldCache.set(file, out);
  file.walk((n) => {
    if (n.type === "field_declaration" || n.type === "formal_parameter") {
      const anns = annotationsOf(file, n);
      if (!anns.length) return;
      const type = n.childForFieldName("type")?.text;
      if (n.type === "formal_parameter") found.push({ name: n.childForFieldName("name")?.text ?? "", type, anns, node: n });
      else for (const d of n.childrenForFieldName("declarator")) if (d) found.push({ name: d.childForFieldName("name")?.text ?? "", type, anns, node: n });
    } else if (n.type === "property_declaration") {
      const anns = annotationsOf(file, n);
      const p = anns.length ? kotlinProperty(n) : undefined;
      if (p) found.push({ name: p.name, type: p.type?.text, anns, node: n });
    } else if (n.type === "class_parameter") {
      const anns = annotationsOf(file, n);
      const kids = named(n);
      if (anns.length) found.push({ name: kids.find((k) => k.type === "simple_identifier")?.text ?? "", type: kids.find((k) => k.type === "user_type" || k.type === "nullable_type")?.text, anns, node: n });
    }
  });
  return out;
}

/** Innermost class declaration around a node. */
export function enclosingClass(unit: JvmUnit, n: SyntaxNode): ClassInfo | undefined {
  return unit.classes().filter((c) => c.node.startIndex <= n.startIndex && c.node.endIndex >= n.endIndex).pop();
}

/** Class named by `X.class` / `X::class` / `X::class.java`. */
export function classLiteral(n: SyntaxNode | undefined): string | undefined {
  return n ? /^([\w.]+)(?:\.class|::class(?:\.java)?)$/.exec(n.text.trim())?.[1] : undefined;
}

// ------------------------------------------------------------------ values & facts

export const emptyResolved = (text = ""): Resolved => ({ text, notes: [], problems: [], evidence: [] });

export function mergeResolved(out: Resolved, r: Resolved): void {
  out.text += r.text;
  out.notes.push(...r.notes);
  out.problems.push(...r.problems);
  out.evidence!.push(...(r.evidence ?? []));
}

/** Join path segments with exactly one `/` between them; no segment at all is `/`. */
export function joinResolved(parts: Resolved[]): Resolved {
  const out = emptyResolved();
  for (const r of parts) {
    if (r.text) {
      if (out.text && !out.text.endsWith("/") && !r.text.startsWith("/")) out.text += "/";
      if (out.text.endsWith("/") && r.text.startsWith("/")) out.text = out.text.slice(0, -1);
    }
    mergeResolved(out, r);
  }
  if (!out.text) out.text = "/";
  return out;
}

/** Client URL: `url` alone when absolute, else base + prefix + url. */
export function urlOf(base: Resolved | undefined, url: Resolved, prefix?: Resolved): Resolved {
  const out = emptyResolved();
  if (base && !/^[a-z][a-z0-9+.-]*:\/\//i.test(url.text)) {
    mergeResolved(out, base);
    if (prefix) {
      if (out.text.endsWith("/") && prefix.text.startsWith("/")) out.text = out.text.slice(0, -1);
      mergeResolved(out, prefix);
    }
    if (url.text && !out.text.endsWith("/") && !url.text.startsWith("/")) out.text += "/";
    if (out.text.endsWith("/") && url.text.startsWith("/")) out.text = out.text.slice(0, -1);
  } else if (prefix) mergeResolved(out, prefix);
  mergeResolved(out, url);
  return out;
}

/** Producer / consumer fact for a resolved destination name (unresolvable => `topic: null`, dynamic). */
export function topicFact(r: Resolved, exprText: string, system: string, loc: SourceLocation, framework: string, last = false): ProducerFact {
  let text = r.text.trim();
  if (last && text) text = text.slice(Math.max(text.lastIndexOf("/"), text.lastIndexOf(":")) + 1);
  if (r.problems.length || !text || text.includes("${")) {
    const why = [...new Set(r.problems)];
    return { system, topic: null, confidence: "dynamic", reason: `${system} topic not statically resolvable: ${exprText.slice(0, 80)}${why.length ? " (" + why.join("; ") + ")" : ""}`, loc, framework };
  }
  const confidence: Confidence = r.notes.length ? "inferred" : "exact";
  const evidence = r.evidence?.length ? r.evidence : undefined;
  return { system, topic: text, confidence, ...(r.notes.length ? { reason: r.notes.join("; ") } : {}), ...(evidence ? { evidence } : {}), loc, framework };
}

export interface Jvm {
  unit: JvmUnit;
  file: SitterFile;
  ctx: ExtractContext;
  service: string;
  java: boolean;
  facts: LangFileFacts;
  /** Binding of a chain root (`x` or `this.x`) at a position. */
  binding(root: string, at: SyntaxNode): LangBindingFact | undefined;
}

export const importsAny = (u: JvmUnit, re: RegExp) => u.wildcards.some((w) => re.test(w)) || u.staticWildcards.some((w) => re.test(w)) || [...u.imports.values()].some((i) => re.test(i.module));

export function message(j: Jvm, dir: "producers" | "consumers", system: string, r: Resolved, exprText: string, at: SyntaxNode, framework: string): void {
  j.facts[dir].push(topicFact(r, exprText, system, j.file.loc(at), framework));
}

/** Server route; an unresolvable segment makes the whole path a guess. */
export function pushRoute(j: Jvm, method: string, r: Resolved, exprText: string, at: SyntaxNode, framework: string): void {
  const t = toHttpTarget(r, exprText, true);
  const guess = r.problems.length > 0 && t.confidence === "exact";
  j.facts.routes.push({
    method,
    path: t.path,
    confidence: guess ? "inferred" : t.confidence,
    reason: (guess ? r.problems : t.reasons).join("; ") || undefined,
    ...(r.evidence?.length ? { evidence: [...r.evidence] } : {}),
    loc: j.file.loc(at),
    framework,
  });
}

export function httpCall(j: Jvm, method: string, r: Resolved, exprText: string, at: SyntaxNode, framework: string): void {
  const t = toHttpTarget(r, exprText);
  j.facts.httpCalls.push({
    method,
    path: t.path,
    confidence: t.confidence,
    reason: t.reasons.join("; ") || undefined,
    ...(r.evidence?.length ? { evidence: [...r.evidence] } : {}),
    loc: j.file.loc(at),
    framework,
  });
}

export function dynamicMessage(j: Jvm, dir: "producers" | "consumers", system: string, reason: string, at: SyntaxNode, framework: string): void {
  j.facts[dir].push({ system, topic: null, confidence: "dynamic", reason, loc: j.file.loc(at), framework });
}

/** Report something that was seen but has no target to draw (an `unresolved` entry, no edge). */
export function reportGap(j: Jvm, reason: string, at: SyntaxNode, framework: string): void {
  j.facts.routes.push({ method: "ANY", path: null, confidence: "dynamic", reason, loc: j.file.loc(at), framework });
}
