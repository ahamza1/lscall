/**
 * Config & IaC resolver (M3).
 *
 * Builds a key -> value dictionary from config files found in ExtractContext.files:
 *   .env, .env.*, docker-compose*.yml|yaml (services.*.environment, list or map form),
 *   Kubernetes manifests (ConfigMap .data, Deployment/StatefulSet/... container env[].value),
 *   Terraform *.tf (variable defaults / terraform.tfvars, outputs, locals, evaluated with references to
 *   var./local./resource/data attributes, plus workload env of Lambda / ECS / Cloud Run / ... resources;
 *   see ./terraform.ts).
 * Terraform variable/output/local names are also indexed UPPER_SNAKE (orders_topic -> ORDERS_TOPIC).
 *
 * Lookup precedence for `lookup(name, fromFile)` (first hit wins; deterministic):
 *   0. `--env <file>` files (opts.extraEnvFiles), in the given order (kind "env")
 *   1. nearest .env walking up from fromFile to the scan root, then nearest .env.example / other .env.* (same walk)
 *   2. docker-compose environment          (kind "compose")
 *   3. Kubernetes ConfigMap/Deployment env  (kind "k8s")
 *   4. Terraform default/output/local       (kind "terraform")
 * Within one tier, candidates are ordered by relFile then line. If the tier holds >1 *distinct* value
 * the first wins and `conflicts` lists the others. For the .env walk (tier 1) only files in the same
 * directory and walk pass as the winner count as conflicts (a nearer file overriding a farther one is
 * not a conflict).
 *
 * Confidence semantics (applied by resolveString / consumers):
 *   kind "env" | "compose"     -> resolved value is `inferred` (a note is recorded)
 *   kind "k8s" | "terraform"   -> resolved value is `exact`-eligible (IaC-backed), evidence still recorded
 *   any conflicts               -> at most `inferred`
 *
 * Workload scoping: env from a k8s workload (Deployment/StatefulSet/... metadata.name + container
 * names) or a docker-compose service only resolves for code whose service name, or any ancestor
 * directory name, matches that workload (case/punctuation-insensitive, prefix either way, >= 3 chars).
 * Entries scoped to the consuming workload win (best tier among them). Otherwise the usual tier order
 * applies; within the winning tier unscoped entries (ConfigMap, Terraform) beat other workloads'
 * entries, and a value taken from other workloads only carries `foreignWorkloads`, which consumers
 * report as a note (so it is at most `inferred`, never silently `exact`).
 *
 * Template placeholders (`FOO_VAL`, `<your-key>`, `${X}`, `CHANGEME`, `REPLACE_ME`, `TODO`, `xxx`)
 * are not values: they are skipped everywhere, so the lookup stays unresolved (-> dynamic edge).
 *
 * `property(key, fromFile)` reads JVM application configuration (application.properties|yml,
 * microprofile-config.properties) of the module containing `fromFile`; see ./properties.ts for scoping and
 * profiles. It is separate from `lookup` because those keys are dotted and never process env names; the JVM
 * extractor tries it first and then `lookup` with the env spelling (`stock.url` -> `STOCK_URL`).
 *
 * Malformed files are skipped silently; the resolver never throws.
 */
import { basename, dirname, resolve as resolvePath, sep } from "node:path";
import { readFileSync } from "node:fs";
import { LineCounter, isMap, isPair, isScalar, isSeq, parseAllDocuments, type Node as YNode } from "yaml";
import type { ExtractContext } from "../extractors/types.js";
import { buildPropertySource, type PropertyHit, type PropertySource } from "./properties.js";
import { readTerraform, type IacBinding, type TfFile } from "./terraform.js";

export type { IacBinding } from "./terraform.js";

export type ConfigSourceKind = "env" | "compose" | "k8s" | "terraform";

export interface ConfigEntry {
  key: string;
  value: string;
  kind: ConfigSourceKind;
  /** posix path relative to scan root */
  file: string;
  /** 1-based line of the definition (best effort; 1 if unknown) */
  line: number;
}

export interface ConfigHit extends ConfigEntry {
  /** Other distinct values seen for the same key in the winning tier. */
  conflicts: ConfigEntry[];
  /** Set when the value comes only from OTHER workloads' env (never the consumer's own): their names. */
  foreignWorkloads?: string[];
}

