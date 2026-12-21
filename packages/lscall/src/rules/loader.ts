import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import { validatePack, type RulePack, type SchemaError } from "./schema.js";

/**
 * Rule-pack loader (M1).
 *
 * - Built-in packs live in the repo-root `rules/` directory (shipped next to `dist/`).
 * - Custom packs come from `--rules <dir|file...>` and/or `.lscallrc.json` `rules`.
 *   Directories are read non-recursively; `*.yaml`, `*.yml`, `*.json` files, sorted by name.
 * - A custom pack whose `pack` name equals a built-in pack's name REPLACES that built-in pack
 *   entirely (no rule-level merge). Two custom packs with the same name: the first one loaded
 *   (in argument order, then file-name order) wins and the other is reported as an error.
 * - Output is deterministic: packs sorted by `pack` name, rules within a pack by `id`.
 * - Phase 3: optional pack-level `languages` (validated in schema.ts) is kept, sorted and de-duplicated;
 *   packs without it apply to TS only.
 */

const PACK_FILE = /\.(?:ya?ml|json)$/i;

/** Absolute path of the built-in `rules/` dir. Works from src/rules/loader.ts and dist/rules/loader.js. */
export function builtinRulesDir(): string {
  return fileURLToPath(new URL("../../rules/", import.meta.url));
}

const toPosix = (p: string) => p.split(sep).join("/");

function listPackFiles(path: string): string[] {
  const st = statSync(path);
  if (!st.isDirectory()) return [path];
  return readdirSync(path)
    .filter((n) => PACK_FILE.test(n))
    .sort()
    .map((n) => join(path, n))
    .filter((p) => statSync(p).isFile());
}

function parseFile(abs: string, source: string): { raw?: unknown; error?: SchemaError } {
  let text: string;
  try {
    text = readFileSync(abs, "utf8");
  } catch (e) {
    return { error: { source, path: "", message: `cannot read file: ${(e as Error).message}` } };
  }
  try {
    return { raw: /\.json$/i.test(abs) ? JSON.parse(text) : parseYaml(text) };
  } catch (e) {
    return { error: { source, path: "", message: `parse error: ${(e as Error).message.split("\n")[0]}` } };
  }
}

function loadFrom(files: { abs: string; source: string }[], packs: RulePack[], errors: SchemaError[]) {
  for (const f of files) {
    const { raw, error } = parseFile(f.abs, f.source);
    if (error) {
      errors.push(error);
      continue;
    }
    const res = validatePack(raw, f.source);
    errors.push(...res.errors);
    if (res.pack) packs.push({ ...res.pack, source: f.source });
  }
}

function sortPack(p: RulePack): RulePack {
  const out: RulePack = { ...p, rules: [...p.rules].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)) };
  // Phase 3: pack-level `languages` (absent => ts only, applied by the matcher); normalized sorted unique.
  if (p.languages) out.languages = [...new Set(p.languages)].sort();
  return out;
}

/**
 * Load built-in + custom rule packs. Phase 3: `languages` selects which BUILT-IN packs are returned by
 * their pack-level `languages` (absent = ["ts"]); every built-in file is still validated, so errors are
 * reported regardless. Default `["ts"]` keeps the Phase 2 API result unchanged; `scan` and `lscall rules`
 * pass all enabled languages. Custom packs are always returned (the matcher scopes them per file).
 */
export function loadRulePacks(opts: { custom?: string[]; includeBuiltin?: boolean; cwd?: string; languages?: readonly string[] } = {}): { packs: RulePack[]; errors: SchemaError[] } {
  const cwd = opts.cwd ?? process.cwd();
  const errors: SchemaError[] = [];

  const builtin: RulePack[] = [];
  if (opts.includeBuiltin !== false) {
    const dir = builtinRulesDir();
    if (existsSync(dir)) {
      const all: RulePack[] = [];
      loadFrom(listPackFiles(dir).map((abs) => ({ abs, source: `builtin:${basename(abs)}` })), all, errors);
      const want = new Set(opts.languages ?? ["ts"]);
      for (const p of all) if ((p.languages ?? ["ts"]).some((l) => want.has(l))) builtin.push(p);
    }
  }

  const custom: RulePack[] = [];
  for (const p of opts.custom ?? []) {
    const abs = resolve(cwd, p);
    if (!existsSync(abs)) {
      errors.push({ source: toPosix(p), path: "", message: "no such file or directory" });
      continue;
    }
    loadFrom(listPackFiles(abs).map((f) => ({ abs: f, source: toPosix(relative(cwd, f)) || basename(f) })), custom, errors);
  }

  const byName = new Map<string, RulePack>();
  for (const p of builtin) {
    const prev = byName.get(p.pack);
    if (prev) errors.push({ source: p.source!, path: "pack", message: `duplicate pack name "${p.pack}" (already defined in ${prev.source})` });
    else byName.set(p.pack, p);
  }
  const customNames = new Map<string, string>();
  for (const p of custom) {
    const prevSrc = customNames.get(p.pack);
    if (prevSrc) {
      errors.push({ source: p.source!, path: "pack", message: `duplicate pack name "${p.pack}" (already defined in ${prevSrc})` });
      continue;
    }
    customNames.set(p.pack, p.source!);
    byName.set(p.pack, p); // replaces a built-in pack of the same name
  }

  const packs = [...byName.keys()].sort().map((k) => sortPack(byName.get(k)!));
  return { packs, errors };
}

export interface LscallRc {
  rules?: string[];
  env?: string[];
  excludeLayers?: string[];
  /** "dir" (default) or "manifest"; see ContextOptions.serviceNaming. */
  serviceNaming?: "dir" | "manifest";
}

/** Read `<cwd>/.lscallrc.json`. Missing => {}. Malformed JSON or wrong field types => throws. Unknown keys are ignored. */
export function readRc(cwd: string): LscallRc {
  const p = join(cwd, ".lscallrc.json");
  if (!existsSync(p)) return {};
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(p, "utf8"));
  } catch (e) {
    throw new Error(`.lscallrc.json: invalid JSON (${(e as Error).message})`);
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error(".lscallrc.json: expected a JSON object");
  const o = raw as Record<string, unknown>;
  const out: LscallRc = {};
  for (const k of ["rules", "env", "excludeLayers"] as const) {
    if (!Object.prototype.hasOwnProperty.call(o, k)) continue;
    const v = o[k];
    if (!Array.isArray(v) || v.some((x) => typeof x !== "string")) throw new Error(`.lscallrc.json: "${k}" must be an array of strings`);
    out[k] = [...(v as string[])];
  }
  if (Object.prototype.hasOwnProperty.call(o, "serviceNaming")) {
    if (o.serviceNaming !== "dir" && o.serviceNaming !== "manifest") throw new Error('.lscallrc.json: "serviceNaming" must be "dir" or "manifest"');
    out.serviceNaming = o.serviceNaming;
  }
  return out;
}
