import type { ExtractContext } from "../types.js";

/**
 * Cross-file knowledge for the JVM extractor (Phase 3, M3), built once per ExtractContext from the raw
 * text of the scan's files (cheap regex scans — the tree-sitter tree of the current file is all the
 * language extractor gets, but Spring/JPA/gRPC facts routinely span files):
 *
 * - JPA entities: `@Entity [@Table(name = "x")] class Foo` -> Foo -> table (`[<schema>.]x`, `@Entity(name)`, or the
 *   lower-cased class name).
 * - Spring Data repositories: `interface FooRepository extends JpaRepository<Foo, Long>` (Kotlin
 *   `interface FooRepository : JpaRepository<Foo, Long>`) -> FooRepository -> entity Foo.
 * - Spring Data MongoDB: `@Document(collection = "x")` / `@Document("x")` classes -> collection (default: the
 *   class name with a lower-case first letter, as Spring Data does); `interface FooRepository extends
 *   MongoRepository<Foo, String>` repositories are indexed like JPA ones (base MongoRepository).
 * - `.proto` services: short service name -> `{ pkg, rpcs, service }` candidates (to build
 *   `grpc:<pkg.Service>/<Method>` from generated Java stubs `BillingGrpc.*`).
 * - Panache (Quarkus): entities extending `PanacheEntity[Base]` / `PanacheMongoEntity[Base]` (also through a
 *   common base class) are marked `panache`; `class R implements PanacheRepository<Foo>` is a repository.
 * - Class declarations by simple name (package, file, supertypes) so the framework modules can open the file
 *   that declares an interface, constant holder or implementation class (see jvm-ast.ts `findClass`).
 * - Files mentioning @ApplicationPath, addPathPrefix, reactive messaging or Ktor routing, per service.
 *
 * The same simple name may exist in several services: lookups go through `pick` (same package, then same
 * service, then first). Application properties live in src/resolvers/properties.ts.
 *
 * Everything is sorted / first-wins in ctx.files order, so the index is deterministic.
 */

interface Declared {
  pkg: string;
  service: string;
}
export interface EntityInfo extends Declared {
  /** Table / collection name. */
  table: string;
  /** The name is written in the source (not derived from the class name). */
  explicit: boolean;
  /** The name comes from this constant. */
  constant?: string;
  rel: string;
}
export interface RepoInfo extends Declared {
  entity: string;
  base: string;
}
export interface ClassDecl extends Declared {
  name: string;
  abs: string;
  /** Simple names of the declared supertypes. */
  bases: string[];
}
export interface ProtoInfo {
  pkg: string;
  name: string;
  rpcs: Set<string>;
  service: string;
  rel: string;
}
export interface JvmIndex {
  entities: Map<string, EntityInfo[]>;
  /** Document classes (Spring Data MongoDB / Elasticsearch, Panache MongoDB) -> collection or index (as written). */
  documents: Map<string, EntityInfo[]>;
  repos: Map<string, RepoInfo[]>;
  classes: Map<string, ClassDecl[]>;
  /** Simple names of classes declared next to JAX-RS annotations, and of their subtypes. */
  jaxRs: Set<string>;
  /** The same for Spring web annotations. */
  spring: Set<string>;
  /** Simple names some class extends or implements. */
  bases: Set<string>;
  /** Panache active-record classes. */
  panache: Map<ClassDecl, "sql" | "mongo">;
  protos: Map<string, ProtoInfo[]>;
  /** service -> files mentioning a framework feature that needs a service-wide view. */
  files: Record<"applicationPath" | "reactiveMessaging" | "ktorRouting" | "pathPrefix", Map<string, string[]>>;
}

/** The declaration meant by a simple name: same package, else same service, else the first one. */
export function pick<T extends Declared>(list: T[] | undefined, service: string, pkg?: string): T | undefined {
  if (!list) return undefined;
  const inPkg = pkg === undefined ? [] : list.filter((e) => e.pkg === pkg);
  const from = inPkg.length ? inPkg : list;
  return from.find((e) => e.service === service) ?? from[0];
}

