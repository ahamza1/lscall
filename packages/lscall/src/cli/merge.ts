import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import type { Command } from "commander";
import type { CallGraph } from "../core/types.js";
import { mergeGraphs, type MergeResult } from "../federation/merge.js";
import { federationReport, formatFederationReport, type FederationReport } from "../federation/report.js";
import { stableStringify } from "../stitcher/stitch.js";

export interface RunMergeOptions {
  out?: string;
  strictConflicts?: boolean;
  generatedAt?: string;
}

export interface RunMergeResult extends MergeResult {
  outPath: string;
  report: FederationReport;
  /** 0 = ok, 2 = conflicts present with --strict-conflicts. */
  exitCode: 0 | 2;
}

/** Artifact path as stored in sourceArtifacts: relative to cwd, posix separators. */
function artifactPath(abs: string, cwd: string): string {
  const rel = relative(cwd, abs);
  const p = rel && !rel.startsWith("..") && !isAbsolute(rel) ? rel : abs;
  return p.split(sep).join("/");
}

function readGraph(abs: string, shown: string): CallGraph {
  let raw: string;
  try {
    raw = readFileSync(abs, "utf8");
  } catch (e) {
    throw new Error(`cannot read graph file ${shown}: ${(e as NodeJS.ErrnoException).code ?? String(e)}`);
  }
  let g: CallGraph;
  try {
    g = JSON.parse(raw) as CallGraph;
  } catch (e) {
    throw new Error(`${shown} is not valid JSON (${e instanceof Error ? e.message : String(e)})`);
  }
  if (!g || typeof g !== "object" || !g.nodesById || typeof g.nodesById !== "object" || !g.edgesById || typeof g.edgesById !== "object") {
    throw new Error(`${shown} does not look like an lscall graph (missing nodesById/edgesById)`);
  }
  g.meta ??= {} as CallGraph["meta"];
  return g;
}

/** Read, merge and write. Throws on unreadable/invalid input; never on conflicts. */
export function runMerge(paths: string[], cwd: string = process.cwd(), opts: RunMergeOptions = {}): RunMergeResult {
  if (!paths.length) throw new Error("merge: pass at least one graph file");
  const inputs = paths.map((p) => {
    const abs = resolve(cwd, p);
    const path = artifactPath(abs, cwd);
    return { path, graph: readGraph(abs, p) };
  });
  const res = mergeGraphs(inputs, { strictConflicts: opts.strictConflicts, generatedAt: opts.generatedAt });
  const outPath = resolve(cwd, opts.out ?? ".lscall/federated.json");
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, stableStringify(res.graph, 2) + "\n");
  const report = federationReport(res.graph);
  return { ...res, outPath, report, exitCode: opts.strictConflicts && res.conflicts.length ? 2 : 0 };
}

export function registerMerge(program: Command): void {
  program
    .command("merge <graphs...>")
    .description("Federate per-repo graph.json artifacts into one deterministic cross-repo graph")
    .option("--out <file>", "output federated graph JSON", ".lscall/federated.json")
    .option("--strict-conflicts", "exit with code 2 when conflicts are found (output is still written)")
    .option("--report", "print cross-repo stitch stats and orphan diagnostics")
    .action((graphs: string[], opts: { out: string; strictConflicts?: boolean; report?: boolean }) => {
      let res: RunMergeResult;
      try {
        res = runMerge(graphs, process.cwd(), { out: opts.out, strictConflicts: opts.strictConflicts });
      } catch (e) {
        console.error(`lscall: ${e instanceof Error ? e.message : String(e)}`);
        process.exit(1);
      }
      const r = res.report;
      console.log(
        `lscall: merged ${graphs.length} graph(s): ${r.stitchedIds.length} stitched ids, ${r.nodes} nodes, ${r.edges} edges, ${r.repos.length} repos, ` +
          `${r.crossRepoEdgeEndpoints} cross-repo edge endpoints, ${res.conflicts.length} conflicts, ${res.warnings.length} warnings -> ${res.outPath}`,
      );
      if (opts.report) console.log(formatFederationReport(r, res.graph));
      else if (res.conflicts.length) for (const c of res.conflicts) console.log(`  conflict [${c.field}] ${c.id}: ${c.values.join(", ")}`);
      if (res.exitCode) {
        console.error(`lscall: ${res.conflicts.length} conflict(s) found (--strict-conflicts)`);
        process.exitCode = res.exitCode;
      }
    });
}
