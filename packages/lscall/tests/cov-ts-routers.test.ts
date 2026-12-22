import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runScan } from "../src/cli/scan.js";
import { makeCtx } from "./helpers.js";

// Server routers by origin (Express, Fastify, Hono, Koa) and their composed mount prefixes, through the real scan.

async function scan(files: Record<string, string>) {
  const { dir } = makeCtx({ "svc/package.json": '{"name":"svc"}', ...Object.fromEntries(Object.entries(files).map(([k, v]) => [`svc/${k}`, v])) });
  const { graph } = await runScan([dir], join(dir, ".lscall/graph.json"), dir, {});
  return graph;
}
type G = Awaited<ReturnType<typeof scan>>;
/** Owned routes as "METHOD /path", with "~" for inferred ones. */
const routes = (g: G) =>
  Object.values(g.edgesById)
    .filter((e) => e.source.startsWith("http:") && e.target === "service:svc")
    .map((e) => `${e.confidence === "exact" ? "" : "~"}${e.source.slice(5).replace(":", " ")}`)
    .sort();
const clients = (g: G) => Object.values(g.edgesById).filter((e) => e.source === "service:svc").map((e) => e.target).sort();
const reason = (g: G, id: string) => g.edgesById[`${id}|http_call|service:svc`]?.ambiguityReason;
const one = async (src: string) => routes(await scan({ "a.ts": src }));
/** Paths only: a `Router()` or parameter that is never mounted is inferred (see cov-ts-autoload.test.ts). */
const found = async (src: string) => (await one(src)).map((r) => r.replace("~", "")).sort();

