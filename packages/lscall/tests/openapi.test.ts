import { describe, expect, it } from "vitest";
import { openapiExtractor } from "../src/extractors/openapi.js";
import { makeCtx } from "./helpers.js";

const SPEC = `openapi: 3.0.3
info:
  title: My Cool API
paths:
  /orders/{id}:
    get:
      responses: {}
    parameters: []
  /pay:
    post:
      x-lscall-service: payments
      responses: {}
`;

describe("openapi extractor", () => {
  it("emits exact routes with real line:column and title-slug service", async () => {
    const { ctx } = makeCtx({ "svc/openapi.yaml": SPEC });
    const r = await openapiExtractor.extract(ctx);
    const get = r.nodes.find((n) => n.id === "http:GET:/orders/{id}")!;
    expect(get.confidence).toBe("exact");
    expect(get.service).toBe("my-cool-api");
    expect(get.locations[0]).toMatchObject({ file: "svc/openapi.yaml", line: 6, column: 5 });
    const pay = r.nodes.find((n) => n.id === "http:POST:/pay")!;
    expect(pay.service).toBe("payments");
    expect(r.nodes).toHaveLength(2);
    expect(r.filesScanned).toBe(1);
  });

  it("detects unnamed JSON/YAML specs by top-level openapi: 3.x and ignores others", async () => {
    const { ctx } = makeCtx({
      "docs/api.json": JSON.stringify({ openapi: "3.1.0", paths: { "/x": { put: {} } } }, null, 2),
      "docs/other.yaml": "foo: bar\n",
      "pkg/package.json": '{"name":"pkg"}',
    });
    const r = await openapiExtractor.extract(ctx);
    expect(r.nodes.map((n) => n.id)).toEqual(["http:PUT:/x"]);
    expect(r.nodes[0].service).toBe("docs");
    expect(r.nodes[0].locations[0].line).toBe(5); // the "put" key
  });

  it("OpenAPI 3 servers[0] path prefix (variables resolved), path/operation-level servers override", async () => {
    const spec = `openapi: 3.0.0
info: { title: Billing }
servers:
  - url: https://billing.example.com/{stage}/v1
    variables:
      stage: { default: prod }
  - url: http://localhost:9000/other
paths:
  /invoices:
    get: {}
  /legacy:
    servers:
      - url: /old/
    get: {}
    post:
      servers: [{ url: "https://x.example.com" }]
`;
    const { ctx } = makeCtx({ "billing/openapi.yaml": spec });
    const r = await openapiExtractor.extract(ctx);
    expect(r.nodes.map((n) => n.id).sort()).toEqual(["http:GET:/old/legacy", "http:GET:/prod/v1/invoices", "http:POST:/legacy"]);
    expect(r.nodes.find((n) => n.id === "http:GET:/prod/v1/invoices")!.label).toBe("GET /prod/v1/invoices");
  });

  it("Swagger 2.0: paths are parsed and basePath is applied; unnamed swagger files are detected", async () => {
    const { ctx } = makeCtx({
      "users/swagger.yaml": `swagger: "2.0"
info: { title: Users }
basePath: /api/
paths:
  /users/{id}:
    get: {}
    delete: {}
`,
      "legacy/spec.json": JSON.stringify({ swagger: "2.0", info: { title: "Legacy" }, paths: { "/ping": { head: {} } } }, null, 2),
    });
    const r = await openapiExtractor.extract(ctx);
    expect(r.nodes.map((n) => n.id).sort()).toEqual(["http:DELETE:/api/users/{id}", "http:GET:/api/users/{id}", "http:HEAD:/ping"]);
    expect(r.nodes.find((n) => n.id === "http:GET:/api/users/{id}")).toMatchObject({ service: "users", locations: [{ file: "users/swagger.yaml", line: 6, column: 5 }] });
  });

  it("OpenAPI 3.1 webhooks: consumer-served webhook nodes plus an exact owner -> webhook edge", async () => {
    const { ctx } = makeCtx({
      "pets/openapi.yaml": `openapi: 3.1.0
info: { title: Pet Store }
webhooks:
  petAdopted:
    post:
      requestBody: {}
`,
    });
    const r = await openapiExtractor.extract(ctx);
    const n = r.nodes.find((x) => x.id === "webhook:POST:pet-store/petAdopted")!;
    expect(n).toMatchObject({ kind: "route", service: "unknown", confidence: "exact", label: "POST webhook petAdopted" });
    expect(r.edges).toEqual([
      expect.objectContaining({ id: "service:pet-store|http_call|webhook:POST:pet-store/petAdopted", kind: "http_call", confidence: "exact", locations: [expect.objectContaining({ line: 5, column: 5 })] }),
    ]);
  });
});
