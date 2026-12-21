import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Command } from "commander";
import { loadGraph } from "../src/cli/commands-extra.js";
import { runEndpoints, runFocus, registerQuery, type FocusReport, type OverviewReport } from "../src/cli/query.js";

const SNAP = resolve(import.meta.dirname, "__snapshots__");
const estate = () => loadGraph(resolve(SNAP, "polyglot-estate/federated.json"));
const shop = () => loadGraph(resolve(SNAP, "grpc-shop.graph.json"));

function focus(target: string | undefined, opts: Parameters<typeof runFocus>[1] = {}) {
  const r = runFocus(estate(), { ...opts, target });
  if (!r.ok) throw new Error(r.text);
  return r;
}

describe("lscall focus", () => {
  it("lists the overview when no target is given", () => {
    const r = focus(undefined);
    const rep = r.report as OverviewReport;
    expect(rep.schema).toBe("lscall.focus/1");
    expect(rep.mode).toBe("overview");
    expect(rep.defaultFocus).toBe("service:py-orders");
    expect(rep.nodes.map((n) => n.id)).toContain("service:go-billing");
    expect(rep.nodes.every((n) => n.layer !== "telemetry")).toBe(true);
    expect(r.text).toContain("Try: lscall focus py-orders");
  });

  it("shows callers, callees, evidence and ambiguity for a service", () => {
    const rep = focus("py-orders").report as FocusReport;
    expect(rep.focus.id).toBe("service:py-orders");
    expect(rep.callers.map((c) => c.label)).toEqual(["ts-web"]);
    const callees = rep.callees.map((c) => c.label);
    expect(callees).toEqual(expect.arrayContaining(["go-billing", "SQL orders", "orders.created", "Stripe API"]));
    const billing = rep.callees.find((c) => c.label === "go-billing")!;
    expect(billing.hop).toBe(1);
    expect(billing.links[0].ops).toEqual(["POST /billing/charges"]);
    expect(billing.links[0].confidence).toBe("inferred");
    expect(billing.links[0].ambiguity.join(" ")).toContain("BILLING_URL");
    expect(billing.links[0].evidence[0]).toMatchObject({ repo: "py-orders", file: "app/billing.py", line: 8 });
    expect(rep.truncated).toEqual({ callers: 0, callees: 0 });
  });

  it("accepts a service name, a service: id, a member node id and a unique substring", () => {
    for (const t of ["py-orders", "service:py-orders", "http:POST:/orders", "py-ord"]) {
      expect((focus(t).report as FocusReport).focus.id).toBe("service:py-orders");
    }
  });

  it("honours --depth", () => {
    const d1 = focus("py-orders", { depth: 1 }).report as FocusReport;
    const d2 = focus("py-orders", { depth: 2 }).report as FocusReport;
    expect(d1.callees.every((c) => c.hop === 1)).toBe(true);
    expect(d2.callees.some((c) => c.hop === 2)).toBe(true);
    expect(d1.callees.length).toBeLessThan(d2.callees.length);
  });

  it("reports truncation instead of dropping silently", () => {
    const all = focus("py-orders").report as FocusReport;
    const cut = focus("py-orders", { limit: 2 }).report as FocusReport;
    expect(cut.callees).toHaveLength(2);
    expect(cut.truncated.callees).toBe(all.callees.length - 2);
    expect(focus("py-orders", { limit: 2 }).text).toContain("more (raise --limit)");
  });

  it("adds the blast radius with --impact", () => {
    const rep = focus("py-orders", { impact: true }).report as FocusReport;
    expect(rep.impact?.direct).toEqual(["java-notify", "ts-web"]);
    expect(rep.impact?.indirect).toEqual([{ service: "dotnet-ledger", via: ["java-notify"] }]);
    expect(focus("py-orders").report).not.toHaveProperty("impact");
  });

  it("returns candidates for ambiguous and unknown targets", () => {
    const amb = runFocus(estate(), { target: "o" });
    expect(amb.ok).toBe(false);
    if (!amb.ok) {
      expect(amb.error.error.code).toBe("ambiguous");
      expect(amb.error.error.candidates.length).toBeGreaterThan(1);
    }
    const none = runFocus(estate(), { target: "zzz-nothing" });
    expect(none.ok).toBe(false);
    if (!none.ok) expect(none.error.error.code).toBe("not_found");
  });

  it("is deterministic and matches the committed text output", async () => {
    const a = focus("py-orders", { impact: true });
    const b = focus("py-orders", { impact: true });
    expect(JSON.stringify(a.report)).toBe(JSON.stringify(b.report));
    await expect(a.text).toMatchFileSnapshot("__snapshots__/query/focus-py-orders.txt");
    await expect(focus(undefined).text).toMatchFileSnapshot("__snapshots__/query/focus-overview.txt");
  });
});

