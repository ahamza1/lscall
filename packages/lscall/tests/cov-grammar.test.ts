import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runScan } from "../src/cli/scan.js";
import { rulesExtractor } from "../src/extractors/rules.js";
import { loadRulePacks } from "../src/rules/loader.js";
import { parseCaptureExpr, validatePack, type RulePack } from "../src/rules/schema.js";
import { snakeCase } from "../src/rules/matcher.js";
import { makeCtx } from "./helpers.js";

// Round-4 rule grammar: notCallPattern, notConstructor, outermost, chain arguments (argN@seg / argN@()),
// argAfter:<LIT>, model-class bindings (class / classProp:<name>), numeric capture props, snake/firstWord;
// plus the built-in data.yaml rules that use them (Knex, Sequelize, Kysely, Supabase, SQLite, mssql,
// Neon, MongoDB read/write, Redis pub/sub + streams).

async function scan(src: string) {
  const { dir } = makeCtx({
    "svc/package.json": JSON.stringify({ name: "svc", version: "1.0.0" }),
    "svc/src/index.ts": src,
  });
  const { graph } = await runScan([dir], join(dir, ".lscall/graph.json"), dir, {});
  return graph;
}
type Graph = Awaited<ReturnType<typeof scan>>;
const out = (g: Graph) =>
  Object.values(g.edgesById)
    .filter((e) => e.source === "service:svc" || e.target === "service:svc")
    .map((e) => (e.target === "service:svc" ? `${e.source} ${e.kind}` : `${e.kind} ${e.target}`))
    .sort();

function runPack(rules: unknown[], files: Record<string, string>) {
  const r = validatePack({ pack: "t", version: "1.0.0", rules }, "t");
  expect(r.errors).toEqual([]);
  const { ctx } = makeCtx({ "package.json": JSON.stringify({ name: "svc" }), ...files });
  ctx.rulePacks = [{ ...r.pack!, source: "t" } as RulePack];
  const res = rulesExtractor.extract(ctx);
  return res.edges.map((e) => `${e.kind} ${e.target}`).sort();
}
const R = (id: string, match: object, capture: Record<string, string> | undefined, idTemplate: string, extra: object = {}) => ({
  id, layer: "data", nodeKind: "table", edgeKind: "queries", confidence: "exact", match, ...(capture ? { capture } : {}), target: { idTemplate }, ...extra,
});

describe("grammar: schema validation", () => {
  it("accepts the new keys/sources/transforms and rejects misuse", () => {
    for (const e of ["arg0@()", "arg1@collection.name|lower", "argAfter:STREAMS", "class|snake", "classProp:tableName|lower", "arg0.Entries.0.EventBusName", "arg0|firstWord"]) {
      expect(typeof parseCaptureExpr(e)).toBe("object");
    }
    expect(typeof parseCaptureExpr("class.x")).toBe("string");
    expect(typeof parseCaptureExpr("arg0@a.b@c")).toBe("string");
    const bad = validatePack(
      {
        pack: "t", version: "1.0.0",
        rules: [
          R("a", { on: "new", importPrefix: "x", notCallPattern: "y", outermost: true }, { t: "arg0@()" }, "x:{t}"),
          R("b", { importPrefix: "x", notCallPattern: "a..b", outermost: "yes", notConstructor: [], argLiteral: { index: 0, at: "a.b" } }, undefined, "x"),
        ],
      },
      "t",
    );
    expect(bad.errors.map((e) => e.path).sort()).toEqual([
      "rules[0].capture.t",
      "rules[0].match.notCallPattern",
      "rules[0].match.outermost",
      "rules[1].match.argLiteral.at",
      "rules[1].match.notCallPattern",
      "rules[1].match.notConstructor",
      "rules[1].match.outermost",
    ]);
  });

  it("built-in packs still validate", () => {
    const { errors } = loadRulePacks({ includeBuiltin: true, languages: ["ts", "py", "go", "java", "kotlin", "cs", "rb", "rs"] });
    expect(errors).toEqual([]);
  });

  it("snake transform", () => {
    expect(["OrderItem", "orderItem", "HTTPServer2", "user", "order-line"].map(snakeCase)).toEqual(["order_item", "order_item", "http_server2", "user", "order_line"]);
  });
});

