import type { CallEdge, CallNode } from "../core/types.js";
import type { RulePack } from "../rules/schema.js";
import type { ConfigResolver } from "../resolvers/config.js";
import type { LanguageId } from "./languages/ids.js";

export interface ExtractContext {
  /** Absolute scan roots as passed to `lscall scan`. */
  roots: string[];
  /** Repo label used in SourceLocation.repo. */
  repo: string;
  /** Absolute paths of all candidate files (sorted), already filtered of node_modules/dist/.git. */
  files: string[];
  /** Posix path relative to the nearest scan root. */
  relPath(absFile: string): string;
  /** Service name for a file: nearest package.json "name" (scope stripped) else first dir under root. */
  serviceOf(absFile: string): string;
  readText(absFile: string): string;
  /** Phase 2: loaded rule packs (built-in + custom), sorted by (pack, rule id). Absent => no rule matching. */
  rulePacks?: RulePack[];
  /** Phase 2: config/IaC resolver dictionary. Absent => resolveString falls back to nearest .env lookup. */
  config?: ConfigResolver;
  /** Phase 3: languages enabled by `scan --lang` (expanded, e.g. java => java + kotlin). Absent => all. */
  languages?: LanguageId[];
  /** Languages skipped because their optional grammar pack is missing (set by the language registry; reported by the CLI). */
  missingGrammars?: Map<string, { pack: string; files: number; message: string }>;
}

export interface Unresolved {
  file: string;
  line: number;
  reason: string;
}

export interface ExtractResult {
  nodes: CallNode[];
  edges: CallEdge[];
  filesScanned: number;
  unresolved: Unresolved[];
}

export interface Extractor {
  name: string;
  extract(ctx: ExtractContext): ExtractResult | Promise<ExtractResult>;
}
