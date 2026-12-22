import { join } from "node:path";
import { runScan } from "../../src/cli/scan.js";
import { factsToGraph } from "../../src/extractors/languages/semantic.js";
import { getLanguageFacts } from "../../src/extractors/languages/registry.js";
import { makeCtx } from "../helpers.js";

const POM = "<project><modelVersion>4.0.0</modelVersion><groupId>a</groupId><artifactId>x</artifactId></project>";

/** Scan `<service>/...` files (a pom.xml is added per service); `edges` are `edge id (confidence)` strings, sorted. */
export async function scanJvm(files: Record<string, string>) {
  const all: Record<string, string> = {};
  for (const svc of new Set(Object.keys(files).map((f) => f.split("/")[0]))) all[`${svc}/pom.xml`] = POM;
  const { dir, ctx } = makeCtx({ ...all, ...files });
  const { graph } = await runScan([dir], join(dir, ".lscall/graph.json"), dir, {});
  const edges = Object.values(graph.edgesById)
    .map((e) => `${e.id} (${e.confidence})`)
    .sort();
  /** Reasons of everything the language extractor saw but could not resolve. */
  const gaps = async () => factsToGraph(ctx, await getLanguageFacts(ctx)).unresolved.map((u) => u.reason).sort();
  return { graph, edges, gaps };
}

export const withPart = (edges: string[], part: string) => edges.filter((e) => e.includes(part));
