import { isMap, isScalar, isSeq, LineCounter, parseAllDocuments } from "yaml";
import { basename, dirname, sep } from "node:path";
import type { ExtractContext } from "../extractors/types.js";

/**
 * JVM application configuration (Spring Boot, Quarkus, MicroProfile Config): a config source next to the
 * env/IaC tiers of ./config.ts, exposed there as `ConfigResolver.property(key, fromFile)`.
 *
 * Files: `application[-<profile>].properties|yml|yaml`, `bootstrap[-<profile>].*` and
 * `microprofile-config.properties`. `src/test/resources` is ignored.
 *
 * Scope: a file belongs to the module that holds it (`<module>/src/main/resources`, `<module>/config` or
 * `<module>` itself). A key resolves only from the nearest module directory that is an ancestor of the
 * source file and belongs to the same service, so one service never sees the values of another.
 *
 * Profiles: `prod` (`%prod.key`, `application-prod.*`, a YAML document activated on `prod`) beats the
 * default value; `dev` and `test` values are ignored; any other profile is only used when the key has no
 * default. Within one rank `microprofile-config.properties` comes last (its ordinal is lower), then path
 * order, then the first definition in the file. Quotes in keys are insignificant
 * (`quarkus.rest-client."org.acme.Api".url`). Values are returned raw: `${...}` is expanded by the consumer.
 */
export interface PropertyHit {
  key: string;
  value: string;
  /** posix path relative to the scan root */
  file: string;
  /** 1-based */
  line: number;
}

export interface PropertySource {
  lookup(key: string, fromAbsFile: string): PropertyHit | undefined;
  /** Keys visible from a file, sorted. */
  keys(fromAbsFile: string): string[];
}

const FILE_RE = /^(?:(?:application|bootstrap)(?:-([\w.-]+))?\.(?:properties|ya?ml)|microprofile-config\.properties)$/;
/** [key, value, line, profile (YAML document activation)] */
type Entry = [string, string, number, string?];

const enum Rank {
  Prod,
  Default,
  MicroProfile,
  OtherProfile,
}

const canonicalKey = (k: string) => k.replace(/"/g, "");

/** Rank of a profile list (`prod`, `prod,staging`); undefined = dev/test only, not a deployable value. */
function profileRank(profiles: string): Rank | undefined {
  const ps = profiles.split(/[,&|\s]+/).filter(Boolean);
  if (ps.some((p) => p === "prod" || p === "production")) return Rank.Prod;
  return ps.every((p) => p === "dev" || p === "test") ? undefined : Rank.OtherProfile;
}

/** `<module>` of `<module>/src/main/resources/[config|META-INF/]application.properties`; undefined for test resources. */
function moduleOf(file: string): string | undefined {
  let dir = dirname(file);
  if (basename(dir) === "META-INF") dir = dirname(dir);
  if (basename(dir) === "config") dir = dirname(dir);
  if (basename(dir) === "resources") {
    dir = dirname(dir);
    if (basename(dirname(dir)) === "src") {
      if (/test/i.test(basename(dir))) return undefined;
      dir = dirname(dirname(dir));
    }
  }
  return dir;
}

export function buildPropertySource(ctx: ExtractContext): PropertySource {
  /** module dir -> key -> winning hit */
  const modules = new Map<string, Map<string, PropertyHit & { rank: Rank }>>();
  for (const abs of [...ctx.files].sort()) {
    const m = FILE_RE.exec(basename(abs));
    const mod = m ? moduleOf(abs) : undefined;
    if (!m || mod === undefined) continue;
    const base = m[1] !== undefined ? profileRank(m[1]) : m[0].startsWith("microprofile") ? Rank.MicroProfile : Rank.Default;
    let entries: Entry[];
    try {
      const src = ctx.readText(abs);
      entries = abs.endsWith(".properties") ? parseProperties(src) : parseYaml(src);
    } catch {
      continue;
    }
    const keys = modules.get(mod) ?? new Map<string, PropertyHit & { rank: Rank }>();
    modules.set(mod, keys);
    for (const [raw, value, line, docProfile] of entries) {
      const pm = /^%(?:\{([^}]*)\}|([\w,-]+))\.(.+)$/.exec(canonicalKey(raw));
      const profile = pm ? (pm[1] ?? pm[2]) : docProfile;
      const rank = base === undefined ? undefined : profile !== undefined ? profileRank(profile) : base;
      if (rank === undefined) continue;
      const key = pm ? pm[3] : canonicalKey(raw);
      const cur = keys.get(key);
      if (!cur || rank < cur.rank) keys.set(key, { key, value, file: ctx.relPath(abs), line, rank });
    }
  }

  const cache = new Map<string, Map<string, PropertyHit & { rank: Rank }> | undefined>();
  const visible = (from: string) => {
    const start = dirname(from);
    if (cache.has(start)) return cache.get(start);
    const service = ctx.serviceOf(from);
    let found: Map<string, PropertyHit & { rank: Rank }> | undefined;
    for (let dir = start; ; dir = dirname(dir)) {
      const m = modules.get(dir);
      if (m) {
        if (ctx.serviceOf(dir + sep + "application.properties") === service) found = m;
        break;
      }
      if (ctx.roots.includes(dir) || dirname(dir) === dir) break;
    }
    cache.set(start, found);
    return found;
  };

  return {
    lookup(key, from) {
      const h = visible(from)?.get(canonicalKey(key));
      return h && { key, value: h.value, file: h.file, line: h.line };
    },
    keys: (from) => [...(visible(from)?.keys() ?? [])].sort(),
  };
}

