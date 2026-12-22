import { describe, expect, it } from "vitest";
import { tsEdges } from "./helpers/ts-scan.js";

// How SDK clients reach the code that calls them (src/extractors/ts-facts.ts), seen through real rules.

describe("clients defined in another module", () => {
  it("named, default, aliased and barrel exports", async () => {
    expect(
      await tsEdges({
        "src/clients/pg.ts": `import { Pool } from "pg";\nexport const pool = new Pool();`,
        "src/clients/stripe.ts": `import Stripe from "stripe";\nexport default new Stripe("k");`,
        "src/clients/resend.ts": `import { Resend } from "resend";\nconst r = new Resend("k");\nexport { r as mailer };`,
        "src/clients/index.ts": `export * from "./pg";\nexport { default as stripe } from "./stripe";\nexport { mailer } from "./resend.js";`,
        "src/a.ts": `import { pool as db, stripe, mailer } from "./clients";\nexport async function a() {\n  await db.query("SELECT * FROM orders");\n  await stripe.refunds.create({});\n  await mailer.emails.send({});\n}`,
      }),
    ).toEqual(["http_call saas:stripe", "queries db:sql:orders"]);
  });

  it("tsconfig paths, CommonJS exports and lazy getters", async () => {
    expect(
      await tsEdges({
        "tsconfig.json": `{ "compilerOptions": { "baseUrl": ".", "paths": { "@/*": ["src/*"] } } }`,
        "src/lib/db.js": `const { Pool } = require("pg");\nconst pool = new Pool();\nmodule.exports = { pool };`,
        "src/lib/my.js": `const mysql = require("mysql2/promise");\nmodule.exports = mysql.createPool({});`,
        "src/lib/stripe.ts": `import Stripe from "stripe";\nlet client: Stripe | undefined;\nexport function getStripe() {\n  if (!client) client = new Stripe("k");\n  return client;\n}`,
        "src/a.js": `const { pool } = require("./lib/db");\nconst my = require("./lib/my");\nexports.a = async () => { await pool.query("SELECT 1 FROM a"); await my.execute("DELETE FROM b"); };`,
        "src/b.ts": `import { getStripe } from "@/lib/stripe";\nexport const b = () => getStripe().refunds.create({});`,
      }),
    ).toEqual(["http_call saas:stripe", "queries db:sql:a", "queries db:sql:b"]);
  });

  it("global singletons and conditional clients", async () => {
    expect(
      await tsEdges(`import { PrismaClient } from "@prisma/client";
const g = globalThis as unknown as { prisma?: PrismaClient };
export const prisma = g.prisma ?? new PrismaClient();
export const f = () => prisma.user.findMany();`),
    ).toEqual(["reads_from db:prisma:user"]);
  });

  it("negative: wrappers, shadowed names and unrelated modules", async () => {
    expect(
      await tsEdges({
        "src/db.ts": `import { Pool } from "pg";\nconst pool = new Pool();\nexport const orders = { query: (x: string) => x };\nexport function count(xs: string[]) { return xs.length; }`,
        "src/a.ts": `import { orders, count } from "./db";\nimport { pool } from "./fake";\norders.query("SELECT * FROM t1");\npool.query("SELECT * FROM t2");\ncount(["SELECT * FROM t3"]);`,
        "src/fake.ts": `export const pool = { query(x: string) { return x; } };`,
      }),
    ).toEqual([]);
  });
});

describe("injected and callback clients", () => {
  it("constructor properties, fields, parameters and project subclasses", async () => {
    expect(
      await tsEdges({
        "src/prisma.service.ts": `import { PrismaClient } from "@prisma/client";\nexport class PrismaService extends PrismaClient {}`,
        "src/a.ts": `import type { Pool, PoolClient } from "pg";
import { Redis } from "ioredis";
import { PrismaService } from "./prisma.service";
export class Repo {
  @Inject("REDIS") private redis: Redis;
  private readonly pool: Pool;
  constructor(private readonly prisma: PrismaService, pool: Pool) { this.pool = pool; }
  a() { return this.prisma.invoice.create({}); }
  b() { return this.pool.query("SELECT * FROM t_field"); }
  c() { return this.redis.get("k"); }
}
export const run = (client: PoolClient | undefined) => client!.query("SELECT * FROM t_param");`,
      }),
    ).toEqual(["queries db:redis", "queries db:sql:t_field", "queries db:sql:t_param", "writes_to db:prisma:invoice"]);
  });

  it("node-style callbacks, transactions and .then()", async () => {
    expect(
      await tsEdges(`import mysql from "mysql2";
import knex from "knex";
import * as sql from "mssql";
const pool = mysql.createPool({});
const db = knex({ client: "pg" });
pool.getConnection((err, conn) => { conn.query("SELECT * FROM t_cb", () => {}); });
export const t = () => db.transaction(async (trx) => { await trx("t_trx").insert({}); });
sql.connect({}).then((p) => p.request().query("SELECT * FROM t_then"));`),
    ).toEqual(["queries db:sql:t_cb", "queries db:sql:t_then", "writes_to db:sql:t_trx"]);
  });

  it("a command held in a variable", async () => {
    expect(
      await tsEdges(`import { S3Client, PutObjectCommand } from "@aws-sdk/client-s3";
const s3 = new S3Client({});
export async function put() { const command = new PutObjectCommand({ Bucket: "invoices", Key: "k" }); await s3.send(command); }`),
    ).toEqual(["writes_to cloud:s3:invoices"]);
  });

  it("negative: data types and other packages' types", async () => {
    expect(
      await tsEdges(`import Stripe from "stripe";
import type { Pool } from "./pool";
export const onEvent = (event: Stripe.Event) => event.data.object.toString();
export const q = (pool: Pool) => pool.query("SELECT * FROM nope");`),
    ).toEqual([]);
  });
});
