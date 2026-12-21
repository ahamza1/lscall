import { isTsLike } from "../ts-shared.js";
import type { ExtractContext, ExtractResult, Extractor } from "../types.js";
import { enabledLanguages, languageFactsWithDiagnostics } from "./registry.js";
import { factsToGraph } from "./semantic.js";

/**
 * Phase 3 (M1) — language detector, tree-sitter grammar registry and the language-neutral fact IR.
 *
 * READ THIS FIRST if you implement a language (python.ts / go.ts / jvm.ts / dotnet.ts):
 *
 *   import { registerLanguage } from "./registry.js";                 // VALUES: registry.ts / sitter.ts / semantic.ts
 *   import { collectCallFacts, named, type SitterFile, type SyntaxNode } from "./sitter.js";
 *   import { toHttpTarget } from "./semantic.js";
 *   import type { LangFileFacts, LanguageFactExtractor, LangBindingFact } from "./index.js"; // TYPES only
 *
 *   registerLanguage({ id: "py", extensions: [".py"], grammar: "python", extractFile({ file, rel, abs, service, language }) { ... } });
 *
 * Never import values from "./index.js" in a language module (import cycle). There is no central
 * import list: the registry `import()`s ./python.js (py), ./go.js (go), ./jvm.js (java + kotlin),
 * ./dotnet.js (cs) lazily when the scan contains such files (see registry.ts).
 *
 * What an extractor must produce per file (LangFileFacts, all arrays in document order):
 *   imports / bindings / creations / calls   -> YAML rule packs (src/rules/matcher.ts) via ArgView.
 *       Packs opt in with pack-level `languages: [py]` (packs without it apply to `ts` only).
 *       Keyword/named args go to `kwargs` and are captured with `kwarg:<name>`.
 *   routes / httpCalls / producers / consumers / rpcServers / rpcCalls -> factsToGraph() (semantic.ts),
 *       which emits nodes/edges in exactly the TS-extractor shapes; ids only via core/canonical.ts.
 *       Route paths may keep framework syntax (`<int:id>`, `{id:int}`, `:id`); they are normalized with
 *       normalizeRouteTemplate(). Use `toHttpTarget(file.resolve(node), node.text, server)` for paths.
 *   locations: always `file.loc(node)` (1-based line, 1-based UTF-16 column — same as ts-morph).
 *
 * Path params: use the param NAME the estate expects (e.g. FastAPI `{order_id}` stays `{order_id}`;
 * stitching needs equal names, so fixtures use `{id}`).
 */

export type { LanguageId } from "./ids.js";
export { LANGUAGE_IDS, CLI_LANGS, languageOfFile, parseLangList } from "./ids.js";
export type {
  ArgView,
  LangImportFact,
  LangBindingFact,
  LangCreationFact,
  LangCallFact,
  MatchFileFacts,
  RouteFact,
  HttpCallFact,
  ProducerFact,
  ConsumerFact,
  RpcServerFact,
  RpcCallFact,
  LangFileFacts,
  LanguageFactExtractor,
  LanguageExtractInput,
} from "./types.js";
export { registerLanguage, unregisterLanguage, registeredLanguage, getLanguageFacts, peekLanguageFacts, enabledLanguages } from "./registry.js";
export { factsToGraph, toHttpTarget, DYNAMIC_HTTP_ID, DYNAMIC_KAFKA_ID, DYNAMIC_GRPC_ID, type HttpTarget } from "./semantic.js";
export { SitterFile, collectCallFacts, kwargsRecord, named, decodeEscapes, loadGrammar, createParser, treeSitter } from "./sitter.js";
export type { SyntaxNode, SyntaxTree, SitterHooks, CallInfo, Chain } from "./sitter.js";

/** Languages that contributed files to this scan (sorted), for SnapshotMeta.languages. */
export async function scanLanguages(ctx: ExtractContext): Promise<string[]> {
  const { files } = await languageFactsWithDiagnostics(ctx);
  const set = new Set<string>(files.map((f) => f.language));
  if (set.size && enabledLanguages(ctx).has("ts") && ctx.files.some(isTsLike)) set.add("ts");
  return [...set].sort();
}

/**
 * Polyglot extractor: runs the registered tree-sitter language extractors (cached per ctx, so the
 * rules extractor can reuse the facts) and converts their semantic facts to graph elements.
 * filesScanned = TS files (when ts is enabled) + language files, so coverage counts every source file
 * while TS-only scans report exactly what ts-http reports.
 */
export const polyglotExtractor: Extractor = {
  name: "polyglot",
  async extract(ctx: ExtractContext): Promise<ExtractResult> {
    const { files, unresolved } = await languageFactsWithDiagnostics(ctx);
    const res = factsToGraph(ctx, files);
    const tsCount = enabledLanguages(ctx).has("ts") ? ctx.files.filter(isTsLike).length : 0;
    return { ...res, filesScanned: tsCount + files.length, unresolved: [...unresolved, ...res.unresolved] };
  },
};