/** `key=value` / `key: value` / `key value` lines, with `\` continuations and escapes. */
export function parseProperties(src: string): Entry[] {
  const out: Entry[] = [];
  const lines = src.split(/\r?\n/);
  const unescape = (s: string) =>
    s.replace(/\\(?:u([0-9a-fA-F]{4})|([\s\S]))/g, (_m, hex: string | undefined, c: string) => (hex ? String.fromCharCode(parseInt(hex, 16)) : c === "n" ? "\n" : c === "t" ? "\t" : c === "r" ? "\r" : c));
  for (let i = 0; i < lines.length; i++) {
    const line = i + 1;
    let l = lines[i].trim();
    if (!l || l.startsWith("#") || l.startsWith("!")) continue;
    while (/(?:^|[^\\])(?:\\\\)*\\$/.test(l) && i + 1 < lines.length) l = l.slice(0, -1) + lines[++i].trim();
    const m = /^((?:\\.|[^=:\s\\])+)\s*[=:\s]?\s*(.*)$/.exec(l);
    if (m) out.push([unescape(m[1]), unescape(m[2].trim()), line]);
  }
  return out;
}

/** Scalars of a (multi-document) YAML file as dotted keys; list items as `key[0]`, Quarkus' `~` key as its parent. */
function parseYaml(src: string): Entry[] {
  const out: Entry[] = [];
  const lc = new LineCounter();
  const docs = parseAllDocuments(src, { lineCounter: lc });
  // e.g. Maven's `version: @project.version@` is not valid YAML: read what the line parser understands
  if (!Array.isArray(docs) || docs.some((d) => d.errors.length)) return parseYamlFlat(src);
  for (const doc of docs) {
    const entries: Entry[] = [];
    const visit = (n: unknown, path: string) => {
      if (isMap(n)) {
        for (const p of n.items) {
          const k = isScalar(p.key) ? (p.key.value === null ? "" : String(p.key.value)) : undefined;
          if (k !== undefined) visit(p.value, [path, k].filter(Boolean).join("."));
        }
      } else if (isSeq(n)) n.items.forEach((it, i) => visit(it, `${path}[${i}]`));
      else if (isScalar(n) && n.value !== null && n.value !== "" && path) entries.push([path, typeof n.value === "string" ? n.value : (n.source ?? String(n.value)), n.range ? lc.linePos(n.range[0]).line : 1]);
    };
    visit(doc.contents, "");
    const profile = entries.find(([k]) => k === "spring.config.activate.on-profile" || k === "spring.profiles")?.[1];
    out.push(...(profile === undefined ? entries : entries.map(([k, v, l]): Entry => [k, v, l, profile])));
  }
  return out;
}

/** Minimal block-YAML flattener for files the YAML parser rejects: nested maps -> dotted keys, scalar values only. */
function parseYamlFlat(src: string): Entry[] {
  const out: Entry[] = [];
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
