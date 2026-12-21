import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { runScan } from "../src/cli/scan.js";

const FIXTURE = resolve(import.meta.dirname, "../fixtures/sample-monorepo");
const SNAPSHOT = resolve(import.meta.dirname, "__snapshots__/sample-monorepo.graph.json");

function scan() {
  process.env.SOURCE_DATE_EPOCH = "0";
  const cwd = mkdtempSync(join(tmpdir(), "lscall-golden-")); // not a git repo => no commitSha
  return runScan([FIXTURE], join(cwd, "out/graph.json"), cwd).then((r) => ({ ...r, text: readFileSync(r.outPath, "utf8") }));
}

describe("sample-monorepo golden", () => {
  it("is byte-identical across runs", async () => {
    const [a, b] = [await scan(), await scan()];
    expect(a.text).toBe(b.text);
  });

  it("connects web-app -> POST /checkout -> checkout-svc -> kafka:orders.created -> billing-svc", async () => {
    const { graph } = await scan();
    const has = (id: string) => expect(graph.edgesById[id], id).toBeDefined();
    has("service:web-app|http_call|http:POST:/checkout");
    has("http:POST:/checkout|http_call|service:checkout-svc");
    has("service:checkout-svc|publishes|kafka:orders.created");
    has("kafka:orders.created|consumes|service:billing-svc");
    expect(graph.nodesById["http:POST:/checkout"].service).toBe("api-gateway");
    expect(graph.nodesById["http:POST:/checkout"].locations.map((l) => l.file)).toContain("packages/api-gateway/openapi.yaml");
    expect(graph.meta.coverage.unresolvedCount).toBe(1);
  });

  it("matches the committed snapshot and has no absolute paths", async () => {
    const { text } = await scan();
    expect(text).not.toMatch(/\/Users\/|\/private\/|\/tmp\/|[A-Z]:\\/);
    expect(text).toBe(readFileSync(SNAPSHOT, "utf8"));
  });
});
