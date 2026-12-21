import { describe, expect, it } from "vitest";
import { tsKafkaExtractor } from "../src/extractors/ts-kafka.js";
import { makeCtx } from "./helpers.js";

async function run(files: Record<string, string>) {
  const { ctx } = makeCtx({ "p/package.json": '{"name":"p"}', ...files });
  return tsKafkaExtractor.extract(ctx);
}
const find = (r: Awaited<ReturnType<typeof run>>, id: string) => r.edges.find((e) => e.id === id)!;

describe("ts-kafka", () => {
  it("literal topics are exact; subscribe edges point topic -> service", async () => {
    const r = await run({
      "p/a.ts": `producer.send({ topic: "t.one", messages: [] });\nawait consumer.subscribe({ topic: "t.two" });\nawait consumer.subscribe({ topics: ["t.three", "t.four"] });`,
    });
    const pub = find(r, "service:p|publishes|kafka:t.one");
    expect(pub.confidence).toBe("exact");
    expect(pub.locations[0]).toMatchObject({ file: "p/a.ts", line: 1, column: 1 });
    expect(find(r, "kafka:t.two|consumes|service:p").confidence).toBe("exact");
    expect(find(r, "kafka:t.four|consumes|service:p")).toBeTruthy();
  });

  it("resolves module const, object property const, enum, and shorthand", async () => {
    const r = await run({
      "p/a.ts": `const T = "a.b";\nconst CFG = { topics: { x: "c.d" } } as const;\nenum E { Z = "e.f" }\nconst topic = "g.h";\n` +
        `producer.send({ topic: T, messages: [] });\nproducer.send({ topic: CFG.topics.x, messages: [] });\nproducer.send({ topic: E.Z, messages: [] });\nproducer.send({ topic, messages: [] });`,
    });
    for (const t of ["a.b", "c.d", "e.f", "g.h"]) {
      const e = find(r, `service:p|publishes|kafka:${t}`);
      expect(e.confidence).toBe("inferred");
      expect(e.ambiguityReason).toBeTruthy();
    }
    expect(r.unresolved).toHaveLength(0);
  });

  it("resolves process.env via nearest .env then .env.example, walking up", async () => {
    const r = await run({
      "p/.env.example": "ORDERS_TOPIC=from.example\nOTHER=zzz\n",
      "p/sub/.env": "ORDERS_TOPIC=from.dotenv # comment\n",
      "p/sub/a.ts": `producer.send({ topic: process.env.ORDERS_TOPIC, messages: [] });\nproducer.send({ topic: process.env.OTHER, messages: [] });`,
    });
    expect(find(r, "service:p|publishes|kafka:from.dotenv").ambiguityReason).toMatch(/ORDERS_TOPIC.*\.env/);
    expect(find(r, "service:p|publishes|kafka:zzz")).toBeTruthy();
  });

  it("unresolved topics become kafka:<dynamic> and are counted", async () => {
    const r = await run({ "p/a.ts": `producer.send({ topic: process.env.MISSING, messages: [] });\nconsumer.subscribe({ topic: /orders\\..*/ });\nfunction f(t: string) { producer.send({ topic: t, messages: [] }); }` });
    expect(r.unresolved).toHaveLength(3);
    expect(find(r, "service:p|publishes|kafka:<dynamic>").confidence).toBe("dynamic");
    expect(find(r, "kafka:<dynamic>|consumes|service:p").ambiguityReason).toMatch(/not statically resolvable/);
  });
});