describe("grammar: matcher features (custom pack)", () => {
  const src = `import { Client } from "lib";
const c = new Client();
c.get("k"); c.publish("ch", "m"); c.a("one").b().c("x");`;

  it("notCallPattern excludes calls; notConstructor excludes bindings", () => {
    expect(runPack([R("all", { importPrefix: "lib", callPattern: "*", notCallPattern: "publish" }, { k: "callee0" }, "x:{k}")], { "a.ts": src })).toEqual(["queries x:a", "queries x:get"]);
    expect(runPack([R("n", { importPrefix: "lib", callPattern: "get", notConstructor: "Client" }, undefined, "x")], { "a.ts": src })).toEqual([]);
    expect(runPack([R("n", { importPrefix: "lib", callPattern: "get", notConstructor: "Other" }, undefined, "x")], { "a.ts": src })).toEqual(["queries x"]);
  });

  it("outermost + chain arguments", () => {
    // every call of the chain a("one").b().c("x") matches "a.**"; outermost keeps only .c
    expect(runPack([R("o", { importPrefix: "lib", callPattern: "a.**", outermost: true }, { k: "callee2" }, "x:{k}")], { "a.ts": src })).toEqual(["queries x:c"]);
    expect(runPack([R("ch", { importPrefix: "lib", callPattern: "a.b.c" }, { t: "arg0@a", u: "arg0" }, "x:{t}:{u}")], { "a.ts": src })).toEqual(["queries x:one:x"]);
    // segment without a call (b() has no args) / not in path -> absent -> no fire
    expect(runPack([R("ch", { importPrefix: "lib", callPattern: "a.b.c" }, { t: "arg0@b" }, "x:{t}")], { "a.ts": src })).toEqual([]);
    expect(runPack([R("ch", { importPrefix: "lib", callPattern: "a.b.c" }, { t: "arg0@zzz" }, "x:{t}")], { "a.ts": src })).toEqual([]);
  });

  it("argN@() reads the direct root call; argAfter reads the arg after a literal", () => {
    const files = { "a.ts": `import mk from "lib";\nconst q = mk({});\nq("users").where({}).select();\nq.cmd("BLOCK", 0, "streams", "orders", "$");\n` };
    expect(runPack([R("r", { importPrefix: "lib", callPattern: "**.select" }, { t: "arg0@()" }, "x:{t}")], files)).toEqual(["queries x:users"]);
    expect(runPack([R("r", { importPrefix: "lib", callPattern: "cmd" }, { t: "argAfter:STREAMS" }, "x:{t}")], files)).toEqual(["queries x:orders"]);
  });

  it("numeric capture props index array literals (incl. const arrays); spreads go dynamic", () => {
    const files = {
      "a.ts": `import { Client } from "lib";
const c = new Client();
const entries = [{ Bus: "b2" }];
c.put({ Entries: [{ Bus: "b1" }, { Bus: "zz" }] });
c.put({ Entries: entries });
c.put({ Entries: [] });
c.put({ Entries: [...entries] });
`,
    };
    expect(runPack([R("p", { importPrefix: "lib", callPattern: "put" }, { b: "arg0.Entries.0.Bus" }, "x:{b}", {})], files)).toEqual(["queries x:<dynamic>", "queries x:b1", "queries x:b2"]);
  });
});