describe("router origin", () => {
  it("finds routers under any variable name, import form and declaration style", async () => {
    expect(await found(`import express, { Router as R } from "express";
const items = R(); items.get("/a", h);
const things = express.Router({ mergeParams: true }); things.post("/b", h);
const www = express(); www.delete("/c", h);
let late; late = express(); late.put("/d", h);
const nw = new R(); nw.all("/e", h);`)).toEqual(["ANY /e", "DELETE /c", "GET /a", "POST /b", "PUT /d"]);
    expect(await found(`const { Router } = require("express"); const things = Router(); things.get("/a", h);
const ex = require("express"); const s = ex(); s.get("/b", h); const t = require("express").Router(); t.get("/c", h);`)).toEqual(["GET /a", "GET /b", "GET /c"]);
    expect(await found(`import * as ex from "express"; const x = ex.Router(); x.get("/a", h);`)).toEqual(["GET /a"]);
    expect(await found(`import ex = require("express"); const x = ex.Router(); x.get("/a", h);`)).toEqual(["GET /a"]);
    expect(await found(`import Fastify, { fastify as make } from "fastify";
const f = Fastify({ logger: true }); f.get("/x", async () => 1); const g = make(); g.route({ method: ["PUT", "PATCH"], url: "/y", handler });
const z = Fastify().withTypeProvider<T>(); z.post("/z", { schema }, async () => 1);`)).toEqual(["GET /x", "PATCH /y", "POST /z", "PUT /y"]);
    expect(await found(`import { Hono } from "hono"; import { OpenAPIHono, createRoute } from "@hono/zod-openapi";
const h1 = new Hono<Env>(); h1.get("/a/:id{[0-9]+}", (c) => c.text("x")); h1.on(["PUT", "DELETE"], "/b", h);
const o = new OpenAPIHono(); const def = createRoute({ method: "post", path: "/c/{id}" }); o.openapi(def, h);
export default new Hono().get("/d", h).post("/e", h);`)).toEqual(["DELETE /b", "GET /a/{id}", "GET /d", "POST /c/{id}", "POST /e", "PUT /b"]);
    expect(await found(`import KR from "@koa/router"; const k = new KR(); k.get("/a", h).del("/b", h); k.get("named", "/c/:id", h);`)).toEqual(["DELETE /b", "GET /a", "GET /c/{id}"]);
  });

  it("typed parameters, class fields, dependency injection and router subclasses", async () => {
    expect(await found(`import type { Express, Router as ExRouter } from "express"; import express from "express"; import type { FastifyInstance } from "fastify"; import { Hono } from "hono";
type Inst = FastifyInstance<any>; interface Ext extends FastifyInstance { db: any }
export function a(x: Express) { x.get("/a", h); }
export const b = (x: express.Application) => x.get("/b", h);
export async function c(x: Inst) { x.get("/c", h); }
export async function d(x: Ext) { x.get("/d", h); }
class E { private r = express.Router(); constructor(private readonly web: ExRouter) { this.r.get("/e", h); this.web.get("/f", h); } }
class G { r: ExRouter; constructor() { this.r = express.Router(); this.init(); } init() { this.r.get("/g", h); } }
class H extends Hono { constructor() { super(); this.get("/h", h); } }`)).toEqual(["GET /a", "GET /b", "GET /c", "GET /d", "GET /e", "GET /f", "GET /g", "GET /h"]);
    expect(await found(`import type { FastifyPluginAsync } from "fastify"; import fp from "fastify-plugin";
const p: FastifyPluginAsync = async (x) => { x.get("/a", h); }; export default fp(async (y) => { y.get("/b", h); });`)).toEqual(["GET /a", "GET /b"]);
  });

  it("Express route() chains, path arrays, constraints; middleware .all is not an endpoint", async () => {
    expect(await found(`import { Router } from "express"; const x = Router();
x.route("/o/:id(\\\\d+)").all(auth).get(h).post(h); x.route("/only").all(h);
x.get(["/p", "/q"], h); x.get("*", spa); x.get("/files/*", h);`)).toEqual(["ANY /only", "GET /files/{wildcard}", "GET /o/{id}", "GET /p", "GET /q", "POST /o/{id}"]);
    // unknown origin: the receiver name still works
    expect(await found(`router.route("/x").get(h).post(h); app.get("/y", h).post("/z", h);`)).toEqual(["GET /x", "GET /y", "POST /x", "POST /z"]);
  });

  it("a known other origin is never a router, whatever its name", async () => {
    const g = await scan({
      "a.ts": `import request from "supertest"; import axios from "axios"; import LRU from "lru-cache"; import { ApiClient } from "./client"; import http from "./http";
const app = new Map(); app.get("/a", x);
const router = new LRU({ max: 1 }); router.get("/b", x);
const server = request(target); server.get("/c", x);
const api = new ApiClient(); api.get("/d", cb);
const instance = { get(p, q) {} }; instance.get("/e", x);
function f(app: ApiClient) { app.get("/f", cb); }
function g(router) { router.get("/g", cb); } g(new Map());
cache.get("/h", x); items.get("/i", x);`,
      "client.ts": `export class ApiClient { get(p: string, o: unknown) {} }`,
      "http.ts": `import axios from "axios"; export default axios.create();`,
      "b.ts": `import { api } from "@/missing"; api.get("/j", { params: {} });`,
    });
    expect(routes(g)).toEqual([]);
  });
});

