#!/usr/bin/env node
import { Command } from "commander";
import { runScan, TOOL_VERSION } from "./scan.js";
import { register } from "./commands-extra.js";
import { registerRules } from "./rules.js";
import { registerMerge } from "./merge.js";
import { registerDiff } from "./diff.js";
import { registerQuery } from "./query.js";

const program = new Command("lscall").description("Static cross-boundary call graph + HTML mindmap").version(TOOL_VERSION);

program
  .command("scan [paths...]")
  .description("Scan source paths and write a deterministic call graph")
  .option("--out <file>", "output graph JSON", ".lscall/graph.json")
  .option("--rules <paths...>", "extra rule pack files/dirs (YAML/JSON); also read from .lscallrc.json")
  .option("--env <files...>", "extra env files for config resolution (highest precedence)")
  .option("--exclude-layers <layers>", "comma-separated layers to drop from the graph, e.g. telemetry")
  .option("--no-builtin-rules", "do not load the built-in rule packs")
  .option("--lsp", "opt-in: refine unresolved edges with locally installed language servers (falls back with a warning)")
  .option("--lang <langs>", "comma-separated languages to scan: ts,py,go,java,cs,rb,rs (java includes kotlin; default all)")
  .action(async (paths: string[], opts: { out: string; rules?: string[]; env?: string[]; excludeLayers?: string; builtinRules: boolean; lang?: string; lsp?: boolean }) => {
    let res;
    try {
      res = await runScan(paths, opts.out, process.cwd(), {
        rules: opts.rules,
        env: opts.env,
        excludeLayers: opts.excludeLayers ? [opts.excludeLayers] : undefined,
        builtinRules: opts.builtinRules,
        langs: opts.lang ? [opts.lang] : undefined,
        lsp: opts.lsp === true,
      });
    } catch (e) {
      console.error(`lscall: ${e instanceof Error ? e.message : String(e)}`);
      process.exit(1);
    }
    const { graph, outPath } = res;
    console.log(
      `lscall: ${Object.keys(graph.nodesById).length} nodes, ${Object.keys(graph.edgesById).length} edges, ` +
        `${graph.meta.coverage.filesScanned} files, ${graph.meta.coverage.unresolvedCount} unresolved -> ${outPath}`,
    );
  });

// `export` and `open` are registered by the exporter milestone (M5).
register(program);
registerRules(program);
registerMerge(program);
registerDiff(program);
registerQuery(program);
await program.parseAsync(process.argv);
