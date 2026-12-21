import { describe, expect, it } from "vitest";
import { protoExtractor } from "../src/extractors/proto.js";
import { makeCtx } from "./helpers.js";

const PROTO = `syntax = "proto3";
// service Fake { rpc Nope (A) returns (B); }
package acme.billing.v1;

import "google/api/annotations.proto";

/* block
   comment */
service Billing {
  option (foo) = { bar: "service Hidden {" };
  rpc Charge (ChargeRequest) returns (ChargeResponse) {
    option (google.api.http) = { post: "/v1/charge" body: "*" };
  }
  rpc StreamInvoices (stream Req) returns (stream Res);
}

message ChargeRequest { message Nested { string id = 1; } Nested n = 1; }
`;

describe("proto extractor", () => {
  it("emits rpc nodes owned by the service with route-style edges", async () => {
    const { ctx } = makeCtx({ "billing/package.json": '{"name":"billing"}', "billing/proto/billing.proto": PROTO });
    const r = await protoExtractor.extract(ctx);
    const rpcs = r.nodes.filter((n) => n.kind === "rpc");
    expect(rpcs.map((n) => n.id)).toEqual(["grpc:acme.billing.v1.Billing/Charge", "grpc:acme.billing.v1.Billing/StreamInvoices"]);
    expect(rpcs[0]).toMatchObject({ service: "billing", layer: "domain", confidence: "exact" });
    expect(rpcs[0].locations[0]).toMatchObject({ file: "billing/proto/billing.proto", line: 11, column: 7 });
    expect(r.edges.map((e) => e.id)).toEqual([
      "grpc:acme.billing.v1.Billing/Charge|rpc_call|service:billing",
      "grpc:acme.billing.v1.Billing/StreamInvoices|rpc_call|service:billing",
    ]);
    expect(r.edges.every((e) => e.layer === "domain")).toBe(true);
  });

  it("links @grpc/grpc-js clients to known rpcs (inferred)", async () => {
    const { ctx } = makeCtx({
      "billing/package.json": '{"name":"billing"}',
      "billing/billing.proto": PROTO,
      "web/package.json": '{"name":"web"}',
      "web/client.ts": `import * as grpc from "@grpc/grpc-js";
const pkg: any = load();
const client = new pkg.acme.billing.v1.Billing("billing:50051", grpc.credentials.createInsecure());
client.charge({}, () => {});
client.StreamInvoices({});
client.unknownMethod();
`,
    });
    const r = await protoExtractor.extract(ctx);
    const client = r.edges.filter((e) => e.source === "service:web");
    expect(client.map((e) => e.target)).toEqual(["grpc:acme.billing.v1.Billing/Charge", "grpc:acme.billing.v1.Billing/StreamInvoices"]);
    expect(client.every((e) => e.confidence === "inferred" && e.kind === "rpc_call")).toBe(true);
    // client-side node merges into the owner's exact node
    expect(r.nodes.find((n) => n.id === "grpc:acme.billing.v1.Billing/Charge")).toMatchObject({ service: "billing", confidence: "exact" });
  });

  it("is deterministic and tolerates malformed files", async () => {
    const { ctx } = makeCtx({ "x/a.proto": "package p;\nservice S {\n rpc (A) returns (B);\n rpc Ok (A) returns (B)\n", "x/b.proto": "}}}{{" });
    const a = await protoExtractor.extract(ctx);
    expect(a).toEqual(await protoExtractor.extract(ctx));
    expect(a.nodes.filter((n) => n.kind === "rpc").map((n) => n.id)).toEqual(["grpc:p.S/Ok"]);
    expect(a.unresolved.length).toBeGreaterThan(0);
  });
});

describe("proto extractor: @grpc/grpc-js servers", () => {
  it("server.addService(<pkg>.X.service, {impl}) -> code-backed rpc ownership for implemented rpcs", async () => {
    const { ctx } = makeCtx({
      "protos/package.json": '{"name":"protos"}',
      "protos/billing.proto": PROTO,
      "billing/package.json": '{"name":"billing"}',
      "billing/server.js": [
        'const grpc = require("@grpc/grpc-js");',
        "const server = new grpc.Server();",
        "function charge(call, cb) {}",
        "server.addService(billingProto.acme.billing.v1.Billing.service, { charge });",
      ].join("\n"),
    });
    const r = await protoExtractor.extract(ctx);
    const owned = r.edges.filter((e) => e.target === "service:billing").map((e) => `${e.id}@${e.locations[0].file}:${e.locations[0].line}`);
    expect(owned).toEqual(["grpc:acme.billing.v1.Billing/Charge|rpc_call|service:billing@billing/server.js:4"]);
  });
});
