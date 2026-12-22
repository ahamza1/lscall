import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runScan } from "../src/cli/scan.js";
import { makeCtx } from "./helpers.js";

// A route or client call is `exact` only when its method, prefix and origin are all known.

async function scan(files: Record<string, string>) {
  const { dir } = makeCtx({ "svc/package.json": '{"name":"svc"}', ...Object.fromEntries(Object.entries(files).map(([k, v]) => [`svc/${k}`, v])) });
  const { graph } = await runScan([dir], join(dir, ".lscall/graph.json"), dir, {});
  return graph;
}
type G = Awaited<ReturnType<typeof scan>>;
const show = (e: { confidence: string }, id: string) => `${e.confidence === "exact" ? "" : "~"}${id.slice(5).replace(":", " ")}`;
const routes = (g: G) => Object.values(g.edgesById).filter((e) => e.source.startsWith("http:") && e.target === "service:svc").map((e) => show(e, e.source)).sort();
const clients = (g: G) => Object.values(g.edgesById).filter((e) => e.source === "service:svc" && e.target.startsWith("http:")).map((e) => show(e, e.target)).sort();
const routeReason = (g: G, id: string) => g.edgesById[`http:${id}|http_call|service:svc`]?.ambiguityReason;
const clientReason = (g: G, id: string) => g.edgesById[`service:svc|http_call|http:${id}`]?.ambiguityReason;

const router = (path: string) => `import { Router } from "express"; const r = Router(); r.get("${path}", (q, s) => s.end()); export default r;`;