export interface ConfigResolver {
  lookup(name: string, fromAbsFile: string): ConfigHit | undefined;
  /** Raw value of a Spring / Quarkus / MicroProfile property as seen from a JVM source file (=> `inferred`). */
  property?(key: string, fromAbsFile: string): PropertyHit | undefined;
  /** Property keys visible from a JVM source file, sorted. */
  propertyKeys?(fromAbsFile: string): string[];
  /** All entries, sorted by (key, kind tier, file, line). For `--env` debugging and tests. */
  entries(): ConfigEntry[];
  /**
   * IaC consumer bindings (Terraform aws_lambda_event_source_mapping, aws_sns_topic_subscription), sorted by
   * file/line. Data only: not turned into graph edges.
   */
  iacBindings?(): IacBinding[];
}

// ------------------------------------------------------------------ helpers

/** Workload names an entry is scoped to (k8s workload/container names, compose service). */
const scopeOf = new WeakMap<ConfigEntry, string[]>();
const PLACEHOLDER = /^(?:[A-Z0-9]+(?:_[A-Z0-9]+)*_VAL|<[^<>]+>|\$\{[^}]*\}|change_?me|replace_?me|todo|tbd|x{3,}|placeholder)$/i;
export const isPlaceholderValue = (v: string): boolean => PLACEHOLDER.test(v.trim());
const normName = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");

const TIER: Record<ConfigSourceKind, number> = { env: 1, compose: 2, k8s: 3, terraform: 4 };
const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const byFileLine = (a: ConfigEntry, b: ConfigEntry) => cmp(a.file, b.file) || a.line - b.line;

