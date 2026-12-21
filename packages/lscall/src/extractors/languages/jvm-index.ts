import type { ExtractContext } from "../types.js";

/**
 * Cross-file knowledge for the JVM extractor (Phase 3, M3), built once per ExtractContext from the raw
 * text of the scan's files (cheap regex scans — the tree-sitter tree of the current file is all the
 * language extractor gets, but Spring/JPA/gRPC facts routinely span files):
 *
 * - JPA entities: `@Entity [@Table(name = "x")] class Foo` -> Foo -> table (`x`, `@Entity(name)`, or the
 *   lower-cased class name).
 * - Spring Data repositories: `interface FooRepository extends JpaRepository<Foo, Long>` (Kotlin
 *   `interface FooRepository : JpaRepository<Foo, Long>`) -> FooRepository -> entity Foo.
 * - Spring Data MongoDB: `@Document(collection = "x")` / `@Document("x")` classes -> collection (default: the
 *   class name with a lower-case first letter, as Spring Data does); `interface FooRepository extends
 *   MongoRepository<Foo, String>` repositories are indexed like JPA ones (base MongoRepository).
 * - `.proto` services: short service name -> `{ pkg, rpcs, service }` candidates (to build
 *   `grpc:<pkg.Service>/<Method>` from generated Java stubs `BillingGrpc.*`).
 * - Spring Boot properties: `application*.properties|yml|yaml` / `bootstrap*` per owning service ->
 *   key -> value (+ `relFile:line` evidence). Profile-less files win over profile files.
 *
 * Everything is sorted / first-wins in ctx.files order, so the index is deterministic.
 */

export interface EntityInfo {
  table: string;
  rel: string;
}
export interface RepoInfo {
  entity: string;
  base: string;
}
export interface ProtoInfo {
  pkg: string;
  name: string;
  rpcs: Set<string>;
  service: string;
  rel: string;
}
export interface PropValue {
  value: string;
  rel: string;
  line: number;
}
export interface JvmIndex {
  entities: Map<string, EntityInfo>;
  /** Spring Data MongoDB `@Document` class -> collection (as written). */
  documents: Map<string, EntityInfo>;
  repos: Map<string, RepoInfo>;
  protos: Map<string, ProtoInfo[]>;
  /** service -> property key -> value */
  props: Map<string, Map<string, PropValue>>;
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

function nameAttr(args: string): string | undefined {
  const m = /\bname\s*=\s*"([^"]*)"/.exec(args);
  return m && m[1] ? m[1] : undefined;
}

function lineAt(text: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset; i++) if (text.charCodeAt(i) === 10) line++;
  return line;
}

