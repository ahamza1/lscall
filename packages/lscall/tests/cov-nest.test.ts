import { describe, expect, it } from "vitest";
import { tsNestExtractor } from "../src/extractors/ts-nest.js";
import { makeCtx } from "./helpers.js";

async function run(files: Record<string, string>) {
  const { ctx } = makeCtx(files);
  return tsNestExtractor.extract(ctx);
}
type R = Awaited<ReturnType<typeof run>>;
const find = (r: R, id: string) => r.edges.find((e) => e.id === id);
const ids = (r: R) => r.edges.map((e) => e.id).sort();

const MS = `import { Controller, Inject } from "@nestjs/common";\nimport { ClientProxy, ClientKafka, MessagePattern, EventPattern, Transport, ClientsModule, Client } from "@nestjs/microservices";\n`;

describe("ts-nest microservices", () => {
  it("TCP default: object + string patterns stitch on queue:nest ids", async () => {
    const r = await run({
      "math/package.json": '{"name":"math"}',
      "math/main.ts": `import { NestFactory } from "@nestjs/core";\nimport { Transport } from "@nestjs/microservices";\nNestFactory.createMicroservice(AppModule, { transport: Transport.TCP, options: { port: 3001 } });`,
      "math/math.controller.ts": MS + `@Controller()\nexport class MathController {\n  @MessagePattern({ role: "math", cmd: "sum" })\n  sum(data: number[]) { return 1; }\n  @EventPattern("user_created")\n  onUser(d: unknown) {}\n}`,
      "gw/package.json": '{"name":"gw"}',
      "gw/app.module.ts": MS + `@Module({ imports: [ClientsModule.register([{ name: "MATH", transport: Transport.TCP }])] })\nexport class AppModule {}`,
      "gw/app.service.ts": MS + `const CMD = "sum";\nexport class AppService {\n  constructor(@Inject("MATH") private readonly client: ClientProxy) {}\n  a() { return this.client.send({ cmd: CMD, role: "math" }, [1, 2]); }\n  b() { this.client.emit("user_created", {}); }\n}`,
    });
    expect(find(r, "queue:nest:{cmd:sum,role:math}|consumes|service:math")?.confidence).toBe("exact");
    expect(find(r, "queue:nest:user_created|consumes|service:math")?.locations[0]).toMatchObject({ file: "math/math.controller.ts", line: 7 });
    expect(find(r, "service:gw|publishes|queue:nest:{cmd:sum,role:math}")?.confidence).toBe("inferred"); // via const
    expect(find(r, "service:gw|publishes|queue:nest:user_created")?.confidence).toBe("exact");
    expect(r.nodes.find((n) => n.id === "queue:nest:user_created")).toMatchObject({ kind: "queue", layer: "messaging" });
  });

  it("KAFKA transport maps to kafka:<topic> on both sides", async () => {
    const r = await run({
      "orders/package.json": '{"name":"orders"}',
      "orders/main.ts": `import { Transport } from "@nestjs/microservices";\nconst app = await NestFactory.create(AppModule);\napp.connectMicroservice({ transport: Transport.KAFKA, options: { client: { brokers: ["k:9092"] } } });`,
      "orders/c.ts": MS + `export class C {\n  @EventPattern("order.created")\n  h() {}\n}`,
      "api/package.json": '{"name":"api"}',
      "api/m.ts": MS + `ClientsModule.register([{ name: "KAFKA_SVC", transport: Transport.KAFKA, options: { client: { brokers: [] } } }]);`,
      "api/s.ts": MS + `export class S {\n  constructor(@Inject("KAFKA_SVC") private readonly kafka: ClientKafka) {}\n  go() { this.kafka.emit("order.created", { id: 1 }); }\n}`,
    });
    expect(find(r, "kafka:order.created|consumes|service:orders")?.confidence).toBe("exact");
    expect(find(r, "service:api|publishes|kafka:order.created")?.confidence).toBe("exact");
    expect(r.nodes.find((n) => n.id === "kafka:order.created")).toMatchObject({ service: "kafka", groupKey: "kafka" });
  });

  it("RMQ maps to queue:rabbitmq:<options.queue>; REDIS/NATS map per pattern; explicit transport arg wins", async () => {
    const r = await run({
      "w/package.json": '{"name":"w"}',
      "w/main.ts": `import { Transport } from "@nestjs/microservices";\nNestFactory.createMicroservice(AppModule, { transport: Transport.RMQ, options: { urls: [], queue: "jobs_q" } });`,
      "w/c.ts": MS + `export class C {\n  @MessagePattern("do_job")\n  a() {}\n  @EventPattern("ping", Transport.NATS)\n  b() {}\n}`,
      "p/package.json": '{"name":"p"}',
      "p/s.ts": MS + `export class S {\n  @Client({ transport: Transport.RMQ, options: { queue: "jobs_q" } }) rmq: ClientProxy;\n  @Client({ transport: Transport.REDIS, options: { host: "r" } }) redis: ClientProxy;\n  @Client({ transport: Transport.NATS }) nats: ClientProxy;\n  x() { this.rmq.send("do_job", 1); this.redis.emit("cache.flush", 1); this.nats.emit("ping", 1); }\n}`,
    });
    expect(find(r, "queue:rabbitmq:jobs_q|consumes|service:w")?.confidence).toBe("exact");
    expect(find(r, "service:p|publishes|queue:rabbitmq:jobs_q")?.confidence).toBe("exact");
    expect(find(r, "service:p|publishes|queue:redis:cache.flush")).toBeTruthy();
    expect(find(r, "queue:nats:ping|consumes|service:w")).toBeTruthy();
    expect(find(r, "service:p|publishes|queue:nats:ping")).toBeTruthy();
  });

  it("unknown transport falls back to queue:nest (inferred); dynamic patterns go to <dynamic> sink", async () => {
    const r = await run({
      "a/package.json": '{"name":"a"}',
      "a/s.ts": MS + `export class S {\n  constructor(@Inject("NOPE") private c: ClientProxy) {}\n  x(p: string) { this.c.send("known", 1); this.c.send(p, 1); }\n}`,
    });
    const e = find(r, "service:a|publishes|queue:nest:known")!;
    expect(e.confidence).toBe("inferred");
    expect(e.ambiguityReason).toMatch(/no ClientsModule registration/);
    expect(find(r, "service:a|publishes|queue:nest:<dynamic>")?.confidence).toBe("dynamic");
    expect(r.unresolved).toHaveLength(1);
  });

  it("negative: emit/send on non-client members and files without @nestjs/microservices are ignored", async () => {
    const r = await run({
      "a/package.json": '{"name":"a"}',
      "a/x.ts": MS + `export class X {\n  constructor(private readonly events: EventEmitter2) {}\n  y() { this.events.emit("thing", 1); }\n}`,
      "a/y.ts": `export class Y {\n  @MessagePattern("z") h() {}\n  constructor(@Inject("T") private c: ClientProxy) {}\n  q() { this.c.send("z", 1); }\n}`,
    });
    expect(r.edges).toHaveLength(0);
  });
});

