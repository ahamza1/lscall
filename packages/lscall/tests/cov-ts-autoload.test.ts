import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runScan } from "../src/cli/scan.js";
import { makeCtx } from "./helpers.js";

// @fastify/autoload directory prefixes, and the confidence of routers whose mount is not visible.

async function scan(files: Record<string, string>) {
  const { dir } = makeCtx({ "svc/package.json": '{"name":"svc"}', ...Object.fromEntries(Object.entries(files).map(([k, v]) => [`svc/${k}`, v])) });
  const { graph } = await runScan([dir], join(dir, ".lscall/graph.json"), dir, {});
  return graph;
}
type G = Awaited<ReturnType<typeof scan>>;
const own = (g: G) => Object.values(g.edgesById).filter((e) => e.source.startsWith("http:") && e.target === "service:svc");
const routes = (g: G) => own(g).map((e) => `${e.confidence === "exact" ? "" : "~"}${e.source.slice(5).replace(":", " ")}`).sort();
const plugin = (path: string, extra = "") => `export default async function (fastify, opts) { fastify.get("${path}", h); }\n${extra}`;
const APP = `import Fastify from "fastify"; import autoload from "@fastify/autoload"; import { join, dirname } from "node:path"; import { fileURLToPath } from "node:url"; const app = Fastify();\n`;

describe("@fastify/autoload", () => {
  it("directory names, index files, autoPrefix, prefixOverride and options.prefix", async () => {
    const g = await scan({
      "src/app.ts": `${APP}app.register(autoload, { dir: join(__dirname, "routes"), options: { prefix: "/api" } });`,
      "src/routes/root.ts": plugin("/root"),
      "src/routes/users/index.ts": plugin("/:id"),
      "src/routes/users/helper.ts": plugin("/not-loaded"),
      "src/routes/users/posts/list.ts": plugin("/list"),
      "src/routes/auto/a.ts": plugin("/a", `export const autoPrefix = "/other";`),
      "src/routes/auto/b.js": `module.exports = async function (f) { f.get("/b", h); }; module.exports.autoPrefix = "/cjs";`,
      "src/routes/auto/c.ts": plugin("/c", `export const prefixOverride = "/over";`),
      "src/routes/auto/d.ts": `import fp from "fastify-plugin"; export default fp(async (f) => { f.get("/d", h); });`,
      "src/routes/auto/e.ts": `const p = async (f) => { f.get("/e", h); }; p.autoPrefix = "/prop"; export default p;`,
      "src/routes/auto/off.ts": plugin("/off", `export const autoload = false;`),
      "src/routes/users/users.test.ts": plugin("/test"),
    });
    expect(routes(g)).toEqual(["~GET /api/cjs/b", "~GET /api/other/a", "~GET /api/prop/e", "~GET /api/root", "~GET /api/users/posts/list", "~GET /api/users/{id}", "~GET /d", "~GET /not-loaded", "~GET /off", "~GET /over/c", "~GET /test"].sort());
    expect(g.edgesById["http:GET:/api/users/{id}|http_call|service:svc"].ambiguityReason).toMatch(/autoload/);
    expect(g.edgesById["http:GET:/not-loaded|http_call|service:svc"].ambiguityReason).toMatch(/no mount/);
  });

  it("dirNameRoutePrefix, routeParams, appendAutoPrefix, encapsulate, maxDepth and nested registration", async () => {
    const files = { "r/a/_id/x.ts": plugin("/x"), "r/a/y.ts": plugin("/y", `export const autoPrefix = "/auto";`) };
    const run = async (opts: string) => routes(await scan({ "app.ts": `${APP}app.register(async (v1) => { v1.register(autoload, { dir: join(__dirname, "r"), ${opts} }); }, { prefix: "/v1" });`, ...files }));
    expect(await run("")).toEqual(["~GET /v1/a/_id/x", "~GET /v1/auto/y"]);
    expect(await run("routeParams: true, appendAutoPrefix: true")).toEqual(["~GET /v1/a/auto/y", "~GET /v1/a/{id}/x"]);
    expect(await run("dirNameRoutePrefix: false")).toEqual(["~GET /v1/auto/y", "~GET /v1/x"]);
    expect(await run("dirNameRoutePrefix: (p, n) => n")).toEqual(["~GET /v1/auto/y", "~GET /v1/x"]);
    expect(await run("encapsulate: false")).toEqual(["~GET /v1/x", "~GET /v1/y"]);
    expect(await run("maxDepth: 1")).toEqual(["~GET /v1/auto/y", "~GET /x"]);
  });

  it("directory expressions, and an unresolvable one", async () => {
    const run = async (dir: string, pre = "") => scan({ "src/app.ts": `${APP}${pre}app.register(autoload, { dir: ${dir} });`, "src/r/a/x.ts": plugin("/x") });
    for (const [d, pre] of [["`${__dirname}/r`"], ["__dirname + '/r'"], ["path.resolve(__dirname, './r')"], ["join(import.meta.dirname, 'r')"], ["join(here, 'r')", "const here = dirname(fileURLToPath(import.meta.url));"], ["fileURLToPath(new URL('./r', import.meta.url))"], ["join(process.cwd(), 'src', 'r')"], ["ROUTES", "const ROUTES = join(__dirname, 'r');"]]) {
      expect([d, routes(await run(d!, pre))]).toEqual([d, ["~GET /a/x"]]);
    }
    const g = await run("pick()");
    expect(routes(g)).toEqual(["~GET /x"]);
    expect(own(g)[0].ambiguityReason).toMatch(/autoload is not statically resolvable: pick\(\)/);
  });

  it("the fastify-cli layout: options passed through the app plugin", async () => {
    const g = await scan({
      "app.js": `const path = require("node:path"); const AutoLoad = require("@fastify/autoload"); module.exports = async function (fastify, opts) { fastify.register(AutoLoad, { dir: path.join(__dirname, "routes"), options: Object.assign({}, opts) }); };`,
      "routes/example/index.js": `module.exports = async function (fastify, opts) { fastify.get("/", h); };`,
    });
    expect(routes(g)).toEqual(["~GET /example"]);
  });

  it("a register() of another package's autoload changes nothing", async () => {
    const g = await scan({ "app.ts": `import autoload from "acme-autoload"; import Fastify from "fastify"; import { join } from "path"; Fastify().register(autoload, { dir: join(__dirname, "r") });`, "r/a/x.ts": plugin("/x") });
    expect(routes(g)).toEqual(["~GET /x"]);
  });
});

