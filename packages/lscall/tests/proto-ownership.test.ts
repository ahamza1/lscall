import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runScan } from "../src/cli/scan.js";
import type { CallGraph } from "../src/core/types.js";
import { makeCtx } from "./helpers.js";

const PROTO = 'syntax = "proto3";\npackage shop;\nservice Cart { rpc Get (A) returns (B) {} }\nservice Ads { rpc List (A) returns (B) {} }\n';

async function scan(files: Record<string, string>): Promise<CallGraph> {
  const { dir } = makeCtx(files);
  const { graph } = await runScan([dir], join(dir, ".lscall/graph.json"), dir);
  return graph;
}
const owners = (g: CallGraph, rpc: string) =>
  Object.values(g.edgesById)
    .filter((e) => e.source === rpc && e.kind === "rpc_call")
    .map((e) => e.target)
    .sort();

describe("proto ownership reconciliation", () => {
  it("a code-level server beats every vendored .proto copy", async () => {
    const g = await scan({
      "protos/shop.proto": PROTO, // proto-only directory, no code
      "cart/cart.csproj": "<Project />",
      "cart/shop.proto": PROTO,
      "cart/CartService.cs": "class CartService : Shop.Cart.CartBase { public override Task<B> Get(A a, ServerCallContext c) { return null; } }\n",
      "payments/package.json": '{"name":"payments"}',
      "payments/shop.proto": PROTO, // vendored copy, never used for Cart
      "payments/index.js": "module.exports = 1;\n",
    });
    expect(owners(g, "grpc:shop.Cart/Get")).toEqual(["service:cart"]);
    expect(g.nodesById["grpc:shop.Cart/Get"]).toMatchObject({ service: "cart", confidence: "exact" });
  });

  it("several .proto copies and no implementation -> no owner, dynamic node with an ambiguity reason", async () => {
    const g = await scan({
      "a/package.json": '{"name":"a"}',
      "a/shop.proto": PROTO,
      "a/index.js": "1;\n",
      "b/package.json": '{"name":"b"}',
      "b/shop.proto": PROTO,
      "b/index.js": "1;\n",
    });
    expect(owners(g, "grpc:shop.Ads/List")).toEqual([]);
    expect(g.nodesById["grpc:shop.Ads/List"]).toMatchObject({ service: "unknown", confidence: "dynamic" });
    expect(g.nodesById["grpc:shop.Ads/List"].locations.map((l) => l.file)).toEqual(["a/shop.proto", "b/shop.proto"]);
    expect(g.meta.coverage.unresolvedCount).toBeGreaterThan(0);
  });

  it("a single .proto inside a service with code keeps the Phase 2 ownership", async () => {
    const g = await scan({ "a/package.json": '{"name":"a"}', "a/shop.proto": PROTO, "a/index.js": "1;\n" });
    expect(owners(g, "grpc:shop.Ads/List")).toEqual(["service:a"]);
  });

  it("a code-less proto folder loses to a service's copy; alone it keeps ownership (Phase 2)", async () => {
    const shared = { "protos/package.json": '{"name":"protos"}', "protos/shop.proto": PROTO };
    const g = await scan({ ...shared, "a/package.json": '{"name":"a"}', "a/shop.proto": PROTO, "a/index.js": "1;\n" });
    expect(owners(g, "grpc:shop.Ads/List")).toEqual(["service:a"]);
    expect(g.nodesById["service:protos"]).toBeUndefined();
    expect(owners(await scan(shared), "grpc:shop.Ads/List")).toEqual(["service:protos"]);
  });
});

describe("gRPC boilerplate classification", () => {
  const HEALTH = 'syntax = "proto3";\npackage grpc.health.v1;\nservice Health { rpc Check (A) returns (B); }\n';
  it("a service calling an rpc it serves (test/demo client) is demoted to inferred with a reason", async () => {
    const g = await scan({
      "protos/shop.proto": PROTO,
      "ads/requirements.txt": "grpcio\n",
      "ads/server.py": "import shop_pb2_grpc\nclass A(shop_pb2_grpc.AdsServicer):\n    def List(self, r, c): ...\n",
      "ads/client.py": "import shop_pb2_grpc\nstub = shop_pb2_grpc.AdsStub(ch)\nstub.List(None)\n",
      "web/requirements.txt": "grpcio\n",
      "web/app.py": "import shop_pb2_grpc\nstub = shop_pb2_grpc.AdsStub(ch)\nstub.List(None)\n",
    });
    const self = g.edgesById["service:ads|rpc_call|grpc:shop.Ads/List"];
    expect(self).toMatchObject({ confidence: "inferred" });
    expect(self.ambiguityReason).toMatch(/serves itself/);
    expect(g.edgesById["service:web|rpc_call|grpc:shop.Ads/List"]).toMatchObject({ confidence: "exact" });
  });
  it("grpc.health.v1 rpcs and their edges are in the telemetry layer (hidden by default)", async () => {
    const g = await scan({
      "protos/health.proto": HEALTH,
      "a/requirements.txt": "grpcio\n",
      "a/server.py": "from grpc_health.v1 import health_pb2_grpc\nhealth_pb2_grpc.add_HealthServicer_to_server(s, server)\n",
    });
    expect(g.nodesById["grpc:grpc.health.v1.Health/Check"].layer).toBe("telemetry");
    expect(g.edgesById["grpc:grpc.health.v1.Health/Check|rpc_call|service:a"].layer).toBe("telemetry");
    expect(g.nodesById["service:a"].layer).toBe("domain");
  });
});
