import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { runScan } from "../src/cli/scan.js";
import { tsNextjsExtractor } from "../src/extractors/ts-nextjs.js";
import { createContext } from "../src/scan/context.js";
import type { CallGraph } from "../src/core/types.js";
import { makeCtx } from "./helpers.js";

const FIXTURE = resolve(import.meta.dirname, "../fixtures/cov-nextjs");

describe("ts-nextjs extractor", () => {
  const r = tsNextjsExtractor.extract(createContext([FIXTURE])) as Awaited<ReturnType<typeof tsNextjsExtractor.extract>>;
  const routes = () => [...new Set(r.nodes.filter((n) => n.kind === "route").map((n) => n.id))].sort();

  it("app + pages router routes with dynamic/catch-all segments, groups and private folders", () => {
    expect(routes()).toEqual([
      "http:ANY:/api",
      "http:DELETE:/api/legacy/{path}",
      "http:GET:/api/carts/{cartId}/items",
      "http:GET:/api/docs",
      "http:GET:/api/docs/{slug}",
      "http:GET:/api/legacy/session",
      "http:GET:/api/search",
      "http:HEAD:/api/search",
      "http:POST:/api/carts/{cartId}/items",
      "http:POST:/api/legacy/session",
      "http:PUT:/api/legacy/{path}",
    ]);
  });

  it("routes are owned by the Next.js app and point at its service, like Express routes", () => {
    const n = r.nodes.find((x) => x.id === "http:POST:/api/carts/{cartId}/items")!;
    expect(n).toMatchObject({ service: "storefront", confidence: "exact", meta: { method: "POST" } });
    expect(n.locations[0]).toMatchObject({ file: "storefront/src/app/api/carts/[cartId]/items/route.ts", line: 7, column: 14 });
    const e = r.edges.find((x) => x.id === "http:POST:/api/carts/{cartId}/items|http_call|service:storefront")!;
    expect(e.confidence).toBe("exact");
  });

  it("ignores route.ts outside a Next.js app and server-action files", () => {
    expect(r.nodes.some((n) => n.service === "plain-lib")).toBe(false);
    expect(r.nodes.some((n) => n.locations.some((l) => l.file.includes("actions/")))).toBe(false);
  });

  it("detects the app via next.config.* too, and reports route files without method exports", () => {
    const { ctx } = makeCtx({
      "web/next.config.mjs": "export default {};",
      "web/app/api/health/route.js": "export const GET = () => new Response('ok');",
      "web/app/api/empty/route.ts": "export const dynamic = 'force-dynamic';",
      "web/pages/api/_helpers.ts": "export default 1;",
      "web/pages/api/util.ts": "export const x = 1;",
    });
    const res = tsNextjsExtractor.extract(ctx) as Awaited<ReturnType<typeof tsNextjsExtractor.extract>>;
    expect([...new Set(res.nodes.filter((n) => n.kind === "route").map((n) => n.id))]).toEqual(["http:GET:/api/health"]);
    expect(res.unresolved).toEqual([expect.objectContaining({ file: "web/app/api/empty/route.ts" })]);
  });
});

describe("ts-nextjs stitching with client fetch calls (full scan)", () => {
  it("fetch('/api/...') from the app stitches to the Next.js route definitions", async () => {
    process.env.SOURCE_DATE_EPOCH = "0";
    const cwd = mkdtempSync(join(tmpdir(), "lscall-next-"));
    const out = await runScan([FIXTURE], join(cwd, "out/graph.json"), cwd, {});
    const g = out.graph as CallGraph;
    const node = (id: string) => g.nodesById[id];
    expect(node("http:GET:/api/carts/{cartId}/items")!.service).toBe("storefront");
    expect(node("http:GET:/api/search")!.service).toBe("storefront");
    expect(node("http:GET:/api/docs")!.service).toBe("storefront");
    const callers = Object.values(g.edgesById).filter((e) => e.kind === "http_call" && e.source === "service:storefront").map((e) => e.target).sort();
    expect(callers).toEqual(expect.arrayContaining(["http:GET:/api/carts/{cartId}/items", "http:GET:/api/docs", "http:GET:/api/search"]));
  });
});