describe("data pack: SQL query builders", () => {
  it("Knex: read/write split on chains, from/into, raw", async () => {
    const g = await scan(`import knex from "knex";
const db = knex({ client: "pg" });
export async function f() {
  await db("users").where({ id: 1 }).select("*");
  await db("Orders as o").first();
  await db("audit").insert({ a: 1 }).returning("id");
  await db("carts").where({ id: 2 }).del();
  await db.select("id").from("products");
  await db.insert({}).into("events");
  await db.raw("SELECT * FROM invoices WHERE id = ?", [1]);
  await db.schema.createTable("tmp", () => {});
}
`);
    expect(out(g)).toEqual([
      "queries db:sql:invoices",
      "reads_from db:sql:orders",
      "reads_from db:sql:products",
      "reads_from db:sql:users",
      "writes_to db:sql:audit",
      "writes_to db:sql:carts",
      "writes_to db:sql:events",
    ]);
  });

  it("Sequelize: define, query, model classes (tableName via init / static / default class name)", async () => {
    const g = await scan(`import { Sequelize, Model, DataTypes } from "sequelize";
const sequelize = new Sequelize("sqlite::memory:");
sequelize.define("Widget", { name: DataTypes.STRING });
sequelize.define("Gadget", {}, { tableName: "gadget_rows" });
class User extends Model {}
User.init({ name: DataTypes.STRING }, { sequelize, tableName: "app_users" });
class OrderItem extends Model { static tableName = "order_items"; }
class Coupon extends Model {}
export async function f() {
  await User.findAll();
  await OrderItem.create({});
  await Coupon.findOne();
  await sequelize.query("UPDATE ledger SET x = 1");
}
`);
    expect(out(g)).toEqual([
      "queries db:sql:gadget_rows",
      "queries db:sql:ledger",
      "queries db:sql:widget",
      "reads_from db:sql:app_users",
      "reads_from db:sql:coupon",
      "writes_to db:sql:order_items",
    ]);
  });

  it("model classes: a non-model subclass does not leak into importPrefix-only rules", async () => {
    const g = await scan(`import Stripe from "stripe";
class MyStripe extends Stripe {}
MyStripe.helper();
`);
    expect(out(g)).toEqual([]);
  });

  it("Kysely and Supabase tables", async () => {
    const g = await scan(`import { Kysely } from "kysely";
import { createClient } from "@supabase/supabase-js";
const db = new Kysely<any>({} as any);
const supabase = createClient("https://x.supabase.co", "k");
export async function f() {
  await db.selectFrom("people as p").selectAll().execute();
  await db.insertInto("pets").values({}).execute();
  await db.deleteFrom("toys").execute();
  await supabase.from("orders").select("*").eq("id", 1);
  await supabase.from("payments").insert({}).select();
  await supabase.storage.from("avatars").upload("a.png", new Blob());
}
`);
    const sql = out(g).filter((e) => e.includes("db:sql"));
    expect(sql).toEqual(["reads_from db:sql:orders", "reads_from db:sql:people", "writes_to db:sql:payments", "writes_to db:sql:pets", "writes_to db:sql:toys"]);
  });

  it("better-sqlite3, mssql, Neon raw SQL (non-SQL strings ignored)", async () => {
    const g = await scan(`import Database from "better-sqlite3";
import sql from "mssql";
import { neon } from "@neondatabase/serverless";
const lite = new Database("app.db");
const q = neon(process.env.DATABASE_URL!);
export async function f() {
  lite.prepare("SELECT * FROM notes").all();
  lite.exec("CREATE TABLE IF NOT EXISTS tags (id int)");
  const pool = await sql.connect("cfg");
  await pool.request().query("SELECT * FROM customers");
  await q("SELECT * FROM sessions");
}
`);
    expect(out(g)).toEqual(["queries db:sql:customers", "queries db:sql:notes", "queries db:sql:sessions", "queries db:sql:tags"]);
  });
});

describe("data pack: MongoDB read/write split", () => {
  it("inline chains are read/write; a held collection stays queries", async () => {
    const g = await scan(`import { MongoClient } from "mongodb";
const client = new MongoClient("mongodb://x");
export async function f() {
  const db = client.db("shop");
  await db.collection("users").find({}).toArray();
  await db.collection("orders").insertOne({});
  await db.collection("logs").bulkWrite([]);
  await db.collection("stats").someNewOp();
  const carts = db.collection("carts");
  await carts.find({});
}
`);
    expect(out(g)).toEqual(["queries db:mongo:carts", "queries db:mongo:stats", "reads_from db:mongo:users", "writes_to db:mongo:logs", "writes_to db:mongo:orders"]);
  });
});