describe("ts-nest bull/bullmq", () => {
  it("@Processor consumes and @InjectQueue + add publishes queue:bullmq:<q>", async () => {
    const r = await run({
      "svc/package.json": '{"name":"svc"}',
      "svc/m.ts": `import { BullModule } from "@nestjs/bullmq";\nBullModule.registerQueue({ name: "emails" }, { name: "audio" });`,
      "svc/p.ts": `import { Processor, WorkerHost } from "@nestjs/bullmq";\n@Processor("emails")\nexport class EmailProcessor extends WorkerHost { async process() {} }\n@Processor({ name: "audio" })\nexport class AudioProcessor {}`,
      "svc/s.ts": `import { InjectQueue } from "@nestjs/bullmq";\nimport { Queue } from "bullmq";\nexport class S {\n  constructor(@InjectQueue("emails") private readonly emails: Queue, @InjectQueue("other") private o: Queue) {}\n  a() { return this.emails.add("welcome", {}); }\n  b() { return this.o.addBulk([]); }\n}`,
      "legacy/package.json": '{"name":"legacy"}',
      "legacy/p.ts": `import { Processor, Process, InjectQueue } from "@nestjs/bull";\n@Processor("emails")\nexport class P { @Process("welcome") h() {} }`,
    });
    expect(find(r, "queue:bullmq:emails|consumes|service:svc")?.confidence).toBe("exact");
    expect(find(r, "queue:bullmq:audio|consumes|service:svc")).toBeTruthy();
    expect(find(r, "queue:bullmq:emails|consumes|service:legacy")).toBeTruthy();
    expect(find(r, "service:svc|publishes|queue:bullmq:emails")?.confidence).toBe("exact");
    const other = find(r, "service:svc|publishes|queue:bullmq:other")!;
    expect(other.confidence).toBe("inferred");
    expect(other.ambiguityReason).toMatch(/not registered/);
    expect(r.nodes.find((n) => n.id === "queue:bullmq:emails")).toMatchObject({ label: "BullMQ emails", service: "bullmq" });
  });

  it("negative: @Processor without a nest bull import is ignored", async () => {
    const r = await run({ "a/package.json": '{"name":"a"}', "a/p.ts": `@Processor("x")\nexport class P {}` });
    expect(ids(r)).toEqual([]);
  });
});