describe("mounts that select, wrap or collect routers", () => {
  it("both branches of a conditional are mounted, inline or through a variable", async () => {
    const g = await scan({
      "main.ts": `import express from "express"; import oldApi from "./old"; import newApi from "./new"; import { alpha, beta } from "./more";
const web = express(); web.use("/v1", process.env.NEXT ? newApi : oldApi); const pick = flag ? alpha : beta; web.use("/v2", pick);`,
      "old.ts": router("/old"),
      "new.ts": router("/new"),
      "more.ts": `import { Router } from "express"; export const alpha = Router(); alpha.get("/alpha", h); export const beta = Router(); beta.get("/beta", h);`,
    });
    expect(routes(g)).toEqual(["GET /v1/new", "GET /v1/old", "GET /v2/alpha", "GET /v2/beta"]);
    const f = await scan({ "main.ts": `import Fastify from "fastify"; const f = Fastify(); const one = async (x) => { x.get("/one", h); }; const two = async (x) => { x.get("/two", h); }; f.register(flag ? one : two, { prefix: "/p" });` });
    expect(routes(f)).toEqual(["GET /p/one", "GET /p/two"]);
  });

  it("for..in over a literal object gives one mount per key", async () => {
    const g = await scan({
      "main.ts": `import express from "express"; import cats from "./cats"; import dogs from "./dogs"; const web = express();
const table: Record<string, any> = { cats, "big-dogs": dogs }; for (const name in table) web.use("/api/" + name, table[name]);`,
      "cats.ts": router("/list"),
      "dogs.ts": router("/list"),
    });
    expect(routes(g)).toEqual(["~GET /api/big-dogs/list", "~GET /api/cats/list"]);
  });

  it("a router passed through an unknown wrapper is mounted there, inferred", async () => {
    const g = await scan({
      "main.ts": `import express from "express"; import { guard } from "acme-guard"; import a from "./a"; import b from "./b"; const web = express();
web.use("/w", guard(a)); const wrapped = guard({ strict: true }, b); web.use("/x", wrapped); web.use("/self", guard(web));`,
      "a.ts": router("/a"),
      "b.ts": router("/b"),
    });
    expect(routes(g)).toEqual(["~GET /w/a", "~GET /x/b"]);
    expect(routeReason(g, "GET:/w/a")).toMatch(/guard\(/);
  });

  it("lists filled with push are mounted, also from another file", async () => {
    const g = await scan({
      "main.ts": `import express from "express"; import { table } from "./table"; import "./extra"; const web = express(); const api = express.Router();
table.forEach(({ path, router }) => api.use(path, router)); web.use(\`/\${process.env.STAGE_NAME}/api\`, api);`,
      "table.ts": `import a from "./a"; export const table: any[] = []; table.push({ path: "/a", router: a });`,
      "extra.ts": `import { table } from "./table"; import b from "./b"; table.push({ path: "/b", router: b });`,
      "a.ts": router("/one"),
      "b.ts": router("/two"),
    });
    expect(routes(g)).toEqual(["~GET /{STAGE_NAME}/api/a/one", "~GET /{STAGE_NAME}/api/b/two"]);
  });

  it("a list of routers spread into use()", async () => {
    const g = await scan({ "main.ts": `import express from "express"; import a from "./a"; import b from "./b"; const web = express(); const list: any[] = []; list.push(a); list.push(...more); web.use("/m", ...list); web.use("/n", ...[b]);`, "a.ts": router("/a"), "b.ts": router("/b") });
    expect(routes(g)).toEqual(["GET /n/b", "~GET /m/a"]);
    expect(routeReason(g, "GET:/m/a")).toMatch(/push/);
  });

  it("require() and import() with a computed path load every matching module", async () => {
    const g = await scan({
      "app.js": `const express = require("express"); const fs = require("fs"); const path = require("path"); const web = express();
fs.readdirSync("./routes").forEach((f) => { web.use("/api", require("./routes/" + f)); });
fs.readdirSync(path.join(__dirname, "setup")).forEach((f) => require(path.join(__dirname, "setup", f))(web));`,
      "routes/users.js": `const router = require("express").Router(); router.get("/users", h); module.exports = router;`,
      "routes/pets.js": `const router = require("express").Router(); router.get("/pets", h); module.exports = router;`,
      "routes/pets.test.js": `const router = require("express").Router(); router.get("/fake", h); module.exports = router;`,
      "other/zed.js": `const router = require("express").Router(); router.get("/zed", h); module.exports = router;`,
      "setup/health.js": `module.exports = (x) => { x.get("/health", h); };`,
    });
    // the test file's own router is not mounted by the loader
    expect(routes(g)).toEqual(["~GET /api/pets", "~GET /api/users", "~GET /fake", "~GET /health", "~GET /zed"]);
    expect(routeReason(g, "GET:/api/users")).toMatch(/computed path/);
    expect(routeReason(g, "GET:/zed")).toMatch(/no mount/);
    // literal loop: the module path is known
    const l = await scan({ "app.js": `const web = require("express")(); ["a", "b"].forEach((n) => web.use("/" + n, require(\`./\${n}\`)));`, "a.js": `const r = require("express").Router(); r.get("/x", h); module.exports = r;`, "b.js": `const r = require("express").Router(); r.get("/y", h); module.exports = r;` });
    expect(routes(l)).toEqual(["~GET /a/x", "~GET /b/y"]);
  });
});

describe("receivers known by name only", () => {
  it("client calls are not server routes", async () => {
    const g = await scan({
      "a.ts": `import api from "@/lib/api"; import { client as app } from "~/client"; import { server } from "@acme/sdk";
export async function save(body: any, user: User) {
  await api.post("/users", body); await api.post("/users/new", user); await app.put("/things", body, opts); await app.patch("/things", { a: 1 }); await server.post("/n", JSON.stringify(body));
  const payload = make(); await api.post("/p", payload); await api.post("/q", body.user); await api.get("/r", null); await api.post("/s", [1]); await api.post("/t", \`x\`); await api.post("/u", new FormData());
}`,
    });
    expect(routes(g)).toEqual([]);
  });

  it("handler-like arguments still make a route, inferred with a reason", async () => {
    const g = await scan({
      "a.ts": `import { app } from "./missing"; import { list, users } from "./handlers"; import * as ctrl from "acme-controllers";
app.get("/fn", (q, s) => s.end()); app.get("/ident", list); app.get("/member", ctrl.list); app.get("/wrapped", asyncHandler(async () => 1)); app.get("/array", [auth, list]); app.get("/bound", users.one.bind(users)); app.get("/opts", { handler: list });
export function server(app: any) { app.get("/from-any", handler); } router.route("/chain").get(list); router.route("/data").post(body);`,
    });
    expect(routes(g)).toEqual(["array", "bound", "chain", "fn", "from-any", "ident", "member", "opts", "wrapped"].map((x) => `~GET /${x}`));
    expect(routeReason(g, "GET:/fn")).toMatch(/name `app`/);
  });

  it("a server known by origin is unaffected: a plain application stays exact", async () => {
    const g = await scan({ "a.ts": `import express from "express"; const app = express(); app.get("/a", list); app.post("/b", body); export default app;` });
    expect(routes(g)).toEqual(["GET /a", "POST /b"]);
  });
});

describe("route syntax", () => {
  it("several parameters in one segment; optional characters are inferred", async () => {
    const g = await scan({
      "a.ts": `import express from "express"; const web = express(); web.get("/file/:name.:ext", h); web.get("/f/:from-:to", h); web.get("/opt/:id?", h); web.get("/n/:id(\\\\d+).json", h); web.get("/ab?cd", h);`,
      "b.ts": `import Fastify from "fastify"; const f = Fastify(); f.post("/name::verb", h);`,
    });
    expect(routes(g)).toEqual(["GET /f/{from}-{to}", "GET /file/{name}.{ext}", "GET /n/{id}.json", "GET /opt/{id}", "POST /name::verb", "~GET /abcd"]);
    expect(routeReason(g, "GET:/abcd")).toMatch(/\/ab\?cd/);
  });
});

describe("axios instances by origin", () => {
  it("same-named instances in different scopes keep their own base", async () => {
    const g = await scan({
      "a.ts": `import axios from "axios"; function one() { const c = axios.create({ baseURL: "http://one/a" }); return c.get("/l"); }
function two() { const c = axios.create({ baseURL: "http://two/b" }); return c.get("/m"); }`,
    });
    expect(clients(g)).toEqual(["GET /a/l", "GET /b/m"]);
  });

  it("unknown create() options make the base unknown", async () => {
    const g = await scan({
      "a.ts": `import axios from "axios"; import { cfg } from "@acme/cfg"; const s = axios.create(cfg); s.get("/x"); const t = axios.create({ ...cfg }); t.get("/y"); const known = { baseURL: "/k" }; const u = axios.create({ ...known, timeout: 1 }); u.get("/z");`,
    });
    expect(clients(g)).toEqual(["GET /k/z", "~GET /x", "~GET /y"]);
    expect(clientReason(g, "GET:/x")).toMatch(/options are not statically known/);
  });

  it("defaults.baseURL applies to its instance, across files, and to axios itself", async () => {
    const g = await scan({
      "http.ts": `import axios from "axios"; export const http = axios.create({ baseURL: "/first" }); export const other = axios.create({ baseURL: "/other" });`,
      "setup.ts": `import { http as h } from "./http"; h.defaults.baseURL = "/late";`,
      "use.ts": `import { http, other } from "./http"; http.get("/a"); other.get("/b");`,
    });
    expect(clients(g)).toEqual(["GET /late/a", "GET /other/b"]);
    const root = await scan({ "a.ts": `import axios from "axios"; axios.defaults.baseURL = "/root"; axios.get("/a"); axios("/b"); axios.get("/c", { baseURL: "/own" }); const i = axios.create(); i.get("/d");` });
    expect(clients(root)).toEqual(["GET /own/c", "~GET /d", "~GET /root/a", "~GET /root/b"]);
  });
});

describe("request options", () => {
  it("unknown options leave the method unknown", async () => {
    const g = await scan({
      "a.ts": `import axios from "axios"; import { cfg } from "@acme/cfg"; fetch("/a", cfg); fetch("/b", { ...cfg }); fetch("/c", { ...cfg, method: "PUT" }); axios("/d", cfg);
const init = { method: "DELETE" }; fetch("/e", init); fetch("/f", { headers: {} }); fetch("/g", undefined); export const w = (o?: RequestInit) => fetch("/h", o); fetch("/i", flag ? { method: "POST" } : undefined);`,
    });
    expect(clients(g)).toEqual(["DELETE /e", "GET /f", "GET /g", "PUT /c", "~ANY /a", "~ANY /b", "~ANY /d", "~ANY /h", "~ANY /i"]);
    expect(clientReason(g, "ANY:/a")).toMatch(/HTTP method not statically resolvable/);
  });

  it("a method assigned to the options object afterwards", async () => {
    const g = await scan({ "a.ts": `const o: any = { headers: {} }; o.method = "POST"; fetch("/a", o); function f() { const o = { method: "GET" }; if (x) o.method = "PUT"; fetch("/b", o); }` });
    expect(clients(g)).toEqual(["~ANY /b", "~POST /a"]);
  });
});
