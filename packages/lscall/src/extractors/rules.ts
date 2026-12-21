import { matchRules } from "../rules/matcher.js";
import { getTsFacts, tsMatchFiles } from "./ts-facts.js";
import { enabledLanguages, peekLanguageFacts } from "./languages/registry.js";
import type { MatchFileFacts } from "./languages/types.js";
import type { ExtractContext, ExtractResult, Extractor } from "./types.js";

/**
 * Declarative rule-pack extractor: runs ctx.rulePacks over the shared TS facts (when `ts` is enabled)
 * plus the tree-sitter language facts computed by the polyglot extractor (which runs earlier; this
 * extractor stays synchronous and only reads the cached facts). No packs => empty result.
 */
export const rulesExtractor: Extractor = {
  name: "rules",
  extract(ctx: ExtractContext): ExtractResult {
    if (!ctx.rulePacks || ctx.rulePacks.length === 0) return { nodes: [], edges: [], filesScanned: 0, unresolved: [] };
    const files: MatchFileFacts[] = enabledLanguages(ctx).has("ts") ? [...tsMatchFiles(getTsFacts(ctx))] : [];
    for (const f of peekLanguageFacts(ctx) ?? []) files.push(f);
    return matchRules(ctx, { files }, ctx.rulePacks);
  },
};
