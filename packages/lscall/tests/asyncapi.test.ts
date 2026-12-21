import { describe, expect, it } from "vitest";
import { asyncapiExtractor } from "../src/extractors/asyncapi.js";
import { makeCtx } from "./helpers.js";

const V2 = `asyncapi: 2.6.0
info: { title: Orders, version: 1.0.0 }
servers:
  prod:
    url: broker:9092
    protocol: kafka
  rabbit:
    url: amqp://x
    protocol: amqp
channels:
  order.created:
    subscribe:
      message: {}
  payment.settled:
    publish:
      message: {}
  jobs:
    servers: [rabbit]
    subscribe: {}
`;

const V3 = {
  asyncapi: "3.0.0",
  servers: { q: { host: "sqs.aws", protocol: "sqs" } },
  channels: { userSignedUp: { address: "user-signedup" }, audit: {} },
  operations: {
    sendSignup: { action: "send", channel: { $ref: "#/channels/userSignedUp" } },
    onAudit: { action: "receive", channel: { $ref: "#/channels/audit" } },
    broken: { action: "send", channel: { $ref: "#/channels/missing" } },
  },
};

describe("asyncapi extractor", () => {
  it("v2: subscribe => publishes, publish => consumes, protocol-based ids", async () => {
    const { ctx } = makeCtx({ "orders/package.json": '{"name":"orders"}', "orders/asyncapi.yaml": V2 });
    const r = await asyncapiExtractor.extract(ctx);
    expect(r.edges.map((e) => e.id)).toEqual([
      "kafka:payment.settled|consumes|service:orders",
      "service:orders|publishes|kafka:order.created",
      "service:orders|publishes|queue:rabbitmq:jobs",
    ]);
    expect(r.edges.every((e) => e.layer === "messaging" && e.confidence === "exact")).toBe(true);
    const ch = r.nodes.find((n) => n.id === "kafka:order.created")!;
    expect(ch).toMatchObject({ kind: "queue", layer: "messaging", label: "order.created" });
    const pub = r.edges.find((e) => e.target === "kafka:order.created")!;
    expect(pub.locations[0]).toMatchObject({ file: "orders/asyncapi.yaml", line: 12, column: 5 });
  });

  it("v3 JSON: operations with $ref channels and address; unresolvable refs reported", async () => {
    const { ctx } = makeCtx({ "users/package.json": '{"name":"users"}', "users/events.json": JSON.stringify(V3, null, 2) });
    const r = await asyncapiExtractor.extract(ctx);
    expect(r.edges.map((e) => e.id)).toEqual(["queue:sqs:audit|consumes|service:users", "service:users|publishes|queue:sqs:user-signedup"]);
    expect(r.unresolved).toHaveLength(1);
    expect(r.unresolved[0].reason).toMatch(/missing/);
  });

  it("defaults to queue:asyncapi, ignores non-asyncapi yaml, is deterministic, tolerates garbage", async () => {
    const { ctx } = makeCtx({
      "a/asyncapi.yml": "asyncapi: 2.0.0\nchannels:\n  ping:\n    publish: {}\n",
      "a/other.yaml": "foo: bar\n",
      "a/bad.yaml": "asyncapi: 2.0.0\nchannels: [\n  : :",
    });
    const r1 = await asyncapiExtractor.extract(ctx);
    const r2 = await asyncapiExtractor.extract(ctx);
    expect(r1).toEqual(r2);
    expect(r1.edges.map((e) => e.id)).toEqual(["queue:asyncapi:ping|consumes|service:a"]);
    expect(r1.unresolved.map((u) => u.file)).toEqual(["a/bad.yaml"]);
  });
});
