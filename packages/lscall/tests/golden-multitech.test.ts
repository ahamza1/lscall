import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { runScan, type ScanOptions } from "../src/cli/scan.js";
import { builtinRulesDir, loadRulePacks } from "../src/rules/loader.js";
import { computeDigest } from "../src/stitcher/stitch.js";

const FIXTURE = resolve(import.meta.dirname, "../fixtures/multi-tech-monorepo");
const SNAPSHOT = resolve(import.meta.dirname, "__snapshots__/multi-tech-monorepo.graph.json");

async function scan(opts: ScanOptions = {}) {
  process.env.SOURCE_DATE_EPOCH = "0";
  const cwd = mkdtempSync(join(tmpdir(), "lscall-mt-")); // not a git repo => no commitSha, no .lscallrc.json
  const r = await runScan([FIXTURE], join(cwd, "out/graph.json"), cwd, opts);
  return { ...r, text: readFileSync(r.outPath, "utf8") };
}

describe("multi-tech-monorepo golden (M6)", () => {
  it("built-in rule packs validate with zero schema errors", () => {
    const { packs, errors } = loadRulePacks({ includeBuiltin: true });
    expect(errors).toEqual([]);
    expect(packs.map((p) => p.pack)).toEqual(["cloud-telemetry", "data", "messaging", "saas"]);
    expect(builtinRulesDir()).toMatch(/\/rules\/?$/);
  });

  it("is byte-identical across runs and matches the committed snapshot + digest", async () => {
    const [a, b] = [await scan(), await scan()];
    expect(a.text).toBe(b.text);
    expect(a.text).not.toMatch(/\/Users\/|\/private\/|\/tmp\/|[A-Z]:\\/);
    expect(a.text).toBe(readFileSync(SNAPSHOT, "utf8"));
    expect(a.graph.meta.contentDigest).toBe(computeDigest(a.graph));
    expect(a.graph.meta.schemaVersion).toBe(2);
  });

  it("covers every Phase 2 integration with the expected confidence, layer and evidence", async () => {
    const { graph } = await scan();
    const edge = (id: string) => {
      const e = graph.edgesById[id];
      expect(e, id).toBeDefined();
      return e;
    };
    // rule packs
    expect(edge("service:orders-api|http_call|saas:stripe")).toMatchObject({ confidence: "exact", layer: "saas", rule: "saas/stripe-api" });
    expect(edge("service:orders-api|queries|db:redis").layer).toBe("data");
    expect(edge("service:orders-api|reads_from|db:prisma:order").count).toBe(2);
    expect(edge("service:orders-api|writes_to|db:prisma:orderitem").confidence).toBe("exact");
    expect(edge("service:orders-api|publishes|queue:bullmq:emails").layer).toBe("messaging");
    expect(edge("queue:bullmq:emails|consumes|service:notifications-worker").confidence).toBe("exact");
    expect(edge("service:files-svc|queries|db:sql:invoices").confidence).toBe("exact");
    expect(edge("service:orders-api|uses|telemetry:sentry").layer).toBe("telemetry");
    expect(edge("service:files-svc|uses|telemetry:datadog").layer).toBe("telemetry");
    // config & IaC resolver: env => inferred, terraform/k8s => exact, all with evidence
    expect(edge("service:files-svc|writes_to|cloud:s3:acme-invoices")).toMatchObject({ confidence: "exact", resolvedFrom: undefined });
    expect(edge("service:files-svc|reads_from|cloud:s3:acme-uploads-dev")).toMatchObject({ confidence: "inferred", resolvedFrom: ["packages/files-svc/.env.example:2"] });
    expect(edge("service:files-svc|writes_to|cloud:s3:acme-reports-prod")).toMatchObject({ confidence: "exact", resolvedFrom: ["infra/terraform/main.tf:3"] });
    expect(edge("service:files-svc|uses|cloud:secretsmanager:prod/files-svc/signing-key")).toMatchObject({
      confidence: "exact",
      layer: "telemetry",
      resolvedFrom: ["deploy/k8s/files-svc-configmap.yaml:6"],
    });
    expect(edge("service:notifications-worker|http_call|http:GET:/orders/summary")).toMatchObject({ confidence: "inferred", resolvedFrom: ["docker-compose.yml:12"] });
    // contracts
    edge("graphql:Query.product|http_call|service:catalog-graphql");
    edge("service:web|http_call|graphql:Query.product");
    edge("grpc:acme.inventory.v1.InventoryService/GetStock|rpc_call|service:inventory-svc");
    expect(edge("service:orders-api|publishes|kafka:orders.created").count).toBe(2); // kafkajs + asyncapi
    expect(graph.nodesById["db:prisma:orderitem"]).toMatchObject({ kind: "table", layer: "data", service: "orders-api" });
    // ambiguity preserved, never dropped
    const dyn = edge("service:orders-api|http_call|http:ANY:<dynamic>");
    expect(dyn.confidence).toBe("dynamic");
    expect(dyn.ambiguityReason).toContain("unresolved env var: STRIPE_WEBHOOK_URL");
    expect(graph.meta.coverage.unresolvedCount).toBe(1);
    // every node and edge carries a layer
    for (const n of Object.values(graph.nodesById)) expect(n.layer, n.id).toBeDefined();
    for (const e of Object.values(graph.edgesById)) expect(e.layer, e.id).toBeDefined();
  });

  it("--exclude-layers telemetry drops telemetry nodes and their edges deterministically", async () => {
    const { graph } = await scan({ excludeLayers: ["telemetry"] });
    expect(Object.values(graph.nodesById).some((n) => n.layer === "telemetry")).toBe(false);
    expect(Object.values(graph.edgesById).some((e) => e.layer === "telemetry")).toBe(false);
    expect(Object.keys(graph.nodesById)).toHaveLength(26);
    expect(graph.meta.contentDigest).toBe(computeDigest(graph));
    await expect(scan({ excludeLayers: ["bogus"] })).rejects.toThrow(/unknown layer "bogus"/);
  });

  it("--no-builtin-rules leaves only extractor output (no saas/cloud/telemetry nodes)", async () => {
    const { graph } = await scan({ builtinRules: false });
    expect(Object.keys(graph.nodesById).filter((id) => /^(saas|cloud|telemetry):/.test(id))).toEqual([]);
  });
});
