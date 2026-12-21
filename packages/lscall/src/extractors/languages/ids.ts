/**
 * Language ids (Phase 3, M1). Kept in a dependency-free module so the rule schema, the CLI and the
 * language registry can all import it without cycles.
 */
export type LanguageId = "ts" | "py" | "go" | "java" | "kotlin" | "cs" | "rb" | "rs";

/** Every language id, sorted. `ts` covers TypeScript and JavaScript. */
export const LANGUAGE_IDS: readonly LanguageId[] = ["cs", "go", "java", "kotlin", "py", "rb", "rs", "ts"];

/** Ids accepted by `scan --lang` (`java` implies `kotlin`; `kotlin` is accepted as an alias of `java`). */
export const CLI_LANGS = ["ts", "py", "go", "java", "cs", "rb", "rs"] as const;

/**
 * Parse `--lang` values (each may be comma-separated). Returns the sorted, expanded set of language
 * ids (`java` -> java + kotlin). Throws on unknown ids. An empty / absent list means "all".
 */
export function parseLangList(list: string[] | undefined): LanguageId[] | undefined {
  const out = new Set<LanguageId>();
  let any = false;
  for (const raw of list ?? []) {
    for (const part of raw.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean)) {
      any = true;
      if (part === "java" || part === "kotlin") {
        out.add("java");
        out.add("kotlin");
      } else if ((CLI_LANGS as readonly string[]).includes(part)) out.add(part as LanguageId);
      else throw new Error(`--lang: unknown language "${part}" (expected one of ${CLI_LANGS.join(", ")})`);
    }
  }
  return any ? [...out].sort() : undefined;
}

/** Language of a file by extension (`*_test.go` and declaration files excluded). TS/JS -> "ts". */
export function languageOfFile(file: string): LanguageId | undefined {
  if (/\.py$/.test(file)) return "py";
  if (/\.go$/.test(file)) return /_test\.go$/.test(file) ? undefined : "go";
  if (/\.java$/.test(file)) return "java";
  if (/\.kts?$/.test(file)) return "kotlin";
  if (/\.cs$/.test(file)) return "cs";
  if (/\.rb$/.test(file)) return "rb";
  if (/\.rs$/.test(file)) return "rs";
  if (/\.(?:[cm]?[jt]s|[jt]sx)$/.test(file) && !/\.d\.[cm]?ts$/.test(file)) return "ts";
  return undefined;
}