describe("mount prefixes: Express", () => {
  it("composes across files, export styles, nesting and double mounts", async () => {
    const g = await scan({
      "main.ts": `import express from "express"; import usersRouter from "./users"; import { orders as ord, inner } from "./routes"; import * as ns from "./ns";
const main = express(); const v1 = express.Router();
main.use(express.json());
main.use("/api", auth, v1);
v1.use("/users", usersRouter); v1.use("/orders/:orderId", [auth, log], ord); main.use("/admin/orders", ord);
main.use("/cjs", require("./cjs")); main.use("/named", require("./named").things); main.use(inner); main.use("/ns", ns.thing);`,
      "users.ts": `import { Router } from "express"; const r = Router(); r.get("/", h); r.get("/:id", h); export default r;`,
      "routes/index.ts": `export * from "./orders"; export { default as inner } from "./inner";`,
      "routes/orders.ts": `import { Router } from "express"; export const orders = Router(); orders.get("/lines", h);`,
      "routes/inner.ts": `import { Router } from "express"; export default Router().get("/inner", h);`,
      "ns.ts": `import { Router } from "express"; export const thing = Router(); thing.get("/t", h);`,
      "cjs.js": `const express = require("express"); const r = express.Router(); r.get("/one", h); module.exports = r;`,
      "named.js": `const r = require("express").Router(); r.get("/two", h); module.exports = { things: r };`,
    });
    expect(routes(g)).toEqual(["GET /admin/orders/lines", "GET /api/orders/{orderId}/lines", "GET /api/users", "GET /api/users/{id}", "GET /cjs/one", "GET /inner", "GET /named/two", "GET /ns/t"]);
  });

  it("const and env prefixes are inferred; an unresolvable one keeps the route with a reason", async () => {
    const g = await scan({
      "a.ts": `import express, { Router } from "express"; import cfg from "./cfg"; const app = express(); const a = Router(), b = Router(), c = Router(), d = Router(), e = Router();
const P = "/p"; app.use(P, a); app.use(process.env.API_PREFIX, b); app.use(process.env.NOPE, c); app.use(cfg.prefix, d); app.use(\`/api/\${ver()}\`, e);
a.get("/a", h); b.get("/b", h); c.get("/c", h); d.get("/d", h); e.get("/e", h);`,
      "cfg.ts": `export default { prefix: "/cfg" };`,
      ".env": "API_PREFIX=/env\n",
    });
    expect(routes(g)).toEqual(["~GET /api/{param}/e", "~GET /c", "~GET /cfg/d", "~GET /env/b", "~GET /p/a"]);
    expect(reason(g, "http:GET:/c")).toMatch(/mount prefix is not statically resolvable: process\.env\.NOPE/);
    expect(reason(g, "http:GET:/api/{param}/e")).toMatch(/mount prefix/);
  });

  it("middleware as first argument is not a prefix", async () => {
    expect(await one(`import express, { Router } from "express"; import { auth } from "acme-auth"; const app = express(); const a = Router();
app.use(auth, a); a.get("/a", h);`)).toEqual(["GET /a"]);
  });

  it("registration functions, factories, controllers and routers passed as parameters", async () => {
    const g = await scan({
      "main.ts": `import express from "express"; import registerUsers from "./users"; import { makeOrders } from "./orders"; import { ItemsController } from "./items"; import setup from "./setup"; import { mountAll } from "./mount"; import extra from "./extra";
const srv = express(); const v2 = express.Router(); srv.use("/v2", v2);
registerUsers(v2); srv.use("/orders", makeOrders(db)); srv.use("/items", new ItemsController().router); setup({ target: v2 }); mountAll(srv, extra); require("./fn")(srv);`,
      "users.ts": `export default function (x) { x.get("/users", h); }`,
      "orders.ts": `import { Router } from "express"; export function makeOrders(db) { const r = Router(); r.get("/:id", h); return r; }`,
      "items.ts": `import { Router } from "express"; export class ItemsController { public router = Router(); constructor() { this.routes(); } private routes() { this.router.get("/all", this.all); } }`,
      "setup.ts": `export default ({ target }) => { target.get("/setup", h); };`,
      "mount.ts": `export function mountAll(a, r) { a.use("/extra", r); }`,
      "extra.ts": `import { Router } from "express"; const r = Router(); r.get("/e", h); export default r;`,
      "fn.js": `module.exports = function (x) { x.get("/fn", h); };`,
    });
    expect(routes(g)).toEqual(["GET /extra/e", "GET /fn", "GET /items/all", "GET /orders/{id}", "GET /v2/setup", "GET /v2/users"]);
  });

  it("prefixes and routers passed to helpers are resolved per call; controller lists keep their paths", async () => {
    expect(await one(`import express, { Router } from "express"; const web = express(); const v = Router(), u = Router(); u.get("/u", h);
function mount(parent, path, child) { parent.use(path, child); } mount(web, "/v1", v); mount(v, "/users", u);
function crud(x, base) { x.get(\`\${base}/:id\`, h); } crud(web, "/cats"); crud(v, "/dogs");`)).toEqual(["~GET /cats/{id}", "~GET /v1/dogs/{id}", "~GET /v1/users/u"]);
    expect(await one(`import * as express from "express"; class App { web: express.Application; constructor(list: C[]) { this.web = express(); this.init(list); } init(list: C[]) { list.forEach((c) => { this.web.use("/api", c.router); }); } }
class Posts { path = "/posts"; router = express.Router(); constructor() { this.router.get(\`\${this.path}/:id\`, h); } } new App([new Posts()]);`)).toEqual(["~GET /api/posts/{id}"]);
  });

  it("base-class controllers receive the app through super()", async () => {
    expect(await one(`import express from "express"; const web = express(); const v = express.Router(); web.use("/api", v);
abstract class Base { app; constructor(app) { this.app = app; this.setup(); } }
class Users extends Base { constructor(app) { super(app); } setup() { this.app.route("/users").get(h); } } new Users(v);`)).toEqual(["GET /api/users"]);
  });

  it("route tables iterated with forEach / for-of / Object.entries", async () => {
    expect(await one(`import express from "express"; const web = express(); const r = express.Router(); const a = express.Router(), b = express.Router(), c = express.Router(), d = express.Router();
a.get("/a", h); b.get("/b", h); c.get("/c", h); d.get("/d", h);
const table = [{ path: "/auth", route: a }, { path: "/books", route: b }]; table.forEach((t) => { r.use(t.path, t.route); }); web.use("/v1", r);
for (const [p, x] of Object.entries({ "/see": c })) web.use(p, x);
[["/dee", d]].forEach(([p, x]) => web.use(\`/x\${p}\`, x));
[{ method: "get", path: "/dyn" }].forEach((t) => web[t.method](t.path, h));`)).toEqual(["GET /dyn", "~GET /see/c", "~GET /v1/auth/a", "~GET /v1/books/b", "~GET /x/dee/d"].map((x) => x.replace("GET /dyn", "~GET /dyn").replace("~~", "~")).sort());
  });

  it("mount cycles terminate and unmounted routers keep their own path", async () => {
    expect(await one(`import { Router } from "express"; const a = Router(), b = Router(), c = Router(); a.use("/a", b); b.use("/b", a); a.use("/s", a); c.get("/c", h); a.get("/x", h);`)).toContain("~GET /c");
    const many = Array.from({ length: 12 }, (_, i) => i);
    const src = `import { Router } from "express"; ${many.map((i) => `const r${i} = Router(); r${i}.get("/x", h);`).join("")} ${many.flatMap((i) => many.map((j) => `r${i}.use("/m${i}", r${j});`)).join("")}`;
    expect((await one(src)).length).toBeGreaterThan(0);
  });

  it("self-referential values and import cycles do not break the scan", async () => {
    const g = await scan({
      "a.js": `module.exports = require("./b");`,
      "b.js": `module.exports = require("./a");`,
      "c.ts": `import x from "./a"; import { y } from "./d"; let o = {}; o = { ...o, a: 1 }; o.zed.get("/n", h); x.r.get("/n", h); y.get("/n", h); class K extends K {} new K().get("/n", h); const s = s.get("/n", h);
import { Router } from "express"; const r = Router(); r.use(o.zed, r); r.get("/ok", h);`,
      "d.ts": `export * from "./e"; export { y } from "./e";`,
      "e.ts": `export * from "./d"; export { y } from "./d";`,
    });
    expect(routes(g)).toEqual(["~GET /ok"]);
  });

  it("mounts in test files do not add routes; tsconfig paths and workspace packages resolve", async () => {
    const g = await scan({
      "tsconfig.json": `{ // comment\n "compilerOptions": { "baseUrl": ".", "paths": { "@/*": ["src/*"] } } }`,
      "src/main.ts": `import express from "express"; import u from "@/users"; import { w } from "@acme/w"; const s = express(); s.use("/u", u); s.use("/w", w);`,
      "src/users.ts": `import { Router } from "express"; const r = Router(); r.get("/x", h); export default r;`,
      "src/users.test.ts": `import express from "express"; import u from "./users"; const s = express(); s.use("/fake", u);`,
      "w/package.json": `{"name":"@acme/w"}`,
      "w/src/index.ts": `import { Router } from "express"; export const w = Router(); w.get("/y", h);`,
    });
    expect(routes(g)).toEqual(["GET /u/x"]);
    expect(Object.keys(g.nodesById)).toContain("http:GET:/w/y");
  });

  it("an unresolvable route path is reported, not dropped silently", async () => {
    const g = await scan({ "a.ts": `import { Router } from "express"; const x = Router(); export const f = (p) => x.get(p, h); x.get(/^\\/re/, h);` });
    expect(routes(g)).toEqual([]);
    expect(g.meta.coverage.unresolvedCount).toBe(2);
  });
});