/** orders_topic / ordersTopic / orders-topic -> ORDERS_TOPIC */
export function upperSnake(name: string): string {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/[^A-Za-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .toUpperCase();
}

const CODE_EXT = /\.(?:[cm]?[jt]sx?|json|ya?ml|md|sh|py|go|java|rb|tf)$/i;
function isEnvFile(f: string): boolean {
  const b = basename(f);
  return b === ".env" || (b.startsWith(".env.") && !CODE_EXT.test(b));
}
const COMPOSE_RE = /^(?:docker-compose|compose)[^/\\]*\.ya?ml$/i;
const isComposeFile = (f: string) => COMPOSE_RE.test(basename(f));
const isYaml = (f: string) => /\.ya?ml$/i.test(f);
const isTf = (f: string) => /\.tf$/i.test(f) || /(?:^|[\\/])(?:terraform\.tfvars|[^\\/]+\.auto\.tfvars)$/.test(f);

// ------------------------------------------------------------------ .env

/** Parse a dotenv file into key -> {value, line}. Empty values are skipped. */
export function parseEnvText(text: string): Map<string, { value: string; line: number }> {
  const out = new Map<string, { value: string; line: number }>();
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_.-]*)\s*=\s*(.*)$/.exec(lines[i]);
    if (!m) continue;
    let v = m[2].trim();
    const q = /^(["'`])(.*?)\1/.exec(v);
    v = q ? q[2] : v.replace(/\s+#.*$/, "").trim();
    if (v === "") continue;
    out.set(m[1], { value: v, line: i + 1 }); // last definition wins (dotenv semantics)
  }
  return out;
}

// ------------------------------------------------------------------ YAML helpers

function mapGet(n: unknown, key: string): unknown {
  if (!isMap(n)) return undefined;
  for (const p of n.items) if (isPair(p) && isScalar(p.key) && String(p.key.value) === key) return p.value;
  return undefined;
}
function scalarString(n: unknown): string | undefined {
  if (!isScalar(n)) return undefined;
  const v = n.value;
  if (v === null || v === undefined) return undefined;
  if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") return String(v);
  return undefined;
}
function nodeLine(lc: LineCounter, n: unknown): number {
  const r = (n as YNode | undefined)?.range;
  return r ? lc.linePos(r[0]).line : 1;
}

/** Docker-compose `${VAR}`, `${VAR:-d}`, `${VAR-d}`, `$VAR`, `$$`. Returns undefined if any var is unresolvable. */
function interpolate(v: string, vars: Map<string, { value: string }>): string | undefined {
  let failed = false;
  const out = v.replace(/\$\$|\$\{([A-Za-z_][A-Za-z0-9_]*)(?:(:?[-?])([^}]*))?\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (all, braced, op, dflt, bare) => {
    if (all === "$$") return "$";
    const name = braced ?? bare;
    const val = vars.get(name)?.value;
    if (val !== undefined && val !== "") return val;
    if (op && op.endsWith("-")) return dflt ?? "";
    failed = true;
    return all;
  });
  return failed ? undefined : out;
}

function parseCompose(text: string, rel: string, dirEnv: Map<string, { value: string; line: number }>): ConfigEntry[] {
  const out: ConfigEntry[] = [];
  const lc = new LineCounter();
  const docs = parseAllDocuments(text, { lineCounter: lc });
  if (!Array.isArray(docs)) return out;
  for (const doc of docs) {
    if (doc.errors.length) continue;
    const services = mapGet(doc.contents, "services");
    if (!isMap(services)) continue;
    for (const sp of services.items) {
      const svcName = isScalar(sp.key) ? String(sp.key.value) : undefined;
      const env = mapGet(sp.value, "environment");
      const add = (key: string, raw: string | undefined, at: unknown) => {
        if (raw === undefined || !/^[A-Za-z_][A-Za-z0-9_.-]*$/.test(key)) return;
        const value = interpolate(raw, dirEnv);
        if (value === undefined || value === "") return;
        const entry: ConfigEntry = { key, value, kind: "compose", file: rel, line: nodeLine(lc, at) };
        if (svcName) scopeOf.set(entry, [svcName]);
        out.push(entry);
      };
      if (isMap(env)) {
        for (const p of env.items) if (isScalar(p.key)) add(String(p.key.value), scalarString(p.value), p.key);
      } else if (isSeq(env)) {
        for (const it of env.items) {
          const s = scalarString(it);
          const eq = s?.indexOf("=") ?? -1;
          if (s && eq > 0) add(s.slice(0, eq).trim(), s.slice(eq + 1), it);
        }
      }
    }
  }
  return out;
}

const WORKLOAD_POD_PATH: Record<string, string[]> = {
  Pod: ["spec"],
  Deployment: ["spec", "template", "spec"],
  StatefulSet: ["spec", "template", "spec"],
  DaemonSet: ["spec", "template", "spec"],
  ReplicaSet: ["spec", "template", "spec"],
  Job: ["spec", "template", "spec"],
  CronJob: ["spec", "jobTemplate", "spec", "template", "spec"],
};

function parseK8s(text: string, rel: string): ConfigEntry[] {
  const out: ConfigEntry[] = [];
  if (!/^\s*kind\s*:/m.test(text) || !/apiVersion\s*:/.test(text)) return out;
  const lc = new LineCounter();
  const docs = parseAllDocuments(text, { lineCounter: lc });
  if (!Array.isArray(docs)) return out;
  for (const doc of docs) {
    if (doc.errors.length) continue;
    const kind = scalarString(mapGet(doc.contents, "kind"));
    if (!kind || scalarString(mapGet(doc.contents, "apiVersion")) === undefined) continue;
    if (kind === "ConfigMap") {
      const data = mapGet(doc.contents, "data");
      if (!isMap(data)) continue;
      for (const p of data.items) {
        const v = scalarString(p.value);
        if (isScalar(p.key) && v !== undefined && v !== "") out.push({ key: String(p.key.value), value: v, kind: "k8s", file: rel, line: nodeLine(lc, p.key) });
      }
      continue;
    }
    const path = WORKLOAD_POD_PATH[kind];
    if (!path) continue;
    let pod: unknown = doc.contents;
    for (const seg of path) pod = mapGet(pod, seg);
    const workload = scalarString(mapGet(mapGet(doc.contents, "metadata"), "name"));
    for (const field of ["initContainers", "containers"]) {
      const cs = mapGet(pod, field);
      if (!isSeq(cs)) continue;
      for (const c of cs.items) {
        const names = [workload, scalarString(mapGet(c, "name"))].filter((x): x is string => !!x);
        const env = mapGet(c, "env");
        if (!isSeq(env)) continue;
        for (const e of env.items) {
          if (mapGet(e, "valueFrom") !== undefined) continue;
          const name = scalarString(mapGet(e, "name"));
          const value = scalarString(mapGet(e, "value"));
          if (!name || value === undefined || value === "" || value.includes("$(")) continue;
          const entry: ConfigEntry = { key: name, value, kind: "k8s", file: rel, line: nodeLine(lc, mapGet(e, "value")) };
          if (names.length) scopeOf.set(entry, names);
          out.push(entry);
        }
      }
    }
  }
  return out;
}

// ------------------------------------------------------------------ Terraform

/** Terraform entries: variables/outputs/locals (+ UPPER_SNAKE aliases) unscoped, workload env scoped. */
function terraformEntries(files: TfFile[]): { entries: ConfigEntry[]; bindings: IacBinding[] } {
  const { entries, bindings } = readTerraform(files);
  const out: ConfigEntry[] = [];
  for (const t of entries) {
    const entry: ConfigEntry = { key: t.key, value: t.value, kind: "terraform", file: t.file, line: t.line };
    out.push(entry);
    if (t.scope) {
      if (t.scope.length) scopeOf.set(entry, t.scope);
      continue; // env var names are used verbatim
    }
    const up = upperSnake(t.key);
    if (up && up !== t.key) out.push({ ...entry, key: up });
  }
  return { entries: out, bindings };
}

// ------------------------------------------------------------------ resolver

export function buildConfigResolver(ctx: ExtractContext, opts: { extraEnvFiles?: string[] } = {}): ConfigResolver {
  const read = (f: string, viaCtx = true): string | undefined => {
    try {
      return viaCtx ? ctx.readText(f) : readFileSync(f, "utf8");
    } catch {
      return undefined;
    }
  };
  const safe = <T>(fn: () => T[]): T[] => {
    try {
      return fn();
    } catch {
      return [];
    }
  };

  // .env files: absolute path -> parsed map
  const envFiles = new Map<string, Map<string, { value: string; line: number }>>();
  const envByDir = new Map<string, string[]>(); // dir -> env file abs paths
  for (const f of ctx.files) {
    if (!isEnvFile(f)) continue;
    const t = read(f);
    if (t === undefined) continue;
    envFiles.set(f, parseEnvText(t));
    const d = dirname(f);
    if (!envByDir.has(d)) envByDir.set(d, []);
    envByDir.get(d)!.push(f);
  }
  const envOrder = (a: string, b: string) => {
    const r = (p: string) => (basename(p) === ".env" ? 0 : basename(p) === ".env.example" ? 1 : 2);
    return r(a) - r(b) || cmp(a, b);
  };
  for (const list of envByDir.values()) list.sort(envOrder);

  const toEntries = (abs: string, m: Map<string, { value: string; line: number }>): ConfigEntry[] =>
    [...m].map(([key, v]) => ({ key, value: v.value, kind: "env" as const, file: ctx.relPath(abs), line: v.line }));

  // tier 0: --env files (CLI order)
  const extra: ConfigEntry[] = [];
  for (const p of opts.extraEnvFiles ?? []) {
    const abs = resolvePath(p);
    const t = envFiles.has(abs) ? undefined : read(abs, false);
    const m = envFiles.get(abs) ?? (t !== undefined ? parseEnvText(t) : undefined);
    if (m) extra.push(...toEntries(abs, m));
  }

  const iac: ConfigEntry[] = [];
  const tfFiles: TfFile[] = [];
  for (const f of ctx.files) {
    if (isComposeFile(f)) {
      const t = read(f);
      if (t === undefined) continue;
      const dotenv = envFiles.get(resolvePath(dirname(f), ".env")) ?? new Map();
      iac.push(...safe(() => parseCompose(t, ctx.relPath(f), dotenv)));
    } else if (isYaml(f)) {
      const t = read(f);
      if (t !== undefined) iac.push(...safe(() => parseK8s(t, ctx.relPath(f))));
    } else if (isTf(f)) {
      const t = read(f);
      if (t !== undefined) tfFiles.push({ abs: f, rel: ctx.relPath(f), text: t });
    }
  }
  let bindings: IacBinding[] = [];
  try {
    const tf = terraformEntries(tfFiles);
    iac.push(...tf.entries);
    bindings = tf.bindings.sort((a, b) => cmp(a.file, b.file) || a.line - b.line);
  } catch {
    /* never throw */
  }
  const byKey = new Map<string, ConfigEntry[]>();
  for (const e of iac) {
    if (!byKey.has(e.key)) byKey.set(e.key, []);
    byKey.get(e.key)!.push(e);
  }
  for (const list of byKey.values()) list.sort((a, b) => TIER[a.kind] - TIER[b.kind] || byFileLine(a, b));

  const hitFrom = (cands: ConfigEntry[]): ConfigHit | undefined => {
    if (!cands.length) return undefined;
    const [win, ...rest] = cands;
    const seen = new Set([win.value]);
    const conflicts: ConfigEntry[] = [];
    for (const c of rest) if (!seen.has(c.value)) {
      seen.add(c.value);
      conflicts.push({ ...c });
    }
    return { ...win, conflicts };
  };

  const rootOf = (f: string) => ctx.roots.filter((r) => f === r || f.startsWith(r + sep)).sort((a, b) => b.length - a.length)[0] ?? ctx.roots[0];

  function envWalk(name: string, fromAbsFile: string): ConfigHit | undefined {
    const root = rootOf(fromAbsFile);
    const dirs: string[] = [];
    for (let dir = dirname(fromAbsFile); ; dir = dirname(dir)) {
      dirs.push(dir);
      if (dir === root || dirname(dir) === dir || !(dir + sep).startsWith(root + sep)) break;
    }
    for (const pass of [(p: string) => basename(p) === ".env", (p: string) => basename(p) !== ".env"]) {
      for (const dir of dirs) {
        const files = (envByDir.get(dir) ?? []).filter(pass);
        const cands: ConfigEntry[] = [];
        for (const f of files) {
          const v = envFiles.get(f)!.get(name);
          if (v && !isPlaceholderValue(v.value)) cands.push({ key: name, value: v.value, kind: "env", file: ctx.relPath(f), line: v.line });
        }
        if (cands.length) return hitFrom(cands);
      }
    }
    return undefined;
  }

  /** Normalized names that identify the workload of a source file: its service + ancestor dirs. */
  const ownerCache = new Map<string, string[]>();
  function ownerNames(fromAbsFile: string): string[] {
    const dir = dirname(fromAbsFile);
    let names = ownerCache.get(dir);
    if (names) return names;
    const root = rootOf(fromAbsFile);
    const set = new Set<string>([normName(ctx.serviceOf(fromAbsFile))]);
    for (let d = dir; (d + sep).startsWith(root + sep) && d !== root; d = dirname(d)) set.add(normName(basename(d)));
    names = [...set].filter((n) => n.length >= 3 && !GENERIC_DIRS.has(n)).sort();
    ownerCache.set(dir, names);
    return names;
  }

  let allEntries: ConfigEntry[] | undefined;
  let properties: PropertySource | undefined;
  return {
    property: (key, from) => (properties ??= buildPropertySource(ctx)).lookup(key, from),
    propertyKeys: (from) => (properties ??= buildPropertySource(ctx)).keys(from),
    lookup(name, fromAbsFile) {
      const x = hitFrom(extra.filter((e) => e.key === name && !isPlaceholderValue(e.value)));
      if (x) return x;
      const e = envWalk(name, fromAbsFile);
      if (e) return e;
      const all = (byKey.get(name) ?? []).filter((c) => !isPlaceholderValue(c.value));
      if (!all.length) return undefined;
      const owners = ownerNames(fromAbsFile);
      const matches = (w: string) => {
        const n = normName(w);
        return n.length >= 3 && owners.some((o) => o === n || (o.length >= 3 && (o.startsWith(n) || n.startsWith(o))));
      };
      const mine = all.filter((c) => scopeOf.get(c)?.some(matches));
      if (mine.length) return hitFrom(mine.filter((c) => TIER[c.kind] === TIER[mine[0].kind]));
      const inTier = all.filter((c) => TIER[c.kind] === TIER[all[0].kind]);
      const unscoped = inTier.filter((c) => !scopeOf.has(c));
      if (unscoped.length) return hitFrom(unscoped);
      const hit = hitFrom(inTier)!;
      hit.foreignWorkloads = [...new Set(inTier.map((c) => scopeOf.get(c)![0]))].sort();
      return hit;
    },
    entries() {
      if (!allEntries) {
        const env: ConfigEntry[] = [];
        for (const f of [...envFiles.keys()].sort()) env.push(...toEntries(f, envFiles.get(f)!));
        const rank = (e: ConfigEntry, isExtra: boolean) => (isExtra ? 0 : TIER[e.kind]);
        const tagged = [...extra.map((e) => [e, 0] as const), ...[...env, ...iac].map((e) => [e, rank(e, false)] as const)];
        tagged.sort((a, b) => cmp(a[0].key, b[0].key) || a[1] - b[1] || byFileLine(a[0], b[0]) || cmp(a[0].value, b[0].value));
        allEntries = tagged.map(([e]) => ({ ...e }));
      }
      return allEntries.map((e) => ({ ...e }));
    },
    iacBindings() {
      return bindings.map((b) => ({ ...b }));
    },
  };
}

/** Directory names too generic to identify a workload. */
const GENERIC_DIRS = new Set(["src", "app", "apps", "lib", "pkg", "cmd", "internal", "main", "java", "services", "service", "packages", "server", "api"]);

const cache = new WeakMap<ExtractContext, ConfigResolver>();

/** ctx.config if set, else a resolver built (once per context) from ctx.files. */
export function getConfig(ctx: ExtractContext): ConfigResolver {
  if (ctx.config) return ctx.config;
  let r = cache.get(ctx);
  if (!r) {
    r = buildConfigResolver(ctx);
    cache.set(ctx, r);
  }
  return r;
}
