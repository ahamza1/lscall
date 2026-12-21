import { describe, expect, it } from "vitest";
import type { OverviewNode } from "../src/core/overview.js";
import { layoutMindmap, MM_LEAF_H } from "../src/exporter/client/mindmap-layout.js";

const node = (id: string, group: string, label = id): OverviewNode =>
  ({ id, label, group, kind: group === "Apps" ? "service" : "datastore", layer: group === "Apps" ? "domain" : "data", members: [id], focusId: id, ports: { grpc: 0, http: 0, graphql: 0, handlers: 0, db: 0 }, selfCalls: 0, selfEdgeIds: [], callers: 0, callees: 0, confidence: "exact", unresolved: false, warnings: 0, warningEdgeIds: [], column: 0 }) as OverviewNode;

const nodes = [node("service:a", "Apps"), node("service:b", "Apps"), node("db:pg:x", "Data"), node("db:pg:y", "Data"), node("saas:stripe", "SaaS")];

describe("layoutMindmap", () => {
  it("is deterministic and puts Apps right, dependencies left", () => {
    const a = layoutMindmap(nodes);
    expect(JSON.stringify(layoutMindmap(nodes))).toBe(JSON.stringify(a));
    expect(a.leaves["service:a"].x).toBeGreaterThan(0);
    expect(a.leaves["db:pg:x"].x + a.leaves["db:pg:x"].w).toBeLessThan(0);
    expect(a.groups.map((g) => g.key)).toEqual(["Apps", "Data", "SaaS"]);
  });

  it("never overlaps cards and centres each side on the project", () => {
    const a = layoutMindmap(nodes);
    const left = Object.entries(a.leaves).filter(([, b]) => b.x < 0).map(([, b]) => b).sort((p, q) => p.y - q.y);
    for (let i = 1; i < left.length; i++) expect(left[i].y).toBeGreaterThanOrEqual(left[i - 1].y + MM_LEAF_H);
    const top = Math.min(...left.map((b) => b.y));
    const bottom = Math.max(...left.map((b) => b.y + b.h));
    expect(Math.abs(top + bottom)).toBeLessThan(1);
  });

  it("a collapsed group keeps its pill and count but drops its cards and branches", () => {
    const a = layoutMindmap(nodes, new Set(["Data"]));
    const g = a.groups.find((x) => x.key === "Data")!;
    expect(g.collapsed).toBe(true);
    expect(g.count).toBe(2);
    expect(a.leaves["db:pg:x"]).toBeUndefined();
    expect(a.links.filter((l) => l.kind === "branch" && l.group === "Data").length).toBe(0);
    expect(a.links.filter((l) => l.kind === "trunk" && l.group === "Data").length).toBe(1);
  });

  it("sizes cards to the longest full name", () => {
    const long = layoutMindmap([node("service:z", "Apps", "a-very-long-service-name-that-must-not-be-truncated")]);
    expect(long.leafW).toBeGreaterThan(layoutMindmap([node("service:z", "Apps", "z")]).leafW);
  });
});
