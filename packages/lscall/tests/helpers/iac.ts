import { extractors } from "../../src/extractors/index.js";
import { iacCloudformationExtractor } from "../../src/extractors/iac-cloudformation.js";
import { iacIngressExtractor } from "../../src/extractors/iac-ingress.js";
import { iacServerlessExtractor } from "../../src/extractors/iac-serverless.js";
import { IAC_EXTRACTORS, reconcileIacRoutes } from "../../src/extractors/iac-shared.js";
import type { ExtractResult } from "../../src/extractors/types.js";
import { LANGUAGE_IDS } from "../../src/extractors/languages/index.js";
import { buildConfigResolver } from "../../src/resolvers/config.js";
import { loadRulePacks } from "../../src/rules/loader.js";
import { stitch } from "../../src/stitcher/stitch.js";
import { makeCtx } from "../helpers.js";

const iac = [iacServerlessExtractor, iacCloudformationExtractor, iacIngressExtractor];

/** Every extractor plus the IaC ones and their reconciliation, in the order `runScan` uses. */
export async function scanIac(files: Record<string, string>) {
  const { dir, ctx } = makeCtx(files);
  ctx.rulePacks = loadRulePacks({ includeBuiltin: true, cwd: dir, languages: LANGUAGE_IDS }).packs;
  ctx.config = buildConfigResolver(ctx);
  const active = [...extractors.filter((e) => !IAC_EXTRACTORS.includes(e.name)), ...iac];
  const results: ExtractResult[] = [];
  for (const e of active) results.push(await e.extract(ctx));
  const graph = stitch(reconcileIacRoutes(active.map((e) => e.name), results), { generatedAt: "1970-01-01T00:00:00.000Z", toolVersion: "test" });
  return { graph, unresolved: results.flatMap((r, i) => (IAC_EXTRACTORS.includes(active[i].name) ? r.unresolved : [])) };
}
export type Graph = Awaited<ReturnType<typeof scanIac>>["graph"];

const MARK = { exact: "", inferred: "~", dynamic: "?" };
/** Route owner edges as "GET /x > svc", with "~" for inferred ones. */
export const routes = (g: Graph) =>
  Object.values(g.edgesById).filter((e) => e.source.startsWith("http:") && e.kind === "http_call").map((e) => `${MARK[e.confidence]}${e.source.slice(5).replace(":", " ")} > ${e.target.slice(8)}`).sort();
/** Consumer edges as "queue:sqs:x > svc", with "~" for inferred and "?" for dynamic ones. */
export const consumers = (g: Graph) => Object.values(g.edgesById).filter((e) => e.kind === "consumes").map((e) => `${MARK[e.confidence]}${e.source} > ${e.target.replace(/^service:/, "")}`).sort();
export const reasonOf = (g: Graph, source: string) => Object.values(g.edgesById).find((e) => e.source === source)?.ambiguityReason;
