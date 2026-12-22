import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runScan } from "../src/cli/scan.js";
import { makeCtx } from "./helpers.js";

describe("T-SQL batches", () => {
  it("name the procedure after the preamble, in every language", async () => {
    const { dir } = makeCtx({
      "ts/package.json": JSON.stringify({ name: "ts" }),
      "ts/a.ts": `import sql from "mssql";\nconst pool = await sql.connect({} as any);\nawait pool.request().query("SET NOCOUNT ON; EXEC dbo.p_shared");`,
      "py/requirements.txt": "pyodbc",
      "py/a.py": `import pyodbc\nc = pyodbc.connect("x")\ncur = c.cursor()\ncur.execute("SET NOCOUNT ON; EXEC dbo.p_shared ?", 1)\n`,
      "go/go.mod": "module x/go",
      "go/main.go": `package main\nimport "database/sql"\nfunc main() { db, _ := sql.Open("sqlserver", "x"); db.Exec("SET NOCOUNT ON; EXEC dbo.p_shared") }\n`,
      "jv/pom.xml": "<project/>",
      "jv/src/main/java/A.java": `import java.sql.*;\nclass A { void f(Connection c) throws Exception { c.prepareCall("SET NOCOUNT ON; EXEC dbo.p_shared").execute(); } }\n`,
      "cs/cs.csproj": "<Project />",
      "cs/A.cs": `using Microsoft.Data.SqlClient; using Dapper;\nclass A { void F(SqlConnection c) { c.Execute("SET NOCOUNT ON; EXEC dbo.p_shared"); var cmd = new SqlCommand("SET NOCOUNT ON; EXEC dbo.p_shared", c); } }\n`,
    });
    const { graph } = await runScan([dir], join(dir, ".lscall/g.json"), dir, {});
    const db = Object.values(graph.edgesById).filter((e) => e.target.startsWith("db:"));
    expect(db.map((e) => `${e.source} ${e.target}`).sort()).toEqual(["cs", "go", "jv", "py", "ts"].map((s) => `service:${s} db:sql:proc:p_shared`));
  });
});