describe("data pack: Redis pub/sub + streams", () => {
  it("ioredis: publish/subscribe/xadd/xread -> queue:redis, other commands -> db:redis only", async () => {
    const g = await scan(`import Redis from "ioredis";
const redis = new Redis();
const sub = new Redis();
export async function f() {
  await redis.set("k", "v");
  await redis.publish("orders.created", "{}");
  await sub.subscribe("orders.created");
  await sub.psubscribe("audit.*");
  await redis.xadd("events", "*", "a", "1");
  await redis.xread("COUNT", 10, "BLOCK", 0, "STREAMS", "events", "$");
  await redis.xreadgroup("GROUP", "g", "c1", "STREAMS", "jobs", ">");
  await sub.unsubscribe("orders.created");
}
`);
    expect(out(g)).toEqual([
      "publishes queue:redis:events",
      "publishes queue:redis:orders.created",
      "queries db:redis",
      "queue:redis:audit.* consumes",
      "queue:redis:events consumes",
      "queue:redis:jobs consumes",
      "queue:redis:orders.created consumes",
    ]);
    const generic = Object.values(g.edgesById).find((e) => e.target === "db:redis")!;
    expect(generic.locations).toHaveLength(1);
    expect(g.nodesById["queue:redis:events"]).toMatchObject({ kind: "queue", layer: "messaging" });
  });

  it("node-redis v4: publish/subscribe/xAdd/xRead/xReadGroup", async () => {
    const g = await scan(`import { createClient } from "redis";
const client = createClient();
const sub = client.duplicate();
export async function f() {
  await client.get("k");
  await client.publish("news", "hi");
  await sub.subscribe("news", () => {});
  await sub.pSubscribe("news.*", () => {});
  await client.xAdd("clicks", "*", { a: "1" });
  await client.xRead({ key: "clicks", id: "0" });
  await client.xReadGroup("g", "c", { key: "orders", id: ">" });
}
`);
    expect(out(g)).toEqual([
      "publishes queue:redis:clicks",
      "publishes queue:redis:news",
      "queries db:redis",
      "queue:redis:clicks consumes",
      "queue:redis:news consumes",
      "queue:redis:news.* consumes",
      "queue:redis:orders consumes",
    ]);
  });
});

describe("messaging pack: EventBridge bus from Entries[0]", () => {
  it("captures EventBusName (name or ARN), falls back to default", async () => {
    const g = await scan(`import { EventBridgeClient, EventBridge, PutEventsCommand } from "@aws-sdk/client-eventbridge";
const eb = new EventBridgeClient({});
const agg = new EventBridge({});
export async function emit() {
  await eb.send(new PutEventsCommand({ Entries: [{ EventBusName: "orders-bus", Source: "s", DetailType: "d", Detail: "{}" }] }));
  await eb.send(new PutEventsCommand({ Entries: [{ EventBusName: "arn:aws:events:eu-west-1:111122223333:event-bus/audit-bus", Source: "s" }] }));
  await agg.putEvents({ Entries: [{ Source: "s", DetailType: "d", Detail: "{}" }] });
}
`);
    expect(out(g)).toEqual(["publishes queue:eventbridge:audit-bus", "publishes queue:eventbridge:default", "publishes queue:eventbridge:orders-bus"]);
  });
});

describe("saas pack: openai-api notConstructor", () => {
  it("a renamed default import of OpenAI still matches", async () => {
    const g = await scan(`import Client from "openai";
const c = new Client();
export const f = () => c.chat.completions.create({ model: "m", messages: [] });
`);
    expect(out(g)).toEqual(["http_call saas:openai"]);
  });
});
