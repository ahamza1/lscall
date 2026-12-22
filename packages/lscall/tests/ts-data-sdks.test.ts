import { describe, expect, it } from "vitest";
import { edgesOf, scanTs, tsEdges, unexplained } from "./helpers/ts-scan.js";

describe("SQL drivers and stored procedures", () => {
  it("tedious: Request executed by execSql / callProcedure", async () => {
    const g = await scanTs(`import { Connection, Request as Req } from "tedious";
const connection = new Connection({});
const PROC = "dbo.refresh_totals";
export function go(sql: string) {
  const request = new Req("SELECT * FROM [dbo].[Orders]", () => {});
  request.on("row", () => {});
  connection.execSql(request);
  connection.execSqlBatch(new Req("EXEC archive_orders", () => {}));
  connection.callProcedure(new Req(PROC, () => {}));
  connection.execSql(new Req(sql, () => {}));
  new Req("SELECT * FROM never_executed", () => {});
}`);
    expect(edgesOf(g)).toEqual(["queries db:sql:<dynamic> ?", "queries db:sql:orders", "queries db:sql:proc:archive_orders", "queries db:sql:proc:refresh_totals ~"]);
    expect(unexplained(g)).toEqual([]);
  });

  it("tedious: class field and namespace import", async () => {
    expect(
      await tsEdges(`import * as tds from "tedious";
export class Repo {
  private connection = new tds.Connection({});
  load() { this.connection.execSql(new tds.Request("select id from customers", () => {})); }
}`),
    ).toEqual(["queries db:sql:customers"]);
  });

  it("mssql: procedures, tagged templates, prepared statements", async () => {
    expect(
      await tsEdges(`import sql from "mssql";
const pool = await sql.connect("cfg");
await pool.request().input("id", 1).execute("dbo.refresh_totals");
await sql.query\`SELECT * FROM t_tag WHERE id = \${1}\`;
await pool.request().query("EXEC audit_login @user = 'from web'");
const ps = new sql.PreparedStatement(pool);
await ps.prepare("SELECT * FROM t_ps");
const values = { id: 1 };
await ps.execute(values);`),
    ).toEqual(["queries db:sql:proc:audit_login", "queries db:sql:proc:refresh_totals", "queries db:sql:t_ps", "queries db:sql:t_tag"]);
  });

  it("ibm_db: open callback, openSync, Pool", async () => {
    expect(
      await tsEdges(`const ibmdb = require("ibm_db");
const cn = "DATABASE=x";
ibmdb.open(cn, function (err, conn) {
  conn.query("select * from t_open", () => {});
  conn.prepare("insert into t_prep values (?)", (e, stmt) => stmt.execute([1]));
});
const c = ibmdb.openSync(cn);
c.querySync("select * from final table (insert into t_sync values (1))");
c.querySync("CALL refresh(?)");
const pool = new ibmdb.Pool();
pool.open(cn, (err, db) => db.query("select * from t_pool"));`),
    ).toEqual(["queries db:sql:proc:refresh", "queries db:sql:t_open", "queries db:sql:t_pool", "queries db:sql:t_prep", "queries db:sql:t_sync"]);
  });

  it("EXEC / CALL text names a procedure, never a table", async () => {
    const g = await scanTs(`import { Pool } from "pg";
import mysql from "mysql2/promise";
import { Sequelize } from "sequelize";
import knex from "knex";
import { connect } from "@planetscale/database";
const pg = new Pool(), my = mysql.createPool({}), sq = new Sequelize("x"), kx = knex({}), ps = connect({});
const TABLE = "t_const";
export async function f(name: string) {
  await pg.query("CALL p_pg('rows from staging')");
  await pg.query({ text: "SELECT * FROM t_cfg WHERE id = $1", values: [1] });
  await my.execute("{CALL p_my(?)}", [1]);
  await sq.query("EXEC p_sq @a = 1");
  await kx.raw("call p_kx(?)", [1]);
  await ps.execute("SELECT * FROM t_ps");
  await ps.transaction((tx) => tx.execute("UPDATE t_ps_tx SET a = 1"));
  await pg.query(\`SELECT * FROM \${TABLE}\`);
  await pg.query(\`CALL \${name}()\`);
}`);
    expect(edgesOf(g)).toEqual([
      "queries db:sql:proc:<dynamic> ?",
      "queries db:sql:proc:p_kx",
      "queries db:sql:proc:p_my",
      "queries db:sql:proc:p_pg",
      "queries db:sql:proc:p_sq",
      "queries db:sql:t_cfg",
      "queries db:sql:t_const ~",
      "queries db:sql:t_ps",
      "queries db:sql:t_ps_tx",
    ]);
    expect(g.nodesById["db:sql:proc:p_pg"]).toMatchObject({ kind: "datastore", layer: "data" });
  });

  it("negative: same methods on unrelated libraries", async () => {
    expect(
      await tsEdges(`import { Connection, Request } from "acme-soap";
import { pool } from "acme";
const c = new Connection();
c.execSql(new Request("SELECT * FROM x"));
c.callProcedure(new Request("p"));
pool.request().execute("p");
pool.query("CALL p()");`),
    ).toEqual([]);
  });
});

describe("Redis-compatible clients", () => {
  it("iovalkey, valkey-glide and Upstash", async () => {
    expect(
      await tsEdges({
        "src/a.ts": `import Valkey from "iovalkey";\nconst v = new Valkey();\nv.set("k", 1);\nv.publish("ch-a", "m");`,
        "src/b.ts": `import { GlideClient } from "@valkey/valkey-glide";\nconst c = await GlideClient.createClient({ addresses: [] });\nawait c.get("k");\nawait c.publish("msg", "ch-b");`,
        "src/c.ts": `import { Redis } from "@upstash/redis";\nconst r = Redis.fromEnv();\nexport const f = () => r.xadd("stream-c", "*", { a: 1 });`,
      }),
    ).toEqual(["publishes queue:redis:ch-a", "publishes queue:redis:ch-b", "publishes queue:redis:stream-c", "queries db:redis"]);
  });
});
