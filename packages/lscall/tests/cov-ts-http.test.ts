import { describe, expect, it } from "vitest";
import { tsHttpExtractor } from "../src/extractors/ts-http.js";
import { makeCtx } from "./helpers.js";

async function run(files: Record<string, string>) {
  const { ctx } = makeCtx({ "web/package.json": '{"name":"web"}', ...files });
  return tsHttpExtractor.extract(ctx);
}
type R = Awaited<ReturnType<typeof run>>;
const edge = (r: R, id: string) => r.edges.find((e) => e.id === id);
const targets = (r: R) => r.edges.map((e) => e.target).sort();

describe("ts-http axios instances", () => {
  it("module-level axios.create baseURL path prefix applies to shorthand, request() and call forms", async () => {
    const r = await run({
      "web/client.ts": [
        `import axios from "axios";`,
        `const api = axios.create({ baseURL: "https://billing.internal/api/v2", timeout: 500 });`,
        `api.interceptors.request.use((c) => c);`,
        `export const listInvoices = () => api.get("/invoices");`,
        `export const addInvoice = (b: unknown) => api.post("invoices", b, { headers: {} });`,
        `export const patchIt = () => api.request({ method: "patch", url: "/invoices/latest" });`,
        `export const raw = () => api({ url: "/ledger", method: "DELETE" });`,
        `export const rawUrl = () => api("/status");`,
        `export const form = () => api.postForm("/uploads", {});`,
      ].join("\n"),
    });
    expect(targets(r)).toEqual([
      "http:DELETE:/api/v2/ledger",
      "http:GET:/api/v2/invoices",
      "http:GET:/api/v2/status",
      "http:PATCH:/api/v2/invoices/latest",
      "http:POST:/api/v2/invoices",
      "http:POST:/api/v2/uploads",
    ]);
    const e = edge(r, "service:web|http_call|http:GET:/api/v2/invoices")!;
    expect(e.confidence).toBe("exact");
    expect(e.locations[0]).toMatchObject({ file: "web/client.ts", line: 4 });
    // an instance named `api` is a client, never an Express-style server route
    expect(r.nodes.filter((n) => n.kind === "route" && n.service === "web")).toHaveLength(0);
  });

  it("per-call baseURL overrides the instance's; absolute URLs ignore baseURL", async () => {
    const r = await run({
      "web/a.ts": [
        `const http = axios.create({ baseURL: "/v1" });`,
        `http.get("/a", { baseURL: "/v9" });`,
        `http.get("https://other.example/b");`,
      ].join("\n"),
    });
    expect(targets(r)).toEqual(["http:GET:/b", "http:GET:/v9/a"]);
  });

  it("process.env baseURL: unresolved is dropped (inferred), .env value is applied (inferred with evidence)", async () => {
    const r = await run({
      "web/a.ts": `const api = axios.create({ baseURL: process.env.NOPE_URL });\napi.get("/x");`,
      "web/b.ts": `const svc = axios.create({ baseURL: process.env.ORDERS_URL });\nsvc.get("/orders");`,
      "web/.env": "ORDERS_URL=http://orders:8080/orders-api\n",
    });
    const x = edge(r, "service:web|http_call|http:GET:/x")!;
    expect(x.confidence).toBe("inferred");
    expect(x.ambiguityReason).toMatch(/unresolved base URL prefix ignored/);
    const o = edge(r, "service:web|http_call|http:GET:/orders-api/orders")!;
    expect(o.confidence).toBe("inferred");
    expect(o.resolvedFrom).toEqual(["web/.env:1"]);
  });

  it("instances exported from another module (named, aliased, default) keep their baseURL", async () => {
    const r = await run({
      "web/lib/http.ts": [
        `import axios from "axios";`,
        `export const catalog = axios.create({ baseURL: "/catalog" });`,
        `const pay = axios.create({ baseURL: "/pay" });`,
        `pay.interceptors.response.use((r) => r);`,
        `export default pay;`,
      ].join("\n"),
      "web/lib/users.ts": `export default axios.create({ baseURL: "/users-svc" });`,
      "web/pages.ts": [
        `import payApi from "./lib/http";`,
        `import { catalog as cat } from "./lib/http.js";`,
        `import users from "./lib/users";`,
        `cat.get("/items");`,
        `payApi.post("/charge", {});`,
        `users.delete("/me");`,
      ].join("\n"),
    });
    expect(targets(r)).toEqual(["http:DELETE:/users-svc/me", "http:GET:/catalog/items", "http:POST:/pay/charge"]);
    expect(edge(r, "service:web|http_call|http:GET:/catalog/items")!.locations[0].file).toBe("web/pages.ts");
  });

  it("class field / constructor instances and defaults.baseURL assignment", async () => {
    const r = await run({
      "web/svc.ts": [
        `class Orders {`,
        `  private http = axios.create({ baseURL: "/orders" });`,
        `  one(id: string) { return this.http.get(\`/\${id}\`); }`,
        `}`,
        `class Carts {`,
        `  client: any;`,
        `  constructor() { this.client = axios.create(); }`,
        `  put() { return this.client.put("/cart", {}); }`,
        `}`,
        `const late = axios.create();`,
        `late.defaults.baseURL = "/late";`,
        `late.head("/ping");`,
      ].join("\n"),
    });
    expect(targets(r)).toEqual(["http:GET:/orders/{id}", "http:HEAD:/late/ping", "http:PUT:/cart"]);
  });

  it("non-instance receivers are unchanged (Express api.get with handler stays a server route)", async () => {
    const r = await run({ "web/server.ts": `api.get("/health", (req, res) => res.send("ok"));` });
    expect(r.nodes.find((n) => n.id === "http:GET:/health")!.service).toBe("web");
    expect(edge(r, "http:GET:/health|http_call|service:web")).toBeTruthy();
  });
});
