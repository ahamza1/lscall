import { describe, expect, it } from "vitest";
import { canonicalizeId, canonicalSqlName, dbId, sqlProcId } from "../src/core/canonical.js";
import { sqlProc, sqlTable } from "../src/rules/matcher.js";

describe("SQL object names", () => {
  it.each([
    ["SELECT * FROM [dbo].[Orders] WHERE id = 1", "Orders"],
    ['SELECT * FROM "dbo"."Orders"', "Orders"],
    ["SELECT * FROM dbo.Orders", "Orders"],
    ["SELECT * FROM [Shop].[dbo].[Orders]", "Orders"],
    ["SELECT * FROM Shop..Orders", "Orders"],
    ["SELECT * FROM [sales].[Order Lines] ol", "sales.Order Lines"],
    ["INSERT INTO `orders` (a) VALUES (1)", "orders"],
    ["SELECT * FROM `proj-x.ds.events`", "proj-x.ds.events"],
    ["SELECT id FROM FINAL TABLE (INSERT INTO app.orders (a) VALUES (1))", "app.orders"],
    ["CREATE TABLE IF NOT EXISTS users (id int)", "users"],
    ["SELECT * FROM (SELECT * FROM inner_t) x", "inner_t"],
    ["SELECT * FROM users WHERE id = ${id}", "users"],
    ["SELECT extract(year FROM created_at) FROM orders", "orders"],
    ["SELECT trim(both 'x' from name), substring(a from 1 for 2) FROM people", "people"],
    ["SELECT a IS DISTINCT FROM b FROM pairs", "pairs"],
    ["/* update user stats */ INSERT INTO stats VALUES (1)", "stats"],
    ["-- from old\nSELECT * FROM fresh", "fresh"],
    ["SELECT 'moved from warehouse', 'it''s from x' FROM log", "log"],
    ["WITH recent AS (SELECT 1) SELECT * FROM recent JOIN orders o ON true", "orders"],
    ["WITH RECURSIVE a(x) AS (SELECT 1), b AS (SELECT * FROM a) SELECT * FROM b JOIN real_t", "real_t"],
    ["SELECT extract(year FROM (SELECT max(d) FROM days))", "days"],
    ["WITH orders AS (SELECT * FROM orders WHERE x) SELECT * FROM orders", "orders"],
    ["WITH a (x, y) AS NOT MATERIALIZED (SELECT 1), b AS (SELECT * FROM a) SELECT * FROM b JOIN r ON 1 = 1", "r"],
    ["SELECT Id INTO #tmp FROM Orders", "Orders"],
    ["SELECT count(*) INTO v FROM orders", "orders"],
    ["INSERT INTO orders SELECT * FROM staging", "orders"],
    ["COPY invoices (a, b) FROM STDIN", "invoices"],
    ["COPY INTO sales FROM @stage", "sales"],
    ["SELECT * FROM unnest($1::int[]) AS id JOIN users u", "users"],
    ["SELECT * FROM generate_series(1, 10) g JOIN days d", "days"],
    ["SELECT * FROM Orders (NOLOCK)", "Orders"],
    ["UPDATE TOP (10) Jobs SET a = 1", "Jobs"],
    ["INSERT INTO TABLE t SELECT 1", "t"],
    ["LOAD DATA INFILE 'x' INTO TABLE t", "t"],
    ["SELECT * FROM ONLY (t)", "t"],
    ["DROP TABLE IF EXISTS t", "t"],
    ["SELECT 'it\\'s from x' FROM t", "t"],
    ["# from x\nSELECT * FROM t", "t"],
    ["MERGE INTO t USING s ON 1 = 1", "t"],
    ["SELECT * FROM a, b", "a"],
    ["DELETE FROM t WHERE a = 'x'", "t"],
    ["SELECT * FROM t WHERE x IN (SELECT id FROM u)", "t"],
    ['SELECT * FROM "select"', "select"],
  ])("sqlTable(%s) = %s", (sql, want) => expect(sqlTable(sql)).toBe(want));

  it("sqlTable finds nothing in functions, temp tables and pure CTEs", () => {
    for (const q of ["SELECT * FROM OPENJSON(@j)", "SELECT * FROM TABLE(f(1))", "SELECT * FROM LATERAL (SELECT 1) x", "SELECT 1 FROM dual", "SELECT * FROM #tmp", "SELECT * FROM @rows", "WITH a AS (SELECT 1) SELECT * FROM a", "SELECT 1 FOR UPDATE NOWAIT", "", "FROM"]) expect(sqlTable(q), q).toBeUndefined();
  });

  it("keeps a dynamic table or schema unresolvable", () => {
    for (const q of ["SELECT * FROM ${t}", "SELECT * FROM dbo.${t}", "SELECT * FROM ${s}.users", "SELECT * FROM users_${y}"]) expect(sqlTable(q)).toContain("${");
  });

  it.each([
    ["{call APP.SP_X(?)}", "APP.SP_X"],
    ["{? = call [dbo].[sp_x](?)}", "sp_x"],
    ["CALL sp_x(1)", "sp_x"],
    ["EXEC dbo.sp_x @a = 1", "sp_x"],
    ["EXECUTE @rc = sp_x", "sp_x"],
    ["SET NOCOUNT ON; EXEC dbo.sp_x ?", "sp_x"],
    ["SET NOCOUNT ON\nEXEC sp_x ?", "sp_x"],
    ["DECLARE @r int; SET XACT_ABORT ON; EXEC @r = [dbo].[sp_x]", "sp_x"],
    ["DECLARE @r int EXEC GetOrders @r", "GetOrders"],
    ["BEGIN TRY EXEC p END TRY", "p"],
    ["BEGIN EXEC p END", "p"],
    ["begin pkg.p(?); end;", "pkg.p"],
    ["BEGIN ? := pkg.f(?); END;", "pkg.f"],
    ["begin refresh_all; end;", "refresh_all"],
  ])("sqlProc(%s) = %s", (sql, want) => expect(sqlProc(sql)).toBe(want));

  it("sqlProc ignores other statements", () => {
    for (const q of ["SELECT * FROM call_log", "EXECUTE IMMEDIATE v_sql", "EXECUTE AS USER = 'x'", "EXEC sp_executesql @s", "EXEC(@sql)", "UPDATE t SET a = 1", "BEGIN TRANSACTION; UPDATE t SET a = 1", "BEGIN; SELECT f(1)", "SET NOCOUNT ON; SELECT 1", "SET x = 1"]) expect(sqlProc(q)).toBeUndefined();
  });

  it("rejects adversarial text in linear time", () => {
    const long = [
      "SET NOCOUNT ON;".repeat(20_000) + "SELECT 1",
      `SET NOCOUNT ON${" ".repeat(50_000)}\n`.repeat(3) + "BEGIN TRY",
      "SET x ".repeat(20_000),
      "/*".repeat(20_000),
      "[".repeat(50_000),
      "${".repeat(50_000),
      "'".repeat(50_001),
      "extract(a from ".repeat(10_000),
      "'\\".repeat(30_000),
      "WITH a (".repeat(10_000),
      "DECLARE ".repeat(20_000),
      `FROM a${" ".repeat(200)}`.repeat(200),
      "WITH a AS (" + ", a ".repeat(20_000),
    ];
    const t0 = performance.now();
    for (const q of long) {
      sqlTable(q);
      sqlProc(q);
    }
    expect(performance.now() - t0).toBeLessThan(2000);
  });

  it("ids agree whichever way the name was written", () => {
    const ids = ["[dbo].[Orders]", '"dbo"."orders"', "dbo.orders", "Shop.dbo.Orders", "orders"].map((n) => dbId("sql", n));
    expect(new Set(ids)).toEqual(new Set(["db:sql:orders"]));
    expect(canonicalizeId("db:sql:[dbo].[Orders]")).toBe("db:sql:orders");
    expect(canonicalizeId("db:sql:<dynamic>")).toBe("db:sql:<dynamic>");
    expect(canonicalizeId("db:mongo:dbo.x")).toBe("db:mongo:dbo.x");
    expect(sqlProcId("dbo.Sp_X")).toBe("db:sql:proc:sp_x");
    expect(canonicalizeId("db:sql:proc:dbo.Sp_X")).toBe("db:sql:proc:sp_x");
    expect(canonicalSqlName("a.b.c")).toBe("a.b.c");
  });
});
