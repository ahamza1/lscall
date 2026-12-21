import { readFileSync } from "node:fs";
import { resolve } from "node:path";

/**
 * Kotlin, C# and Ruby grammars are not part of this release (grammars.json lists the core grammars only), so tests that
 * need them are skipped instead of failing. They run again as soon as the grammar is listed in the manifest.
 */
const manifest = JSON.parse(readFileSync(resolve(import.meta.dirname, "../grammars.json"), "utf8")) as { grammars: Record<string, unknown> };

export const hasKotlin = "kotlin" in manifest.grammars;
export const hasCSharp = "c_sharp" in manifest.grammars;
export const hasRuby = "ruby" in manifest.grammars;
