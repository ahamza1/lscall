import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { runScan } from "../src/cli/scan.js";
import { computeDigest } from "../src/stitcher/stitch.js";
import type { CallGraph } from "../src/core/types.js";

/**
 * Golden test over fixtures/grpc-shop: a polyglot gRPC estate shaped like
 * GoogleCloudPlatform/microservices-demo (shared + vendored protos, manifest names that differ from
 * folders, per-workload k8s env with placeholders). Pins proto ownership, gRPC servers in every
 * language, workload-scoped config and directory-based service names. Snapshot:
 * tests/__snapshots__/grpc-shop.graph.json (update with `npx vitest run -u` after an intentional change).
 */

const FIXTURE = resolve(import.meta.dirname, "../fixtures/grpc-shop");
const SNAP = resolve(import.meta.dirname, "__snapshots__/grpc-shop.graph.json");

async function scan(): Promise<string> {
  process.env.SOURCE_DATE_EPOCH = "0";
  const cwd = mkdtempSync(join(tmpdir(), "lscall-shop-"));
  const res = await runScan([FIXTURE], join(cwd, "graph.json"), cwd);
  return readFileSync(res.outPath, "utf8");
}

describe("grpc-shop golden", async () => {
  const [a, b] = [await scan(), await scan()];
  const g = JSON.parse(a) as CallGraph;
  const edges = Object.values(g.edgesById);
  const owners = (rpc: string) => edges.filter((e) => e.source === rpc && e.target.startsWith("service:")).map((e) => e.target.slice(8)).sort();

  it("is byte-identical across runs, matches the snapshot, digest valid", async () => {
    expect(a).toBe(b);
    await expect(a).toMatchFileSnapshot(SNAP);
    expect(g.meta.contentDigest).toBe(computeDigest(g));
  });

  it("services are named after their folders, not manifests or generic dirs", () => {
    const services = Object.values(g.nodesById).filter((n) => n.kind === "service").map((n) => n.id.slice(8));
    for (const s of ["adsvc", "cartsvc", "catalogsvc", "checkoutsvc", "currencysvc", "emailsvc", "frontend", "recommendsvc"]) expect(services).toContain(s);
    for (const s of ["shopads", "grpc-currency-service", "src", "protos", "tests"]) expect(services).not.toContain(s);
  });

  it("every business rpc has exactly its code-backed server as owner (vendored protos ignored)", () => {
    expect(owners("grpc:shop.Ads/GetAds")).toEqual(["adsvc"]); // java
    for (const m of ["AddItem", "GetCart", "EmptyCart"]) expect(owners(`grpc:shop.Cart/${m}`)).toEqual(["cartsvc"]); // c#
    expect(owners("grpc:shop.Catalog/ListProducts")).toEqual(["catalogsvc"]); // go
    expect(owners("grpc:shop.Checkout/PlaceOrder")).toEqual(["checkoutsvc"]); // go
    expect(owners("grpc:shop.Currency/Convert")).toEqual(["currencysvc"]); // node
    expect(owners("grpc:shop.Email/SendConfirmation")).toEqual(["emailsvc"]); // python
    expect(owners("grpc:shop.Recommend/ListRecommendations")).toEqual(["recommendsvc"]); // python
    expect(owners("grpc:grpc.health.v1.Health/Check")).toEqual(["checkoutsvc", "currencysvc", "emailsvc"]);
  });

  it("gRPC calls from Go and Python clients", () => {
    const ids = Object.keys(g.edgesById);
    expect(ids).toEqual(
      expect.arrayContaining([
        "service:frontend|rpc_call|grpc:shop.Catalog/ListProducts",
        "service:frontend|rpc_call|grpc:shop.Cart/AddItem",
        "service:checkoutsvc|rpc_call|grpc:shop.Email/SendConfirmation",
        "service:recommendsvc|rpc_call|grpc:shop.Catalog/ListProducts",
      ]),
    );
  });

  it("gorilla/mux routes, locust callers that stitch to them, Redis via ASP.NET cache registration", () => {
    const ids = Object.keys(g.edgesById);
    expect(ids).toEqual(
      expect.arrayContaining([
        "http:GET:/|http_call|service:frontend",
        "http:HEAD:/|http_call|service:frontend",
        "http:GET:/product/{id}|http_call|service:frontend",
        "http:GET:/cart|http_call|service:frontend",
        "http:POST:/cart|http_call|service:frontend",
        "http:ANY:/_healthz|http_call|service:frontend",
        "http:GET:/api/products|http_call|service:frontend",
        "service:loadgen|http_call|http:GET:/",
        "service:loadgen|http_call|http:POST:/cart",
        "service:cartsvc|queries|db:redis",
      ]),
    );
    expect(g.nodesById["http:POST:/cart"].service).toBe("frontend");
  });

  it("self-calls (test/demo clients) are demoted; gRPC health checks are telemetry", () => {
    for (const id of ["service:currencysvc|rpc_call|grpc:shop.Currency/Convert", "service:emailsvc|rpc_call|grpc:shop.Email/SendConfirmation"]) {
      expect(g.edgesById[id], id).toMatchObject({ confidence: "inferred", ambiguityReason: expect.stringMatching(/serves itself/) });
    }
    expect(g.edgesById["service:checkoutsvc|rpc_call|grpc:shop.Email/SendConfirmation"].confidence).toBe("exact");
    expect(g.nodesById["grpc:grpc.health.v1.Health/Check"].layer).toBe("telemetry");
    expect(edges.filter((e) => e.source === "grpc:grpc.health.v1.Health/Check").every((e) => e.layer === "telemetry")).toBe(true);
  });

  it("an env table name with only placeholders is a dynamic edge, never a fake table", () => {
    const e = g.edgesById["service:catalogsvc|reads_from|db:sql:<dynamic>"];
    expect(e).toMatchObject({ confidence: "dynamic", rule: "go/pgx-read" });
    expect(e.ambiguityReason).toMatch(/TABLE_NAME/);
    expect(Object.keys(g.nodesById).filter((id) => /table_name_val/i.test(id))).toEqual([]);
  });
});
