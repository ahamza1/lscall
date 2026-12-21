import type { ExtractContext, Unresolved } from "../types.js";
import { LANGUAGE_IDS, languageOfFile, type LanguageId } from "./ids.js";
import { createParser, GrammarMissingError, SitterFile } from "./sitter.js";
import type { LangFileFacts, LanguageFactExtractor } from "./types.js";

/**
 * Language registry + lazy loader (Phase 3, M1).
 *
 * - `registerLanguage(x)` is called at module top level by each language module. Registrations made
 *   while the registry is loading its built-in modules are "built-in"; any other registration (tests,
 *   embedders) overrides the built-in extractor of the same id regardless of load order.
 * - Built-in modules are imported on demand (only for languages present in the scan), so TS-only
 *   scans never load web-tree-sitter.
 */

type SitterLang = Exclude<LanguageId, "ts">;

const builtins = new Map<SitterLang, LanguageFactExtractor>();
const overrides = new Map<SitterLang, LanguageFactExtractor>();
let loadingBuiltins = 0;

/** Module (relative to this file) implementing each built-in language. */
const BUILTIN_MODULES: Record<SitterLang, string> = {
  py: "./python.js",
  go: "./go.js",
  java: "./jvm.js",
  kotlin: "./jvm.js",
  cs: "./dotnet.js",
  rb: "./ruby.js",
  rs: "./rust.js",
};
const loadedModules = new Map<string, Promise<void>>();

export function registerLanguage(x: LanguageFactExtractor): void {
  (loadingBuiltins > 0 ? builtins : overrides).set(x.id, x);
}

/** Remove a non-built-in registration (tests). */
export function unregisterLanguage(id: SitterLang): void {
  overrides.delete(id);
}

export function registeredLanguage(id: SitterLang): LanguageFactExtractor | undefined {
  return overrides.get(id) ?? builtins.get(id);
}

async function loadBuiltin(id: SitterLang): Promise<void> {
  const spec = BUILTIN_MODULES[id];
  let p = loadedModules.get(spec);
  if (!p) {
    p = (async () => {
      loadingBuiltins++;
      try {
        await import(spec);
      } catch (e) {
        // A language module that is not (yet) present is simply unavailable; real errors propagate.
        const code = (e as { code?: string }).code;
        const msg = e instanceof Error ? e.message : String(e);
        const missing = code === "ERR_MODULE_NOT_FOUND" || /Cannot find module|Failed to load url|does not exist/i.test(msg);
        if (!missing || !msg.includes(spec.replace(/^\.\//, "").replace(/\.js$/, ""))) throw e;
      } finally {
        loadingBuiltins--;
      }
    })();
    loadedModules.set(spec, p);
  }
  return p;
}

interface LangCache {
  files: LangFileFacts[];
  unresolved: Unresolved[];
}
const cache = new WeakMap<ExtractContext, Promise<LangCache>>();
const done = new WeakMap<ExtractContext, LangCache>();

/** Languages enabled for this ctx (ctx.languages, or all). */
export function enabledLanguages(ctx: ExtractContext): Set<LanguageId> {
  return new Set(ctx.languages ?? LANGUAGE_IDS);
}

/**
 * Parse every non-TS source file of an enabled language and run its extractor. Cached per ctx
 * (WeakMap). Files are processed in ctx.files order; files whose language has no registered
 * extractor are skipped. `langs` (optional) further restricts the languages for this call — the
 * cache is keyed on ctx only, so pass the same value every time.
 */
export async function getLanguageFacts(ctx: ExtractContext, langs?: LanguageId[]): Promise<LangFileFacts[]> {
  return (await languageFactsWithDiagnostics(ctx, langs)).files;
}

export function languageFactsWithDiagnostics(ctx: ExtractContext, langs?: LanguageId[]): Promise<LangCache> {
  let p = cache.get(ctx);
  if (!p) {
    p = compute(ctx, langs).then((r) => {
      done.set(ctx, r);
      return r;
    });
    cache.set(ctx, p);
  }
  return p;
}

/** Synchronous access to already-computed language facts (undefined if getLanguageFacts has not finished). */
export function peekLanguageFacts(ctx: ExtractContext): LangFileFacts[] | undefined {
  return done.get(ctx)?.files;
}

async function compute(ctx: ExtractContext, langs?: LanguageId[]): Promise<LangCache> {
  const enabled = enabledLanguages(ctx);
  const only = langs ? new Set(langs) : undefined;
  const todo: { abs: string; lang: SitterLang }[] = [];
  for (const abs of ctx.files) {
    const lang = languageOfFile(abs);
    if (!lang || lang === "ts" || !enabled.has(lang) || (only && !only.has(lang))) continue;
    todo.push({ abs, lang });
  }
  const out: LangCache = { files: [], unresolved: [] };
  if (!todo.length) return out;

  // A missing optional grammar pack must be loud: report every skipped file instead of failing the scan or hiding the gap.
  const missing = new Map<string, GrammarMissingError>();
  const noteMissing = (lang: string, e: unknown): boolean => {
    if (!(e instanceof GrammarMissingError)) return false;
    missing.set(lang, e);
    return true;
  };
  const present = [...new Set(todo.map((t) => t.lang))].sort();
  for (const l of present) {
    if (registeredLanguage(l)) continue;
    try {
      await loadBuiltin(l);
    } catch (e) {
      if (!noteMissing(l, e)) throw e;
    }
  }

  const parsers = new Map<string, Awaited<ReturnType<typeof createParser>>>();
  for (const { abs, lang } of todo) {
    if (missing.has(lang)) continue;
    const ex = registeredLanguage(lang);
    if (!ex) continue;
    let parser = parsers.get(ex.grammar);
    if (!parser) {
      try {
        parser = await createParser(ex.grammar);
      } catch (e) {
        if (!noteMissing(lang, e)) throw e;
        continue;
      }
      parsers.set(ex.grammar, parser);
    }
    const rel = ctx.relPath(abs);
    let source: string;
    try {
      source = ctx.readText(abs);
    } catch {
      continue;
    }
    const tree = parser.parse(source);
    if (!tree) {
      out.unresolved.push({ file: rel, line: 1, reason: `${lang}: parse failed` });
      continue;
    }
    const service = ctx.serviceOf(abs);
    const file = new SitterFile(ctx, abs, rel, source, lang, tree, ex.hooks);
    try {
      out.files.push(ex.extractFile({ tree, source, abs, rel, service, ctx, language: lang, file }));
    } catch (e) {
      out.unresolved.push({ file: rel, line: 1, reason: `${lang} extractor failed: ${e instanceof Error ? e.message : String(e)}` });
    }
    // Trees stay alive: ArgViews in the facts resolve lazily during rule matching.
  }
  for (const [lang, e] of [...missing].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const files = todo.filter((t) => t.lang === lang).map((t) => ctx.relPath(t.abs));
    for (const file of files) out.unresolved.push({ file, line: 1, reason: `${lang}: skipped (${files.length} file(s)); ${e.message}` });
    (ctx.missingGrammars ??= new Map()).set(lang, { pack: e.pack, files: files.length, message: e.message });
  }
  return out;
}