/** Spring Data base interfaces whose first type argument is a relational entity. */
export const REPO_BASES = new Set([
  "Repository",
  "CrudRepository",
  "ListCrudRepository",
  "PagingAndSortingRepository",
  "ListPagingAndSortingRepository",
  "JpaRepository",
  "JpaRepositoryImplementation",
  "ReactiveCrudRepository",
  "ReactiveSortingRepository",
  "R2dbcRepository",
  "CoroutineCrudRepository",
  "CoroutineSortingRepository",
]);

/** Spring Data MongoDB repository bases (first type argument = a `@Document` class). */
export const MONGO_REPO_BASES = new Set(["MongoRepository", "ReactiveMongoRepository"]);
/** Spring Data Elasticsearch repository bases (first type argument = a `@Document(indexName)` class). */
export const ELASTIC_REPO_BASES = new Set(["ElasticsearchRepository", "ReactiveElasticsearchRepository"]);
/** Quarkus Panache repository bases, normalized to `PanacheRepository` / `PanacheMongoRepository`. */
const PANACHE_REPO = /\b(?:Reactive)?Panache(Mongo)?Repository(?:Base)?\s*<\s*([\w.]+)/;

const cache = new WeakMap<ExtractContext, JvmIndex>();

export function jvmIndex(ctx: ExtractContext): JvmIndex {
  let idx = cache.get(ctx);
  if (!idx) {
    idx = build(ctx);
    cache.set(ctx, idx);
  }
  return idx;
}