describe("mount prefixes: Fastify, Hono, Koa", () => {
  it("Fastify register: inline, imported, default, dynamic import, require, nested, fastify-plugin, unknown options", async () => {
    const g = await scan({
      "main.ts": `import Fastify from "fastify"; import users from "./users"; import { orders } from "./orders"; import wrapped from "./wrapped"; import tail from "./tail";
const f = Fastify(); const opts = { prefix: "/opts" };
f.register(async (x, o) => { x.get("/in", h); x.register(async (y) => { y.get("/deep", h); }, { prefix: "/n" }); }, { prefix: "/v1" });
f.register(users, { prefix: "/users" }); f.register(orders, opts); f.register(import("./dyn"), { prefix: "/dyn" }); f.register(require("./cjs"), { prefix: "/cjs" });
f.register(wrapped, { prefix: "/ignored" }); f.register(tail, { prefix: pfx() }); f.register(cors, { prefix: "/zz" });`,
      "users.ts": `export default async function (i, opts) { i.get("/:id", h); i.route({ method: "POST", url: "/", handler: h }); }`,
      "orders.ts": `import type { FastifyInstance } from "fastify"; export const orders = async (s: FastifyInstance) => { s.get("/o", h); };`,
      "dyn.ts": `export default async (z) => { z.get("/d", h); };`,
      "cjs.js": `module.exports = async function (q) { q.get("/c", h); };`,
      "wrapped.ts": `import fp from "fastify-plugin"; export default fp(async (q) => { q.get("/w", h); });`,
      "tail.ts": `export default async (q) => { q.get("/t", h); };`,
    });
    expect(routes(g)).toEqual(["GET /cjs/c", "GET /dyn/d", "GET /opts/o", "GET /users/{id}", "GET /v1/in", "GET /v1/n/deep", "GET /w", "POST /users", "~GET /t"]);
  });

  it("Hono basePath and route", async () => {
    const g = await scan({
      "main.ts": `import { Hono } from "hono"; import books from "./books"; const root = new Hono(); const api = new Hono().basePath("/api"); api.get("/a", h);
root.route("/v1", api); const adm = root.basePath("/adm"); adm.get("/z", h); adm.route("/books", books); const out = root.route("/x", new Hono().get("/y", h));`,
      "books.ts": `import { Hono } from "hono"; const b = new Hono(); b.get("/", h).get("/:id", h); export default b;`,
    });
    expect(routes(g)).toEqual(["GET /adm/books", "GET /adm/books/{id}", "GET /adm/z", "GET /v1/api/a", "GET /x/y"]);
  });

  it("Koa prefix option, prefix(), nested routes() and koa-mount", async () => {
    expect(await one(`import Koa from "koa"; import Router from "@koa/router"; import mount from "koa-mount"; const k = new Koa();
const a = new Router({ prefix: "/koa" }); a.get("/a", h); const b = new Router(); b.prefix("/b"); b.get("/x", h); const c = new Router(); c.get("/c", h);
a.use("/sub", c.routes(), c.allowedMethods()); k.use(a.routes()).use(b.routes()); const d = new Koa(); const e = new Router(); e.get("/e", h); d.use(e.routes()); k.use(mount("/m", d));`)).toEqual(["GET /b/x", "GET /koa/a", "GET /koa/sub/c", "GET /m/e"]);
  });
});

