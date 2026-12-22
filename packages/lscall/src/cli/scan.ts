import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { createContext, gitCommitInfo } from "../scan/context.js";
import { extractorsFor } from "../extractors/index.js";
import { LANGUAGE_IDS, parseLangList, scanLanguages } from "../extractors/languages/index.js";
import { stableStringify, stitch } from "../stitcher/stitch.js";
import type { ExtractResult } from "../extractors/types.js";
import { LAYERS, type Layer } from "../core/types.js";
import { loadRulePacks, readRc } from "../rules/loader.js";
import { buildConfigResolver } from "../resolvers/config.js";
import { classifyGrpcBoilerplate, reconcileProtoOwnership } from "../extractors/languages/reconcile.js";
import { BUNDLE_SKIPPED, skippedBundles } from "../extractors/ts-shared.js";
import { getTsFacts, tsMatchFiles } from "../extractors/ts-facts.js";
import { enabledLanguages, peekLanguageFacts } from "../extractors/languages/registry.js";
import { unsupportedSdks, unsupportedWarning } from "../scan/unsupported.js";
import { reconcileIacRoutes } from "../extractors/iac-shared.js";
import { refineWithLsp } from "../refiners/lsp.js";

// Single source of truth is package.json (same relative path from src/cli and dist/cli).
export const TOOL_VERSION: string = (JSON.parse(readFileSync(fileURLToPath(new URL("../../package.json", import.meta.url)), "utf8")) as { version: string }).version;

export interface ScanOptions {
  /** Custom rule pack files/dirs (added to built-ins; same pack name replaces the built-in). */
  rules?: string[];
  /** Extra env files, highest resolver precedence. */
  env?: string[];
  excludeLayers?: string[];
  /** Overrides .lscallrc.json `serviceNaming`. */
  serviceNaming?: "dir" | "manifest";
  /** Load built-in packs from rules/ (default true). */
  builtinRules?: boolean;
  /**
   * Phase 3: `--lang` values (`ts,py,go,java,cs`, comma-separated allowed; `java` implies kotlin).
   * Absent/empty => all languages. Without `ts`, the TS extractors (ts-http, ts-kafka, TS rule facts)
   * are skipped; contract extractors (openapi/proto/asyncapi/graphql/prisma-sql) always run.
   */
  langs?: string[];
  /**
   * Phase 3: opt-in LSP refinement of unresolved/dynamic edges. Missing or failing language servers
   * only produce warnings (via `warn`, default console.warn); the scan never fails because of them.
   */
  lsp?: boolean;
  warn?: (msg: string) => void;
}

function writeOut(path: string, data: string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, data);
}

export function parseLayers(list: string[] | undefined, flag: string): Layer[] {
  const out = new Set<Layer>();
  for (const raw of list ?? []) {
    for (const part of raw.split(",").map((s) => s.trim()).filter(Boolean)) {
      if (!(LAYERS as readonly string[]).includes(part)) throw new Error(`${flag}: unknown layer "${part}" (expected one of ${LAYERS.join(", ")}).`);
      out.add(part as Layer);
    }
  }
  return [...out].sort();
}

