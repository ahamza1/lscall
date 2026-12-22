import { describe, expect, it } from "vitest";
import { scanJvm } from "./helpers/jvm.js";

const sql = (svc: string, t: string, conf = "inferred") => `service:${svc}|queries|db:sql:${t} (${conf})`;

describe("jvm: SQL chosen by a branch", () => {
  it("java: if / else, ternary, switch, overwritten and early-return values", async () => {
    const { edges, graph } = await scanJvm({
      "j/src/A.java": `import java.sql.Connection;
import org.springframework.jdbc.core.JdbcTemplate;
class A {
  JdbcTemplate jdbc;
  void ifElse(Connection c, boolean x) throws Exception {
    String sql = "select * from dead";
    if (x) { sql = "select * from if_a"; } else { sql = "select * from if_b"; }
    c.prepareStatement(sql);
  }
  void deflt(boolean x) { String sql = "select * from dflt"; if (x) sql = "delete from over"; jdbc.update(sql); }
  void ternary(boolean x) { jdbc.update(x ? "update tern_a set a = 1" : "update tern_b set a = 1"); }
  void sw(int k) { String sql; switch (k) { case 1: sql = "select * from sw_a"; break; default: sql = "select * from sw_b"; } jdbc.execute(sql); }
  void ret(boolean x) { String sql; if (x) { return; } else { sql = "select * from only"; } jdbc.execute(sql); }
  void loop() { String sql = "select * from loop_a"; for (int i = 0; i < 2; i++) { jdbc.execute(sql); sql = "select * from loop_b"; } }
  void call(boolean x) { String sql = x ? "CALL proc_a(?)" : "CALL proc_b(?)"; jdbc.update(sql); }
}
`,
    });
    expect(edges).toEqual(["if_a", "if_b", "dflt", "over", "tern_a", "tern_b", "sw_a", "sw_b", "only", "loop_a", "loop_b", "proc:proc_a", "proc:proc_b"].map((t) => sql("j", t)).sort());
    expect(graph.edgesById["service:j|queries|db:sql:if_a"].ambiguityReason).toContain("one of 2 branch values");
  });

  it("kotlin: if and when expressions, assignments", async () => {
    const { edges } = await scanJvm({
      "k/src/K.kt": `import java.sql.Connection
class K {
  fun a(c: Connection, x: Boolean) {
    val sql = if (x) "select * from k_a" else "select * from k_b"
    c.prepareStatement(sql)
  }
  fun b(c: Connection, k: Int) {
    val sql = when (k) {
      1 -> "select * from w_a"
      else -> "select * from w_b"
    }
    c.prepareStatement(sql)
  }
  fun d(c: Connection, x: Boolean) {
    var sql = "select * from v_a"
    if (x) {
      sql = "select * from v_b"
    }
    c.prepareStatement(sql)
  }
}
`,
    });
    expect(edges).toEqual(["k_a", "k_b", "w_a", "w_b", "v_a", "v_b"].map((t) => sql("k", t)).sort());
  });

  it("one unresolvable branch keeps the call dynamic; negative: unrelated receivers", async () => {
    const { edges } = await scanJvm({
      "d/src/D.java": 'import java.sql.Connection;\nclass D { void f(Connection c, boolean x, String q) throws Exception { String sql; if (x) sql = "select * from known"; else sql = q; c.prepareStatement(sql); } }\n',
      "n/src/N.java": 'import lib.Db;\nclass N { void f(Db c, boolean x) { c.prepareStatement(x ? "select * from a" : "select * from b"); } }\n',
    });
    expect(edges).toEqual([sql("d", "<dynamic>", "dynamic")]);
  });
});

describe("jvm: Kotlin implicit JDBC receivers", () => {
  it("with / run / apply on a connection, statement or data source", async () => {
    const { edges } = await scanJvm({
      "k/src/K.kt": `import java.sql.Connection
import javax.sql.DataSource
class K(private val ds: DataSource) {
  fun a(conn: Connection) = with(conn) { prepareStatement("select * from w_with") }
  fun b(conn: Connection) = conn.run {
    createStatement().use { it.executeQuery("select * from w_run") }
    prepareCall("{call w_proc(?)}")
  }
  fun c() = with(ds.connection) { createStatement().executeUpdate("delete from w_ds") }
  fun d() = with(ds) { connection.prepareStatement("select * from w_prop") }
  fun e(conn: Connection) = conn.createStatement().apply { executeQuery("select * from w_apply") }
}
`,
      "n/src/N.kt": `import java.sql.Connection
import lib.Db
class N {
  fun a(db: Db) = with(db) { prepareStatement("select * from no_a") }
  fun b(conn: Connection, db: Db) = with(conn) { with(db) { prepareStatement("select * from no_b") } }
  fun c() = prepareStatement("select * from no_c")
}
`,
    });
    expect(edges).toEqual(["w_with", "w_run", "proc:w_proc", "w_ds", "w_prop", "w_apply"].map((t) => sql("k", t, "exact")).sort());
  });
});

describe("jvm: Kotlin declarations the grammar misreads", () => {
  it("are recovered", async () => {
    const { edges, gaps } = await scanJvm({
      "k/src/K.kt": `package a
import jakarta.ws.rs.GET
import jakarta.ws.rs.Path
import org.eclipse.microprofile.rest.client.inject.RegisterRestClient
@Path("/prices")
@RegisterRestClient(baseUri = "http://prices")
interface Prices {
  @GET
  @Path("/current")
  fun current(): String
}
class FakePrices : Prices {
  override fun current() = "1"
}
`,
      "g/src/G.kt": 'package a\nannotation class Tag(val v: String)\n@Tag("x")\nclass Fine {\n  fun f() = listOf("a") to 1\n}\n',
    });
    expect(edges).toEqual(["service:k|http_call|http:GET:/prices/current (exact)"]);
    expect(await gaps()).toEqual([expect.stringContaining("class FakePrices has no @Path")]);
  });
});
