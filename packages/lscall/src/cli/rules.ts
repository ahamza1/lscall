import type { Command } from "commander";
import { loadRulePacks, readRc } from "../rules/loader.js";
import { LANGUAGE_IDS } from "../extractors/languages/ids.js";
import type { SchemaError } from "../rules/schema.js";

function printErrors(errors: SchemaError[]) {
  for (const e of errors) console.error(`${e.source}: ${e.path || "<root>"}: ${e.message}`);
}

/** `lscall rules list [--rules <paths...>]` and `lscall rules validate <paths...>`. */
export function registerRules(program: Command): void {
  const rules = program.command("rules").description("Inspect and validate rule packs");

  rules
    .command("list")
    .description("List loaded rule packs (built-in + .lscallrc.json + --rules)")
    .option("--rules <paths...>", "custom rule pack files or directories")
    .action((opts: { rules?: string[] }) => {
      const cwd = process.cwd();
      const rc = readRc(cwd);
      const { packs, errors } = loadRulePacks({ custom: [...(rc.rules ?? []), ...(opts.rules ?? [])], cwd, languages: LANGUAGE_IDS });
      for (const p of packs) {
        console.log(`${p.pack}@${p.version}  ${p.rules.length} rules  (${p.source})`);
        for (const r of p.rules) console.log(`  ${p.pack}/${r.id}  [${r.layer}] ${r.nodeKind} ${r.edgeKind}`);
      }
      if (errors.length) {
        printErrors(errors);
        process.exitCode = 1;
      }
    });

  rules
    .command("validate <paths...>")
    .description("Validate rule pack files or directories (built-ins are not loaded)")
    .action((paths: string[]) => {
      const { packs, errors } = loadRulePacks({ custom: paths, includeBuiltin: false, cwd: process.cwd() });
      if (errors.length) {
        printErrors(errors);
        process.exitCode = 1;
        return;
      }
      console.log(`ok: ${packs.length} packs, ${packs.reduce((n, p) => n + p.rules.length, 0)} rules`);
    });
}
