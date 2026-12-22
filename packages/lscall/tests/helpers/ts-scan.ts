import { join } from "node:path";
import { runScan } from "../../src/cli/scan.js";
import { makeCtx } from "../helpers.js";

/** Real scan of a TS service (`svc`) made of `files` (paths relative to the service; `/`-prefixed = scan root). */
export async function scanTs(files: Record<string, string> | string) {
  const all: Record<string, string> = { "svc/package.json": JSON.stringify({ name: "svc" }) };
  for (const [p, c] of Object.entries(typeof files === "string" ? { "src/index.ts": files } : files)) all[p.startsWith("/") ? p.slice(1) : `svc/${p}`] = c;
  const { dir } = makeCtx(all);
  const { graph } = await runScan([dir], join(dir, ".lscall/graph.json"), dir, { warn: () => {} });
  return graph;
}
type Graph = Awaited<ReturnType<typeof scanTs>>;

/** Sorted `publishes X`, `X consumes` lines of service `svc`, with ` ~` for inferred and ` ?` for dynamic edges. */
export function edgesOf(g: Graph, service = "svc"): string[] {
  const mark = { exact: "", inferred: " ~", dynamic: " ?" };
  return Object.values(g.edgesById)
    .filter((e) => e.source === `service:${service}` || e.target === `service:${service}`)
    .map((e) => (e.source === `service:${service}` ? `${e.kind} ${e.target}` : `${e.source} ${e.kind}`) + mark[e.confidence])
    .sort();
}
export const tsEdges = async (files: Record<string, string> | string) => edgesOf(await scanTs(files));
/** Every edge that is not exact must say why. */
export const unexplained = (g: Graph) => Object.values(g.edgesById).filter((e) => e.confidence === "dynamic" && !e.ambiguityReason).map((e) => e.id);