describe("lscall endpoints", () => {
  it("lists operations and topics with owners and callers", () => {
    const { report } = runEndpoints(estate(), {});
    expect(report.schema).toBe("lscall.endpoints/1");
    expect(report.counts).toEqual({ http: 7, grpc: 1, graphql: 0, topic: 3 });
    const orders = report.rows.find((r) => r.id === "http:POST:/orders")!;
    expect(orders).toMatchObject({ owner: "py-orders", callers: ["ts-web"], flags: [] });
    const topic = report.rows.find((r) => r.id === "kafka:orders.created")!;
    expect(topic.producers).toEqual(["py-orders"]);
    expect(topic.consumers).toEqual(["go-billing", "java-notify"]);
  });

  it("filters by service, kind, caller and confidence", () => {
    const billing = runEndpoints(estate(), { service: "go-billing" }).report;
    expect(billing.rows.map((r) => r.id)).toEqual([
      "http:GET:/billing/charges/{id}",
      "http:POST:/billing/charges",
      "grpc:billing.Billing/Charge",
      "kafka:orders.created",
      "kafka:payments.settled",
    ]);
    expect(runEndpoints(estate(), { kind: "grpc" }).report.rows.map((r) => r.id)).toEqual(["grpc:billing.Billing/Charge"]);
    expect(runEndpoints(estate(), { calledBy: "ts-web" }).report.rows.map((r) => r.id)).toEqual(["http:GET:/orders/{id}", "http:POST:/orders"]);
    expect(runEndpoints(estate(), { minConfidence: "exact" }).report.total).toBe(11);
  });

  it("finds uncalled operations with --orphans", () => {
    const { report } = runEndpoints(estate(), { orphans: true });
    expect(report.rows.map((r) => r.id)).toEqual(["http:GET:/api/ledger/{id}", "http:GET:/billing/charges/{id}", "http:POST:/ledger/entries"]);
    expect(report.rows.every((r) => r.flags.includes("uncalled"))).toBe(true);
  });

  it("finds calls with no resolved owner with --unowned", () => {
    const { report } = runEndpoints(shop(), { unowned: true });
    expect(report.rows).toHaveLength(1);
    expect(report.rows[0]).toMatchObject({ id: "http:GET:/product/OLJCESPC7Z", owner: null, flags: ["unowned"] });
  });

  it("hides telemetry-layer operations unless asked", () => {
    const hidden = runEndpoints(shop(), { kind: "grpc" }).report;
    const shown = runEndpoints(shop(), { kind: "grpc", hideLayers: "none" }).report;
    expect(hidden.rows.some((r) => r.id.startsWith("grpc:grpc.health"))).toBe(false);
    expect(shown.rows.some((r) => r.id.startsWith("grpc:grpc.health"))).toBe(true);
    expect(shown.total).toBe(hidden.total + 1);
  });

  it("reports truncation and rejects bad option values", () => {
    const cut = runEndpoints(estate(), { limit: 3 }).report;
    expect(cut.rows).toHaveLength(3);
    expect(cut.truncated).toBe(cut.total - 3);
    expect(() => runEndpoints(estate(), { kind: "rest" })).toThrow(/--kind/);
    expect(() => runEndpoints(estate(), { minConfidence: "high" })).toThrow(/--min-confidence/);
    expect(() => runEndpoints(estate(), { hideLayers: "nope" })).toThrow(/unknown layer/);
  });

  it("is deterministic and matches the committed output", async () => {
    const a = runEndpoints(estate(), {});
    const b = runEndpoints(estate(), {});
    expect(JSON.stringify(a.report)).toBe(JSON.stringify(b.report));
    await expect(a.text).toMatchFileSnapshot("__snapshots__/query/endpoints-estate.txt");
    await expect(JSON.stringify(a.report, null, 2) + "\n").toMatchFileSnapshot("__snapshots__/query/endpoints-estate.json");
  });
});

describe("CLI wiring", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    process.exitCode = undefined;
  });

  async function run(args: string[]): Promise<{ out: string; err: string; code: number | undefined }> {
    const out: string[] = [];
    const err: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => void out.push(a.join(" ")));
    vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => void err.push(a.join(" ")));
    const program = new Command().exitOverride();
    registerQuery(program);
    await program.parseAsync(["node", "lscall", ...args]);
    const code = process.exitCode as number | undefined;
    return { out: out.join("\n"), err: err.join("\n"), code };
  }

  const graph = resolve(SNAP, "polyglot-estate/federated.json");

  it("prints JSON for focus --format json", async () => {
    const { out, code } = await run(["focus", "py-orders", "--graph", graph, "--format", "json"]);
    expect(code).toBeUndefined();
    expect(JSON.parse(out).focus.id).toBe("service:py-orders");
  });

  it("exits 2 with candidates for an unknown target, in both formats", async () => {
    const text = await run(["focus", "zzz-nothing", "--graph", graph]);
    expect(text.code).toBe(2);
    expect(text.err).toContain("no service or node matches");
    process.exitCode = undefined;
    const js = await run(["focus", "zzz-nothing", "--graph", graph, "--format", "json"]);
    expect(js.code).toBe(2);
    expect(JSON.parse(js.out).error.code).toBe("not_found");
  });

  it("prints endpoints as JSON", async () => {
    const { out } = await run(["endpoints", "--graph", graph, "--kind", "topic", "--format", "json"]);
    expect(JSON.parse(out).rows.map((r: { id: string }) => r.id)).toEqual(["kafka:orders.created", "kafka:payments.settled", "queue:celery:send_receipt"]);
  });
});
