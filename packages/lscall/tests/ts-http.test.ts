import { describe, expect, it } from "vitest";
import { tsHttpExtractor } from "../src/extractors/ts-http.js";
import { makeCtx } from "./helpers.js";

async function run(files: Record<string, string>) {
  const { ctx } = makeCtx({ "app/package.json": '{"name":"app"}', ...files });
  return tsHttpExtractor.extract(ctx);
}
const edge = (r: Awaited<ReturnType<typeof run>>, id: string) => r.edges.find((e) => e.id === id)!;

describe("ts-http client calls", () => {
  it("fetch with pure literal is exact; default method GET", async () => {
    const r = await run({ "app/a.ts": `fetch("/health");\nfetch("/x", { method: "POST" });` });
    expect(edge(r, "service:app|http_call|http:GET:/health").confidence).toBe("exact");
    const e = edge(r, "service:app|http_call|http:POST:/x");
    expect(e.confidence).toBe("exact");
    expect(e.locations[0]).toMatchObject({ file: "app/a.ts", line: 2, column: 1 });
  });

  it("const base + template path params are inferred with reason", async () => {
    const r = await run({
      "app/a.ts": "const BASE = 'http://h:1';\nexport const f = (id: string) => fetch(`${BASE}/orders/${id}`);",
    });
    const e = edge(r, "service:app|http_call|http:GET:/orders/{id}");
    expect(e.confidence).toBe("inferred");
    expect(e.ambiguityReason).toMatch(/const BASE/);
    expect(e.ambiguityReason).toMatch(/templated: id/);
  });

  it("axios shorthand, config form, request()", async () => {
    const r = await run({
      "app/a.ts": `axios.post("/a"); axios({ method: "put", url: "/b" }); axios.request({ url: "/c", baseURL: "http://x" });`,
    });
    for (const id of ["http:POST:/a", "http:PUT:/b", "http:GET:/c"]) expect(edge(r, `service:app|http_call|${id}`).confidence).toBe("exact");
  });

  it("unresolvable URL goes to the http:ANY:<dynamic> sink and is reported unresolved", async () => {
    const r = await run({ "app/a.ts": `export function f(u: string) { return fetch(u); }` });
    const e = edge(r, "service:app|http_call|http:ANY:<dynamic>");
    expect(e.confidence).toBe("dynamic");
    expect(e.ambiguityReason).toBeTruthy();
    expect(r.unresolved).toHaveLength(1);
    expect(r.unresolved[0]).toMatchObject({ file: "app/a.ts", line: 1 });
  });

  it("unknown base placeholder is dropped and edge is inferred", async () => {
    const r = await run({ "app/a.ts": "export const f = (base: string) => fetch(`${base}/ping`);" });
    const e = edge(r, "service:app|http_call|http:GET:/ping");
    expect(e.confidence).toBe("inferred");
  });
});

describe("ts-http server routes", () => {
  it("Express + Fastify + Nest produce route nodes and route->service edges", async () => {
    const r = await run({
      "app/express.ts": `app.get("/e/:id", h);\nrouter.post("/e", a, b);`,
      "app/fast.ts": `fastify.get("/f", async () => 1);\nfastify.route({ method: ["GET", "POST"], url: "/g", handler });`,
      "app/main.ts": `import { NestFactory } from "@nestjs/core"; const nest = await NestFactory.create(AppModule);`,
      "app/nest.ts": `@Controller("cats")\nexport class C {\n  @Get(":id")\n  one() {}\n  @Post()\n  add() {}\n}`,
    });
    const ids = r.nodes.filter((n) => n.kind === "route").map((n) => n.id).sort();
    expect(ids).toEqual(["http:GET:/cats/{id}", "http:GET:/e/{id}", "http:GET:/f", "http:GET:/g", "http:POST:/cats", "http:POST:/e", "http:POST:/g"]);
    const e = edge(r, "http:GET:/cats/{id}|http_call|service:app");
    expect(e.confidence).toBe("exact");
    expect(e.locations[0]).toMatchObject({ file: "app/nest.ts", line: 3, column: 3 });
    expect(r.nodes.find((n) => n.id === "http:POST:/e")!.service).toBe("app");
  });

  it("does not treat axios/client .get(url, cfg) as server routes", async () => {
    const r = await run({ "app/a.ts": `axios.get("/x", {}); client.get("/y", {});` });
    expect(r.nodes.filter((n) => n.service === "app" && n.kind === "route")).toHaveLength(0);
  });
});