describe("routers without a visible mount", () => {
  it("are inferred with a reason; applications and mounted routers stay exact", async () => {
    const g = await scan({
      "a.ts": `import express, { Router, type Express } from "express"; import type { FastifyInstance } from "fastify"; import { Hono } from "hono"; import KR from "@koa/router"; import Fastify from "fastify";
export const lone = Router(); lone.get("/lone", h); export const k = new KR(); k.get("/koa", h);
const app = express(); app.get("/app", h); const m = Router(); m.get("/m", h); app.use("/x", m); Fastify().get("/f", h); export default new Hono().get("/hono", h);
export async function plug(i: FastifyInstance) { i.get("/plug", h); } export const setup = (a: Express) => a.get("/setup", h);
const nested = Router(); nested.get("/n", h); lone.use("/in", nested);`,
      "di.ts": `import { container } from "./container"; const router = container.resolve("router"); router.get("/di", h);
export class Things { constructor(private readonly router: Router) { this.router.get("/things", h); } } import type { Router } from "express";`,
    });
    expect(routes(g)).toEqual(["GET /app", "GET /f", "GET /hono", "GET /setup", "GET /x/m", "~GET /di", "~GET /in/n", "~GET /koa", "~GET /lone", "~GET /plug", "~GET /things"].sort());
    for (const e of own(g)) if (e.confidence !== "exact") expect(e.ambiguityReason).toMatch(/no mount of this router is visible/);
  });
});
