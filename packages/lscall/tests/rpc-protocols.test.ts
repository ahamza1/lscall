import { describe, expect, it } from "vitest";
import { runEndpoints } from "../src/cli/query.js";
import { grpcId, mcpId, trpcId } from "../src/core/canonical.js";
import { projectOverview } from "../src/core/overview.js";
import type { CallEdge, CallNode } from "../src/core/types.js";
import { stitch } from "../src/stitcher/stitch.js";

const loc = (file: string) => ({ repo: "r", file, line: 1, column: 1 });
const rpc = (id: string, service: string): CallNode => ({ id, kind: "rpc", label: id.slice(id.indexOf(":") + 1), service, confidence: "exact", locations: [loc(`${service}.ts`)] });
const edge = (source: string, target: string): CallEdge => ({ id: `${source}|rpc_call|${target}`, source, target, kind: "rpc_call", confidence: "exact", locations: [loc("e.ts")] });
const svc = (s: string): CallNode => ({ id: `service:${s}`, kind: "service", label: s, service: s, confidence: "exact", locations: [] });
const graphOf = (nodes: CallNode[], edges: CallEdge[]) => stitch([{ nodes, edges, filesScanned: 1, unresolved: [] }], { generatedAt: "x", toolVersion: "t" });

describe("rpc protocols", () => {
  it("endpoints and overview tell gRPC, tRPC and MCP apart", () => {
    const ids = [grpcId("shop.Cart", "Add"), trpcId("orders.byId"), mcpId("orders", "get_order")];
    const g = graphOf([svc("a"), ...ids.map((i) => rpc(i, "a"))], ids.map((i) => edge(i, "service:a")));
    const { report } = runEndpoints(g, {});
    expect(report.rows.map((r) => [r.type, r.label, r.owner])).toEqual([["grpc", "Add", "a"], ["trpc", "orders.byId", "a"], ["mcp", "get_order", "a"]]);
    expect(report.counts).toEqual({ http: 0, grpc: 1, graphql: 0, topic: 0, trpc: 1, mcp: 1 });
    expect(runEndpoints(g, { kind: "trpc" }).report.total).toBe(1);
    expect(projectOverview(g, { hiddenLayers: [], dimmedLayers: [], filters: {} } as never).nodes.find((n) => n.label === "a")!.ports).toEqual({ grpc: 1, http: 0, graphql: 0, handlers: 0, db: 0, trpc: 1, mcp: 1 });
  });

  it("the same tRPC path in two services stays two nodes and the caller is inferred", () => {
    const id = trpcId("health");
    const g = graphOf([svc("a"), svc("b"), svc("web"), rpc(id, "a"), rpc(id, "b"), rpc(id, "unknown")], [edge(id, "service:a"), edge(id, "service:b"), edge("service:web", id)]);
    expect(Object.keys(g.nodesById).filter((k) => k.startsWith("trpc:"))).toEqual(["trpc:health", "trpc:health#a", "trpc:health#b"]);
    expect(g.edgesById[`service:web|rpc_call|${id}`]).toMatchObject({ confidence: "inferred", ambiguityReason: expect.stringContaining("defined by a, b") });
  });
});