/** Replace comments with spaces (newlines kept), leaving string literals intact. */
export function stripComments(src: string): string {
  let out = "";
  let i = 0;
  const n = src.length;
  while (i < n) {
    const c = src[i];
    if (c === '"' || c === "'") {
      const triple = c === '"' && src.startsWith('"""', i);
      const end = triple ? '"""' : c;
      let j = i + end.length;
      while (j < n && !src.startsWith(end, j)) {
        if (!triple && src[j] === "\n") break;
        j += src[j] === "\\" && !triple ? 2 : 1;
      }
      j = Math.min(n, j + end.length);
      out += src.slice(i, j);
      i = j;
    } else if (c === "/" && src[i + 1] === "/") {
      while (i < n && src[i] !== "\n") {
        out += " ";
        i++;
      }
    } else if (c === "/" && src[i + 1] === "*") {
      const j = src.indexOf("*/", i + 2);
      const stop = j < 0 ? n : j + 2;
      out += src.slice(i, stop).replace(/[^\n]/g, " ");
      i = stop;
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

// annotation with up to two levels of nested parentheses
const ANN = String.raw`@[\w.]+(?:\s*\((?:[^()]|\((?:[^()]|\([^()]*\))*\))*\))?`;
const ENTITY_DECL = new RegExp(
  String.raw`((?:${ANN}\s*)+)(?:(?:public|protected|private|abstract|final|open|data|internal|sealed|static)\s+)*(?:class|record)\s+([A-Za-z_]\w*)`,
  "g",
);

function annArgs(block: string, name: string): string | undefined {
  const re = new RegExp(String.raw`@(?:[\w]+\.)*${name}\b(?!\s*\.)(\s*\((?:[^()]|\((?:[^()]|\([^()]*\))*\))*\))?`);
  const m = re.exec(block);
  if (!m) return undefined;
  return m[1] ?? "";
}

/** Value of an attribute (default `name`): a literal, or a constant declared in the same file. */
function nameAttr(args: string, text: string, attr = "name"): { name: string; constant?: string } | undefined {
  const m = new RegExp(String.raw`\b${attr}\s*=\s*(?:"([^"]*)"|(?:\w+\.)*([A-Za-z_]\w*))`).exec(args);
  if (!m) return undefined;
  if (m[1] !== undefined) return m[1] ? { name: m[1] } : undefined;
  const value = new RegExp(String.raw`\b${m[2]}\s*(?::\s*String\s*)?=\s*"([^"]+)"`).exec(text)?.[1];
  return value === undefined ? undefined : { name: value, constant: m[2] };
}

const CLASS_DECL = /\b(?:class|interface|object|record)\s+([A-Za-z_]\w*)((?:(?!\b(?:class|interface|object|record)\b)[^{;])*)/g;

/** Simple names of the supertypes in a declaration header (`<T> extends A<B> implements C`, `(val x: Int) : A(), C`). */
function basesOf(header: string): string[] {
  let h = header;
  for (let prev = ""; prev !== h; ) {
    prev = h;
    h = h.replace(/<[^<>]*>|\([^()]*\)/g, " ");
  }
  h = h.split(/@|\b(?:fun|val|var|permits)\b/)[0];
  const java = [...h.matchAll(/\b(?:extends|implements)\s+((?:(?!\b(?:extends|implements)\b)[^{])*)/g)].map((m) => m[1]);
  const list = java.length ? java.join(",") : (/^[^:]*:(.*)$/s.exec(h)?.[1] ?? "");
  return list
    .split(",")
    .map((t) => /^\s*(?:[\w]+\.)*(\w+)/.exec(t)?.[1])
    .filter((t): t is string => !!t);
}

function build(ctx: ExtractContext): JvmIndex {
  const idx: JvmIndex = {
    entities: new Map(),
    documents: new Map(),
    repos: new Map(),
    classes: new Map(),
    jaxRs: new Set(),
    spring: new Set(),
    bases: new Set(),
    panache: new Map(),
    protos: new Map(),
    files: { applicationPath: new Map(), reactiveMessaging: new Map(), ktorRouting: new Map(), pathPrefix: new Map() },
  };
  const push = <T>(m: Map<string, T[]>, k: string, v: T) => {
    const list = m.get(k);
    if (list) list.push(v);
    else m.set(k, [v]);
  };
  for (const abs of ctx.files) {
    if (/\.(?:java|kts?)$/.test(abs)) {
      let src: string;
      try {
        src = ctx.readText(abs);
      } catch {
        continue;
      }
      const service = ctx.serviceOf(abs);
      const pkg = /^\s*package\s+([\w.]+)/m.exec(src)?.[1] ?? "";
      if (src.includes("addPathPrefix")) push(idx.files.pathPrefix, service, abs);
      if (src.includes("ApplicationPath")) push(idx.files.applicationPath, service, abs);
      if (/\breactive\.messaging\b/.test(src)) push(idx.files.reactiveMessaging, service, abs);
      if (/\bio\.ktor\.(?:server\.)?(?:routing|resources|application)\b/.test(src)) push(idx.files.ktorRouting, service, abs);
      for (const m of src.matchAll(CLASS_DECL)) {
        push(idx.classes, m[1], { name: m[1], pkg, service, abs, bases: basesOf(m[2]) });
        if (src.includes(".ws.rs.")) idx.jaxRs.add(m[1]);
        if (/\borg\.springframework\.(?:web\.bind|stereotype)\b/.test(src)) idx.spring.add(m[1]);
      }
      if (!/@Entity\b|@Document\b|@MongoEntity\b|Repository\b|\bPanache/.test(src)) continue;
      const text = stripComments(src);
      const rel = ctx.relPath(abs);
      if (text.includes("@")) {
        ENTITY_DECL.lastIndex = 0;
        for (let m: RegExpExecArray | null; (m = ENTITY_DECL.exec(text)); ) {
          const block = m[1];
          const doc = annArgs(block, "Document") ?? annArgs(block, "MongoEntity");
          if (doc !== undefined) {
            const coll = /\b(?:collection|value|indexName)\s*=\s*"([^"]*)"/.exec(doc)?.[1] || /^\s*\(\s*"([^"]*)"/.exec(doc)?.[1];
            push(idx.documents, m[2], { table: coll || m[2][0].toLowerCase() + m[2].slice(1), explicit: !!coll, rel, pkg, service });
          }
          const ent = annArgs(block, "Entity");
          if (ent === undefined) continue;
          const tbl = annArgs(block, "Table");
          const name = (tbl ? nameAttr(tbl, text) : undefined) ?? nameAttr(ent, text);
          const schema = tbl ? nameAttr(tbl, text, "schema") : undefined;
          push(idx.entities, m[2], { table: `${schema ? schema.name + "." : ""}${name?.name ?? m[2]}`.toLowerCase(), explicit: !!name, ...(name?.constant ? { constant: name.constant } : {}), rel, pkg, service });
        }
      }
      for (const m of text.matchAll(CLASS_DECL)) {
        const pr = PANACHE_REPO.exec(m[2]);
        if (pr) push(idx.repos, m[1], { entity: pr[2].slice(pr[2].lastIndexOf(".") + 1), base: `Panache${pr[1] ?? ""}Repository`, pkg, service });
      }
      const repoRe = /\binterface\s+([A-Za-z_]\w*)\s*(?:<[^{]*?>)?\s*(?:extends\b|:)([^{]*)/g;
      for (let m: RegExpExecArray | null; (m = repoRe.exec(text)); ) {
        const supers = m[2].split(/\b(?:class|interface|object|fun|val|var|enum)\b|@/)[0];
        repoRe.lastIndex = m.index + m[0].length - m[2].length + Math.max(1, supers.length);
        const sm = /\b([A-Za-z_]\w*)\s*<\s*([\w.]+)\s*[,>]/g;
        for (let s: RegExpExecArray | null; (s = sm.exec(supers)); ) {
          if (!REPO_BASES.has(s[1]) && !MONGO_REPO_BASES.has(s[1]) && !ELASTIC_REPO_BASES.has(s[1])) continue;
          const entity = s[2].slice(s[2].lastIndexOf(".") + 1);
          push(idx.repos, m[1], { entity, base: s[1], pkg, service });
          break;
        }
      }
    } else if (abs.endsWith(".proto")) {
      let src: string;
      try {
        src = stripComments(ctx.readText(abs));
      } catch {
        continue;
      }
      const pkg = /(?:^|[;\s])package\s+([\w.]+)\s*;/.exec(src)?.[1] ?? "";
      const svcRe = /\bservice\s+([A-Za-z_]\w*)\s*\{/g;
      for (let m: RegExpExecArray | null; (m = svcRe.exec(src)); ) {
        let depth = 1;
        let j = m.index + m[0].length;
        for (; j < src.length && depth > 0; j++) {
          if (src[j] === "{") depth++;
          else if (src[j] === "}") depth--;
        }
        const body = src.slice(m.index + m[0].length, j);
        const rpcs = new Set<string>();
        for (const r of body.matchAll(/\brpc\s+([A-Za-z_]\w*)\s*\(/g)) rpcs.add(r[1]);
        const info: ProtoInfo = { pkg, name: m[1], rpcs, service: ctx.serviceOf(abs), rel: ctx.relPath(abs) };
        push(idx.protos, m[1], info);
      }
    }
  }
  // Panache active record, directly or through a base class
  const panacheKind = (c: ClassDecl, seen: Set<ClassDecl>): "sql" | "mongo" | undefined => {
    if (seen.has(c)) return undefined;
    seen.add(c);
    for (const b of c.bases) {
      const m = /^(?:Reactive)?Panache(Mongo)?Entity(?:Base)?$/.exec(b);
      if (m) return m[1] ? "mongo" : "sql";
      const up = pick(idx.classes.get(b), c.service, c.pkg);
      const k = up && panacheKind(up, seen);
      if (k) return k;
    }
    return undefined;
  };
  for (const names of [idx.jaxRs, idx.spring]) {
    for (let grown = names.size > 0; grown; ) {
      grown = false;
      for (const [name, list] of idx.classes) {
        if (names.has(name) || !list.some((c) => c.bases.some((b) => names.has(b)))) continue;
        names.add(name);
        grown = true;
      }
    }
  }
  for (const list of idx.classes.values()) for (const c of list) for (const b of c.bases) idx.bases.add(b);
  for (const list of idx.classes.values()) {
    for (const c of list) {
      const k = panacheKind(c, new Set());
      if (k) idx.panache.set(c, k);
    }
  }
  return idx;
}
