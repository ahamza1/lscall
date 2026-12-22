import { describe, expect, it } from "vitest";
import { stitch } from "../src/stitcher/stitch.js";
import { httpId, kafkaId, normalizePath } from "../src/core/canonical.js";
import type { CallEdge, CallNode } from "../src/core/types.js";
import type { ExtractResult } from "../src/extractors/types.js";

const loc = (file: string, line: number) => ({ repo: "r", file, line, column: 1 });
const opts = { generatedAt: "1970-01-01T00:00:00.000Z", toolVersion: "t" };

describe("canonical ids", () => {
  it("normalizes paths", () => {
    expect(normalizePath("https://x.io/users/:id/?a=1")).toBe("/users/{id}");
    expect(normalizePath("/a/${userId}/b/")).toBe("/a/{userId}/b");
    expect(httpId("post", "checkout")).toBe("http:POST:/checkout");
    expect(kafkaId("orders.created")).toBe("kafka:orders.created");
  });
});

describe("stitch", () => {
  const a: ExtractResult = {
    filesScanned: 2, unresolved: [],
    nodes: [{ id: "n1", kind: "route", label: "n1", service: "s", confidence: "dynamic", locations: [loc("a.ts", 3)] }],
    edges: [{ id: "n1|http_call|n2", source: "n1", target: "n2", kind: "http_call", confidence: "dynamic", ambiguityReason: "dyn", locations: [loc("a.ts", 3)] }],
  };
  const b: ExtractResult = {
    filesScanned: 1, unresolved: [],
    nodes: [{ id: "n1", kind: "route", label: "n1", service: "s", confidence: "exact", locations: [loc("b.yaml", 9)] }],
    edges: [{ id: "n1|http_call|n2", source: "n1", target: "n2", kind: "http_call", confidence: "exact", locations: [loc("b.yaml", 9)] }],
  };
  it("upgrades confidence and keeps all citations", () => {
    const g = stitch([a, b], opts);
    expect(g.nodesById.n1.confidence).toBe("exact");
    expect(g.nodesById.n1.locations).toHaveLength(2);
    expect(g.edgesById["n1|http_call|n2"].locations).toHaveLength(2);
    expect(g.nodesById.n2.service).toBe("unknown"); // placeholder, edge not dropped
    expect(g.outgoingById.n1).toEqual(["n1|http_call|n2"]);
  });
  it("is order independent (same digest)", () => {
    expect(stitch([a, b], opts).meta.contentDigest).toBe(stitch([b, a], opts).meta.contentDigest);
  });
});

describe("route parameter-shape resolution", () => {
  const route = (id: string, service: string) => ({ id, kind: "route" as const, label: id, service, confidence: "exact" as const, locations: [loc("x.go", 1)] });
  const call = (src: string, tgt: string) => ({ id: `${src}|http_call|${tgt}`, source: src, target: tgt, kind: "http_call" as const, confidence: "exact" as const, locations: [loc("c.py", 2)] });
  const svc = (id: string) => ({ id, kind: "service" as const, label: id, service: id.slice(8), confidence: "exact" as const, locations: [] });

  it("merges an unowned route into the single defined route with the same shape", () => {
    const g = stitch(
      [{ filesScanned: 1, unresolved: [], nodes: [svc("service:web"), svc("service:load"), route("http:GET:/product/{id}", "web"), route("http:GET:/product/{param}", "unknown")], edges: [call("service:load", "http:GET:/product/{param}")] }],
      opts,
    );
    expect(g.nodesById["http:GET:/product/{param}"]).toBeUndefined();
    const e = g.edgesById["service:load|http_call|http:GET:/product/{id}"];
    expect(e.confidence).toBe("inferred");
    expect(e.ambiguityReason).toContain("parameter names differ");
  });

  it("leaves ambiguous shapes unresolved", () => {
    const g = stitch(
      [{ filesScanned: 1, unresolved: [], nodes: [svc("service:load"), route("http:GET:/p/{id}", "a"), route("http:GET:/p/{slug}", "b"), route("http:GET:/p/{x}", "unknown")], edges: [call("service:load", "http:GET:/p/{x}")] }],
      opts,
    );
    expect(g.nodesById["http:GET:/p/{x}"]).toBeDefined();
  });
});

describe("shared route ownership", () => {
  const route = (service: string, file = "main.go") => ({ id: "http:GET:/", kind: "route" as const, label: "GET /", service, confidence: "exact" as const, locations: [loc(file, 1)] });
  const owner = (service: string) => ({ id: `http:GET:/|http_call|service:${service}`, source: "http:GET:/", target: `service:${service}`, kind: "http_call" as const, confidence: "exact" as const, locations: [loc("main.go", 1)] });
  const svc = (name: string) => ({ id: `service:${name}`, kind: "service" as const, label: name, service: name, confidence: "exact" as const, locations: [] });

  it("scopes each code-backed definition to its service and leaves client calls unattributed", () => {
    const client = { id: "service:load|http_call|http:GET:/", source: "service:load", target: "http:GET:/", kind: "http_call" as const, confidence: "exact" as const, locations: [loc("l.py", 1)] };
    const g = stitch(
      [{ filesScanned: 1, unresolved: [], nodes: [svc("a"), svc("b"), svc("load"), route("a"), route("b"), { ...route("unknown"), locations: [] }], edges: [owner("a"), owner("b"), client] }],
      opts,
    );
    expect(g.nodesById["http:GET:/#a"].service).toBe("a");
    expect(g.nodesById["http:GET:/#b"].service).toBe("b");
    expect(g.edgesById["http:GET:/#a|http_call|service:a"]).toBeDefined();
    expect(g.nodesById["http:GET:/"].service).toBe("unknown");
    expect(g.edgesById["service:load|http_call|http:GET:/"].ambiguityReason).toContain("defined by a, b");
  });

  it("does not treat an OpenAPI contract plus its implementation as a collision", () => {
    const g = stitch([{ filesScanned: 1, unresolved: [], nodes: [svc("a"), route("a"), route("gw", "openapi.yaml")], edges: [owner("a")] }], opts);
    expect(g.nodesById["http:GET:/"]).toBeDefined();
    expect(g.nodesById["http:GET:/#a"]).toBeUndefined();
  });
});

describe("catch-all routes and client calls", () => {
  const loc = (file: string) => ({ repo: "r", file, line: 1, column: 1 });
  const run = (file: string) => {
    const def: CallNode = { id: "http:ANY:/{wildcard}", kind: "route", label: "ANY /{wildcard}", service: "gw", confidence: "exact", locations: [loc(file)] };
    const call: CallNode = { id: "http:GET:/{param}", kind: "route", label: "GET /{param}", service: "unknown", confidence: "inferred", locations: [] };
    const e: CallEdge = { id: "service:web|http_call|http:GET:/{param}", source: "service:web", target: "http:GET:/{param}", kind: "http_call", confidence: "inferred", locations: [loc("a.ts")] };
    const g = stitch([{ nodes: [def, call], edges: [e], filesScanned: 1, unresolved: [] }], { generatedAt: "x", toolVersion: "t" });
    return Object.values(g.edgesById)[0].target;
  };
  it("a manifest prefix does not absorb a client call; a catch-all in code does", () => {
    expect(run("k8s/ingress.yaml")).toBe("http:GET:/{param}");
    expect(run("src/server.ts")).toBe("http:ANY:/{wildcard}");
  });
});
