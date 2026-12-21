import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { Command } from "commander";
import { diffGraphs, formatDiffSummary } from "../diff/compare.js";
import { stableStringify } from "../stitcher/stitch.js";
import { renderHtmlReport } from "../exporter/html.js";
import { buildInitialState, loadGraph } from "./commands-extra.js";
import type { CallGraph } from "../core/types.js";

export interface DiffCliOptions {
  base: string;
  head: string;
  out?: string;
  html?: string;
  radius?: string;
  /** Initial Diff Focus state of the HTML viewer (default on). */
  focus?: boolean;
}

function write(path: string, data: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, data);
}

export function runDiff(opts: DiffCliOptions, cwd = process.cwd()): { graph: CallGraph; outPath: string; htmlPath?: string } {
  let radius = 1;
  if (opts.radius !== undefined) {
    const r = Number(opts.radius);
    if (!Number.isInteger(r) || r < 0 || r > 10) throw new Error(`--radius must be an integer from 0 to 10 (got "${opts.radius}").`);
    radius = r;
  }
  const base = loadGraph(resolve(cwd, opts.base));
  const head = loadGraph(resolve(cwd, opts.head));
  const graph = diffGraphs(base, head, { radius });
  const outPath = resolve(cwd, opts.out ?? ".lscall/diff.json");
  write(outPath, stableStringify(graph, 2) + "\n");
  let htmlPath: string | undefined;
  if (opts.html) {
    htmlPath = resolve(cwd, opts.html);
    const state = buildInitialState(graph, {});
    write(htmlPath, renderHtmlReport(graph, state, { diffFocus: opts.focus !== false }));
  }
  return { graph, outPath, htmlPath };
}

export function registerDiff(program: Command): void {
  program
    .command("diff")
    .description("Compare two graph snapshots (base vs head) and write a diff graph + optional HTML focus view")
    .requiredOption("--base <file>", "base graph JSON (e.g. from the target branch)")
    .requiredOption("--head <file>", "head graph JSON (e.g. from the PR branch)")
    .option("--out <file>", "output diff graph JSON", ".lscall/diff.json")
    .option("--html <file>", "also write the single-file HTML viewer (e.g. .lscall/diff.html)")
    .option("--radius <n>", "blast radius in undirected hops around changes (default 1)")
    .option("--no-focus", "open the HTML viewer with Diff Focus off (full graph, unchanged elements dimmed)")
    .action((opts: DiffCliOptions) => {
      try {
        const { graph, outPath, htmlPath } = runDiff(opts);
        console.log(formatDiffSummary(graph.meta.diff!));
        console.log(`lscall: wrote ${outPath}${htmlPath ? ` and ${htmlPath}` : ""}`);
      } catch (e) {
        console.error(`lscall: ${e instanceof Error ? e.message : String(e)}`);
        process.exit(1);
      }
    });
}