export async function runScan(paths: string[], out: string, cwd = process.cwd(), opts: ScanOptions = {}) {
  const rc = readRc(cwd);
  const langs = parseLangList(opts.langs);
  const ctx = createContext(paths, cwd, { serviceNaming: opts.serviceNaming ?? rc.serviceNaming });
  if (langs) ctx.languages = langs;

  const { packs, errors } = loadRulePacks({ custom: [...(rc.rules ?? []), ...(opts.rules ?? [])], includeBuiltin: opts.builtinRules !== false, cwd, languages: langs ?? LANGUAGE_IDS });
  if (errors.length) {
    throw new Error(`invalid rule packs:\n${errors.map((e) => `  ${e.source}: ${e.path}: ${e.message}`).join("\n")}`);
  }
  ctx.rulePacks = packs;
  const envFiles = [...(rc.env ?? []), ...(opts.env ?? [])].map((f) => resolve(cwd, f));
  ctx.config = buildConfigResolver(ctx, { extraEnvFiles: envFiles });

  let results: ExtractResult[] = [];
  const active = extractorsFor(langs);
  for (const ex of active) results.push(await ex.extract(ctx));
  const tsEnabled = enabledLanguages(ctx).has("ts");
  if (tsEnabled) results.push({ nodes: [], edges: [], filesScanned: 0, unresolved: skippedBundles(ctx) });
  results = reconcileProtoOwnership(ctx, active.map((e) => e.name), results);
  results = classifyGrpcBoilerplate(results);
  results = reconcileIacRoutes(active.map((e) => e.name), results);
  const warnings: string[] = [];
  const warn = (w: string) => {
    warnings.push(w);
    (opts.warn ?? console.warn)(w);
  };
  /** The first few names, so that a warning stays one line. */
  const some = (names: string[]) => names.slice(0, 5).join(", ") + (names.length > 5 ? ", ..." : "");
  for (const [lang, m] of [...(ctx.missingGrammars ?? [])].sort(([a], [b]) => (a < b ? -1 : 1))) {
    warn(`warning: ${m.files} ${lang} file(s) skipped; ${m.message}`);
  }
  // An extractor that throws loses the whole file: say so instead of leaving a gap only `unresolved` shows.
  const failed = [...new Set(results.flatMap((r) => r.unresolved).flatMap((u) => (/^\w+(?: extractor failed: |: parse failed$)/.test(u.reason) ? [`${u.file} (${u.reason})`] : [])))].sort();
  if (failed.length) {
    warn(`warning: ${failed.length} file(s) not analysed, their calls are missing: ${some(failed)}`);
  }
  const matchFiles = [...(tsEnabled ? tsMatchFiles(getTsFacts(ctx)) : []), ...(peekLanguageFacts(ctx) ?? [])];
  for (const u of unsupportedSdks(matchFiles, packs)) {
    warn(unsupportedWarning(u));
  }
  const skipped = tsEnabled ? skippedBundles(ctx) : [];
  const bundles = skipped.filter((b) => b.reason === BUNDLE_SKIPPED);
  if (bundles.length) warn(`warning: ${bundles.length} minified bundle(s) skipped: ${some(bundles.map((b) => b.file))}`);
  const deep = skipped.filter((b) => b.reason !== BUNDLE_SKIPPED);
  if (deep.length) warn(`warning: ${deep.length} expression(s) nested too deeply to analyse: ${some(deep.map((b) => `${b.file}:${b.line}`))}`);
  for (const ext of tsEnabled ? [".svelte", ".vue"] : []) {
    const n = ctx.files.filter((f) => f.endsWith(ext)).length;
    if (!n) continue;
    warn(`warning: ${n} ${ext} file(s) skipped; calls made in ${ext} components are not detected`);
  }
  if (opts.lsp) {
    const enabled = langs ?? ["ts", "py", "go", "java", "cs"];
    const r = await refineWithLsp({ roots: ctx.roots, results, languages: enabled, serviceOf: ctx.serviceOf });
    results = r.results;
    for (const w of r.warnings) warn(w);
  }
  // Commit info of the scanned repo (its first root), not of the directory lscall happens to run in.
  const scanRoot = ctx.roots[0];
  let gitDir = cwd;
  try {
    gitDir = scanRoot && statSync(scanRoot).isDirectory() ? scanRoot : scanRoot ? dirname(scanRoot) : cwd;
  } catch {
    /* missing root: fall back to cwd */
  }
  const git = gitCommitInfo(gitDir);
  const epoch = process.env.SOURCE_DATE_EPOCH ? new Date(Number(process.env.SOURCE_DATE_EPOCH) * 1000).toISOString() : undefined;
  // Deterministic timestamp: SOURCE_DATE_EPOCH > HEAD commit time > fixed epoch. Never wall-clock.
  const graph = stitch(results, {
    generatedAt: epoch ?? git.time ?? "1970-01-01T00:00:00.000Z",
    toolVersion: TOOL_VERSION,
    commitSha: git.sha,
    excludeLayers: parseLayers([...(rc.excludeLayers ?? []), ...(opts.excludeLayers ?? [])], "--exclude-layers"),
  });
  // Phase 3: record contributing languages only when a non-TS language is present (keeps Phase 1/2
  // snapshots byte-identical). Not part of contentDigest (nodes/edges only).
  const languages = await scanLanguages(ctx);
  if (languages.some((l) => l !== "ts")) graph.meta.languages = languages;
  const outPath = resolve(cwd, out);
  writeOut(outPath, stableStringify(graph, 2) + "\n");
  return { graph, outPath, packs, warnings };
}