function build(ctx: ExtractContext): JvmIndex {
  const idx: JvmIndex = { entities: new Map(), documents: new Map(), repos: new Map(), protos: new Map(), props: new Map() };
  const propFiles: string[] = [];
  for (const abs of ctx.files) {
    if (/\.(?:java|kts?)$/.test(abs)) {
      let src: string;
      try {
        src = ctx.readText(abs);
      } catch {
        continue;
      }
      if (!/@Entity\b|@Document\b|Repository\b/.test(src)) continue;
      const text = stripComments(src);
      const rel = ctx.relPath(abs);
      if (text.includes("@")) {
        ENTITY_DECL.lastIndex = 0;
        for (let m: RegExpExecArray | null; (m = ENTITY_DECL.exec(text)); ) {
          const block = m[1];
          const doc = annArgs(block, "Document");
          if (doc !== undefined && !idx.documents.has(m[2])) {
            const coll = /\b(?:collection|value)\s*=\s*"([^"]*)"/.exec(doc)?.[1] ?? /^\s*\(\s*"([^"]*)"/.exec(doc)?.[1];
            idx.documents.set(m[2], { table: coll || m[2][0].toLowerCase() + m[2].slice(1), rel });
          }
          const ent = annArgs(block, "Entity");
          if (ent === undefined) continue;
          const tbl = annArgs(block, "Table");
          const table = (tbl && nameAttr(tbl)) ?? nameAttr(ent) ?? m[2];
          if (!idx.entities.has(m[2])) idx.entities.set(m[2], { table: table.toLowerCase(), rel });
        }
      }
      const repoRe = /\binterface\s+([A-Za-z_]\w*)\s*(?:<[^{]*?>)?\s*(?:extends\b|:)([^{]*)/g;
      for (let m: RegExpExecArray | null; (m = repoRe.exec(text)); ) {
        const supers = m[2].split(/\b(?:class|interface|object|fun|val|var|enum)\b|@/)[0];
        repoRe.lastIndex = m.index + m[0].length - m[2].length + Math.max(1, supers.length);
        const sm = /\b([A-Za-z_]\w*)\s*<\s*([\w.]+)\s*[,>]/g;
        for (let s: RegExpExecArray | null; (s = sm.exec(supers)); ) {
          if (!REPO_BASES.has(s[1]) && !MONGO_REPO_BASES.has(s[1])) continue;
          const entity = s[2].slice(s[2].lastIndexOf(".") + 1);
          if (!idx.repos.has(m[1])) idx.repos.set(m[1], { entity, base: s[1] });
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
        const list = idx.protos.get(m[1]) ?? [];
        list.push(info);
        idx.protos.set(m[1], list);
      }
    } else if (/(?:^|[\\/])(?:application|bootstrap)(?:-[\w.-]+)?\.(?:properties|ya?ml)$/.test(abs)) {
      propFiles.push(abs);
    }
  }
  // profile-less files first, then by path
  const isBase = (f: string) => /(?:^|[\\/])(?:application|bootstrap)\.(?:properties|ya?ml)$/.test(f);
  propFiles.sort((a, b) => Number(isBase(b)) - Number(isBase(a)) || (a < b ? -1 : a > b ? 1 : 0));
  for (const abs of propFiles) {
    let src: string;
    try {
      src = ctx.readText(abs);
    } catch {
      continue;
    }
    const service = ctx.serviceOf(abs);
    const rel = ctx.relPath(abs);
    const m = idx.props.get(service) ?? new Map<string, PropValue>();
    idx.props.set(service, m);
    const entries = abs.endsWith(".properties") ? parseProperties(src) : parseYamlFlat(src);
    for (const [k, v, line] of entries) if (!m.has(k)) m.set(k, { value: v, rel, line });
  }
  return idx;
}

/** `key=value` / `key: value` / `key value` lines (no multi-line continuations). */
export function parseProperties(src: string): [string, string, number][] {
  const out: [string, string, number][] = [];
  src.split(/\r?\n/).forEach((raw, i) => {
    const l = raw.trim();
    if (!l || l.startsWith("#") || l.startsWith("!")) return;
    const m = /^([^=:\s]+)\s*[=:\s]\s*(.*)$/.exec(l);
    if (m) out.push([m[1], m[2].trim(), i + 1]);
  });
  return out;
}

/** Minimal block-YAML flattener: nested maps -> dotted keys, scalar values only (first document wins per key). */
export function parseYamlFlat(src: string): [string, string, number][] {
  const out: [string, string, number][] = [];
  const stack: { indent: number; key: string }[] = [];
  src.split(/\r?\n/).forEach((raw, i) => {
    if (/^\s*(?:#|$)/.test(raw)) return;
    if (/^(?:---|\.\.\.)\s*$/.test(raw)) {
      stack.length = 0;
      return;
    }
    const m = /^(\s*)(["']?)([^"':#][^:#]*?)\2\s*:(?:\s+(.*))?$/.exec(raw);
    if (!m) return;
    const indent = m[1].length;
    while (stack.length && stack[stack.length - 1].indent >= indent) stack.pop();
    const key = [...stack.map((s) => s.key), m[3].trim()].join(".");
    let val = (m[4] ?? "").replace(/\s+#.*$/, "").trim();
    if (!val) {
      stack.push({ indent, key: m[3].trim() });
      return;
    }
    if (/^(['"]).*\1$/.test(val)) val = val.slice(1, -1);
    if (val === "|" || val === ">" || val.startsWith("[") || val.startsWith("{") || val.startsWith("&") || val.startsWith("*")) return;
    out.push([key, val, i + 1]);
  });
  return out;
}