describe("ky and got", () => {
  it("direct calls, instances, extension, imported and injected clients", async () => {
    const g = await scan({
      "a.ts": `import ky, { type KyInstance } from "ky"; import got, { type Got } from "got"; import { api } from "./lib"; import * as lib from "./lib";
ky.get("http://h/k1"); ky("http://h/k2", { method: "post" }); ky.post("k3", { prefixUrl: "http://h/pre" });
api.get("k4"); const ext = api.extend({ headers: {} }); ext.delete("k5"); lib.api.put("k6");
got("http://h/g1", { method: "PUT" }); got.post("http://h/g2", { json: {} }); got({ url: "http://h/g3", method: "PATCH" }); got.stream("http://h/g4");
const gi = got.extend({ prefixUrl: "http://h/gp" }); gi("g5"); gi.get("g6").json();
class S { constructor(private http: KyInstance, private g: Got) {} a() { return this.http.get("k7"); } b() { return this.g.get("g7"); } }`,
      "lib.ts": `import base from "ky"; export const api = base.create({ prefixUrl: "https://h/api" });`,
    });
    expect(clients(g)).toEqual(["DELETE:/api/k5", "GET:/api/k4", "GET:/g4", "GET:/g7", "GET:/gp/g5", "GET:/gp/g6", "GET:/k1", "GET:/k7", "PATCH:/g3", "POST:/g2", "POST:/k2", "POST:/pre/k3", "PUT:/api/k6", "PUT:/g1"].map((x) => `http:${x}`));
    const conf = (id: string) => g.edgesById[`service:svc|http_call|http:${id}`];
    expect(conf("GET:/api/k4").confidence).toBe("exact");
    expect(conf("GET:/k7")).toMatchObject({ confidence: "inferred", ambiguityReason: expect.stringMatching(/injected/) });
  });

  it("env base is inferred with evidence, unknown URL is dynamic, unrelated get() emits nothing", async () => {
    const g = await scan({
      "a.ts": `import ky from "ky"; const c = ky.create({ prefixUrl: process.env.BASE }); c.get("x"); export const f = (u) => ky(u);`,
      "b.ts": `import { got } from "./cache"; got.get("/nope"); const ky = new Map(); ky.get("/no"); function got2(x) {} got2("/z");`,
      "cache.ts": `export const got = { get(k) { return k; } };`,
      ".env": "BASE=http://h/env\n",
    });
    expect(clients(g)).toEqual(["http:ANY:<dynamic>", "http:GET:/env/x"]);
    expect(g.edgesById["service:svc|http_call|http:GET:/env/x"]).toMatchObject({ confidence: "inferred", resolvedFrom: ["svc/.env:1"] });
    expect(g.edgesById["service:svc|http_call|http:ANY:<dynamic>"].ambiguityReason).toBeTruthy();
  });

  it("axios instances behind barrels, renamed imports and typed fields", async () => {
    const g = await scan({
      "a.ts": `import { http } from "./lib"; import ax, { type AxiosInstance } from "axios"; http.get("/a"); ax.post("/b", {}); class S { constructor(private c: AxiosInstance) {} f() { return this.c.get("/c"); } }`,
      "lib/index.ts": `export * from "./http";`,
      "lib/http.ts": `import axios from "axios"; export const http = axios.create({ baseURL: "/base" });`,
    });
    expect(clients(g)).toEqual(["http:GET:/base/a", "http:GET:/c", "http:POST:/b"]);
  });
});
