import { describe, expect, it } from "vitest";
import { scanJvm } from "./helpers/jvm.js";

const sql = (svc: string, ...names: string[]) => names.map((n) => `service:${svc}|queries|db:sql:${n}`).sort();
const ids = (edges: string[]) => edges.map((e) => e.replace(/ \(\w+\)$/, ""));

describe("jvm: chained and nested JDBC", () => {
  it("java: getConnection chains, DriverManager, try-with-resources, helper methods", async () => {
    const { edges } = await scanJvm({
      "j/src/A.java": `package a;
import java.sql.*;
import javax.sql.DataSource;
import org.springframework.beans.factory.annotation.Autowired;
class A {
  @Autowired private DataSource ds;
  void f(String u) throws Exception {
    ds.getConnection().prepareStatement("select * from chain_ps").executeQuery();
    ds.getConnection("a", "b").createStatement().executeUpdate("delete from chain_st");
    ds.getConnection().prepareCall("{call chain_proc(?)}").execute();
    DriverManager.getConnection(u, "a", "b").createStatement().executeQuery("select * from dm_chain");
    var c = DriverManager.getConnection(u);
    c.prepareStatement("select * from dm_var");
    try (var c2 = ds.getConnection(); var ps = c2.prepareStatement("select * from twr_ps"); var st = c2.createStatement()) {
      st.executeUpdate("update twr_st set a = 1");
      ps.executeQuery();
    }
    open().prepareStatement("select * from own_helper");
    Db.connect().prepareStatement("select * from static_helper");
  }
  private Connection open() throws SQLException { return ds.getConnection(); }
}
`,
      "j/src/Db.java": "package a;\nimport java.sql.Connection;\nclass Db { static Connection connect() { return null; } }\n",
    });
    expect(ids(edges)).toEqual(sql("j", "chain_ps", "chain_st", "proc:chain_proc", "dm_chain", "dm_var", "twr_ps", "twr_st", "own_helper", "static_helper"));
  });

  it("driver and pool DataSource classes", async () => {
    const one = (imp: string, type: string, t: string) => `import ${imp};\nclass A { ${type} ds = new ${type}(); void f() throws Exception { ds.getConnection().prepareStatement("select * from ${t}"); } }\n`;
    const { edges } = await scanJvm({
      "s/src/M.java": one("com.microsoft.sqlserver.jdbc.SQLServerDataSource", "SQLServerDataSource", "mssql"),
      "s/src/W.java": one("com.microsoft.sqlserver.jdbc.*", "SQLServerDataSource", "mssql_wild"),
      "s/src/D.java": one("com.ibm.db2.jcc.DB2SimpleDataSource", "DB2SimpleDataSource", "db2"),
      "s/src/H.java": one("com.zaxxer.hikari.HikariDataSource", "HikariDataSource", "hikari"),
      "s/src/Q.java": 'import io.agroal.api.AgroalDataSource;\nimport jakarta.inject.Inject;\nclass Q { @Inject AgroalDataSource ds; void f() throws Exception { try (var c = ds.getConnection()) { c.prepareStatement("select * from agroal"); } } }\n',
      "s/src/C.java": 'import com.microsoft.sqlserver.jdbc.SQLServerConnection;\nimport com.ibm.db2.jcc.DB2Connection;\nclass C { void f(SQLServerConnection a, DB2Connection b) throws Exception { a.prepareStatement("select * from ms_conn"); b.prepareCall("call db2_proc(?)"); } }\n',
      "s/src/K.kt": 'import com.ibm.db2.jcc.DB2SimpleDataSource\nclass K(private val ds: DB2SimpleDataSource) {\n  fun f() = ds.connection.prepareStatement("select * from kt_db2").executeQuery()\n}\n',
    });
    expect(ids(edges)).toEqual(sql("s", "mssql", "mssql_wild", "db2", "hikari", "agroal", "ms_conn", "proc:db2_proc", "kt_db2"));
  });

  it("java: Spring and Hibernate connection callbacks", async () => {
    const { edges } = await scanJvm({
      "j/src/A.java": `import org.springframework.jdbc.core.*;
import org.hibernate.Session;
import jakarta.persistence.EntityManager;
class A {
  JdbcTemplate jdbc; EntityManager em; Session session;
  void f(Object keys) {
    jdbc.call(c -> c.prepareCall("{call cb_call(?)}"), null);
    jdbc.update(con -> { var ps = con.prepareStatement("insert into cb_update(a) values (1)", 1); return ps; }, keys);
    jdbc.execute((ConnectionCallback<Void>) con -> { con.createStatement().execute("delete from cb_execute"); return null; });
    jdbc.execute((StatementCallback<Boolean>) st -> st.execute("delete from cb_stmt"));
    jdbc.query("select * from plain", rs -> { rs.prepareStatement("select * from not_a_connection"); });
    session.doWork(connection -> connection.prepareStatement("select * from hib_work"));
    em.unwrap(Session.class).doReturningWork(c -> c.prepareStatement("select * from hib_ret"));
  }
}
`,
    });
    expect(ids(edges)).toEqual(sql("j", "proc:cb_call", "cb_update", "cb_execute", "cb_stmt", "plain", "hib_work", "hib_ret"));
  });

  it("kotlin: use { it }, nested use, SAM constructors", async () => {
    const { edges } = await scanJvm({
      "k/src/K.kt": `import java.sql.DriverManager
import javax.sql.DataSource
import org.springframework.jdbc.core.ConnectionCallback
import org.springframework.jdbc.core.JdbcTemplate
class K(private val ds: DataSource, private val jdbc: JdbcTemplate) {
  fun a() = ds.connection.use { it.prepareStatement("select * from k_it").use { it.executeQuery() } }
  fun b() = ds.getConnection().use { c -> c.createStatement().use { s -> s.executeQuery("select * from k_nested") } }
  fun c(u: String) = DriverManager.getConnection(u).use { c -> c.prepareCall("{call k_proc(?)}") }
  fun d() = jdbc.execute(ConnectionCallback { con -> con.prepareStatement("select * from k_sam") })
  fun e() = jdbc.update({ con -> con.prepareStatement("insert into k_update values (1)") }, null)
}
`,
    });
    expect(ids(edges)).toEqual(sql("k", "k_it", "k_nested", "proc:k_proc", "k_sam", "k_update"));
  });

  it("inherited connection helpers, trimIndent SQL, apply in the chain", async () => {
    const { edges } = await scanJvm({
      "j/src/Dao.java": 'package d;\nclass Dao extends Base { void f() throws Exception { getConnection().prepareStatement("select * from inherited_conn"); } }\n',
      "j/src/Base.java": "package d;\nimport java.sql.Connection;\nabstract class Base { protected Connection getConnection() { return null; } }\n",
      "k/src/K.kt": `import javax.sql.DataSource
class K(private val ds: DataSource) {
  fun a() = ds.connection.use { c ->
    val sql = """
      update k_trim set a = 1
    """.trimIndent()
    c.createStatement().executeUpdate(sql)
  }
  fun b() = ds.connection.apply { autoCommit = false }.prepareStatement("""
      |select * from k_margin
    """.trimMargin())
}
`,
    });
    expect(edges).toEqual([
      "service:j|queries|db:sql:inherited_conn (exact)",
      "service:k|queries|db:sql:k_margin (exact)",
      "service:k|queries|db:sql:k_trim (inferred)",
    ]);
  });

  it("unresolvable SQL is dynamic; negative: unrelated pools and callbacks", async () => {
    const { edges } = await scanJvm({
      "d/src/D.java": 'import javax.sql.DataSource;\nclass D { DataSource ds; void f(String q) throws Exception { ds.getConnection().prepareStatement(q); } }\n',
      "n/src/N.java": 'import lib.Pool;\nimport lib.DataSource;\nclass N { Pool pool; DataSource ds; void f() { pool.getConnection().prepareStatement("select * from a"); ds.getConnection().createStatement().executeQuery("select * from b"); pool.call(c -> c.prepareCall("{call p(?)}")); open().prepareStatement("select * from c"); } lib.Conn open() { return null; } }\n',
      "n/src/N.kt": 'import lib.Pool\nclass N(private val pool: Pool) {\n  fun f() = pool.connection.use { it.prepareStatement("select * from d") }\n}\n',
    });
    expect(edges).toEqual(["service:d|queries|db:sql:<dynamic> (dynamic)"]);
  });
});

describe("jvm: lexical scopes", () => {
  it("java: one name, different types per method; parameters and locals shadow fields", async () => {
    const { edges } = await scanJvm({
      "j/src/A.java": `import java.sql.Connection;
import io.nats.client.Nats;
import org.springframework.web.client.RestTemplate;
import lib.Other;
class A {
  private RestTemplate client;
  void sql(Connection c) throws Exception { c.prepareStatement("select * from by_param"); }
  void nats(io.nats.client.Connection c) { c.publish("subj", null); }
  void other(Other c) { c.prepareStatement("select * from hidden_param"); c.publish("hidden", null); }
  void field() { client.getForObject("http://x/field", String.class); }
  void shadowParam(Other client) { client.getForObject("http://x/hidden-param", String.class); }
  void shadowLocal() { Other client = new Other(); client.getForObject("http://x/hidden-local", String.class); this.client.getForObject("http://x/this", String.class); }
  void blocks() {
    { Other client = null; client.getForObject("http://x/hidden-block", String.class); }
    client.getForObject("http://x/after-block", String.class);
  }
  void lambda(java.util.List<Other> all) { all.forEach(client -> client.getForObject("http://x/hidden-lambda", String.class)); }
}
class B { Other client; void f() { client.getForObject("http://x/hidden-class", String.class); } }
`,
    });
    expect(edges).toEqual([
      "service:j|http_call|http:GET:/after-block (exact)",
      "service:j|http_call|http:GET:/field (exact)",
      "service:j|http_call|http:GET:/this (exact)",
      "service:j|queries|db:sql:by_param (exact)",
    ]);
  });

  it("kotlin: the same, with lambda parameters", async () => {
    const { edges } = await scanJvm({
      "k/src/A.kt": `import java.sql.Connection
import org.springframework.web.client.RestTemplate
import lib.Other
class A(private val client: RestTemplate) {
  fun field() = client.getForObject("http://x/field", String::class.java)
  fun param(client: Other) = client.getForObject("http://x/hidden-param", String::class.java)
  fun local() {
    val client = Other()
    client.getForObject("http://x/hidden-local", String::class.java)
    this.client.getForObject("http://x/this", String::class.java)
  }
  fun lambda(all: List<Other>) = all.forEach { client -> client.getForObject("http://x/hidden-lambda", String::class.java) }
  fun one(c: Connection) = c.prepareStatement("select * from one")
  fun two(c: Other) = c.prepareStatement("select * from two")
}
class B(private val client: Other) {
  fun f() = client.getForObject("http://x/hidden-class", String::class.java)
}
`,
    });
    expect(edges).toEqual(["service:k|http_call|http:GET:/field (exact)", "service:k|http_call|http:GET:/this (exact)", "service:k|queries|db:sql:one (exact)"]);
  });

  it("values: a local `sql` per method, shadowed constants, appended strings, injected values", async () => {
    const { edges } = await scanJvm({
      "j/src/A.java": `import org.springframework.beans.factory.annotation.Value;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.kafka.core.KafkaTemplate;
class A {
  static final String TABLE = "select * from const_t";
  JdbcTemplate jdbc; KafkaTemplate<String, String> kafka;
  private final String topic;
  A(@Value("\${t:cfg-topic}") String topic) { this.topic = topic; }
  void a() { String sql = "select * from m_a"; jdbc.update(sql); }
  void b() { String sql = "select * from m_b"; jdbc.update(sql); }
  void c(String TABLE) { jdbc.update(TABLE); }
  void d() { jdbc.update(TABLE); }
  void e() { kafka.send(topic, "x"); }
}
`,
      "k/src/K.kt": `import org.springframework.jdbc.core.JdbcTemplate
class K(private val jdbc: JdbcTemplate) {
  fun a() { val sql = "select * from k_a"; jdbc.update(sql) }
  fun b() { val sql = "select * from k_b"; jdbc.update(sql) }
}
`,
    });
    expect(edges).toEqual([
      "service:j|publishes|kafka:cfg-topic (inferred)",
      "service:j|queries|db:sql:<dynamic> (dynamic)",
      "service:j|queries|db:sql:const_t (inferred)",
      "service:j|queries|db:sql:m_a (inferred)",
      "service:j|queries|db:sql:m_b (inferred)",
      "service:k|queries|db:sql:k_a (inferred)",
      "service:k|queries|db:sql:k_b (inferred)",
    ]);
  });

  it("inherited fields, fields assigned in the constructor, companion objects", async () => {
    const { edges } = await scanJvm({
      "j/src/A.java": `import org.springframework.web.client.*;
abstract class Base { protected RestTemplate http; }
class A extends Base { void f() { http.getForObject("http://x/inherited", String.class); } }
class C {
  private final RestClient client;
  C(RestClient.Builder builder) { this.client = builder.baseUrl("http://x/base").build(); }
  void f() { client.get().uri("/ctor").retrieve(); }
}
`,
      "k/src/K.kt": `import org.springframework.web.client.RestTemplate
class K {
  fun f() = http.getForObject("http://x/companion", String::class.java)
  companion object {
    private val http = RestTemplate()
  }
}
`,
    });
    expect(edges).toEqual([
      "service:j|http_call|http:GET:/base/ctor (exact)",
      "service:j|http_call|http:GET:/inherited (exact)",
      "service:k|http_call|http:GET:/companion (exact)",
    ]);
  });
});

describe("jvm: Spring StoredProcedure subclasses", () => {
  it("java + kotlin: super(ds, name), setSql, constants, intermediate base class, anonymous, GenericStoredProcedure", async () => {
    const { edges } = await scanJvm({
      "j/src/A.java": `package a;
import javax.sql.DataSource;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.object.StoredProcedure;
class A extends StoredProcedure { A(DataSource ds) { super(ds, "BANK.POST_TX"); compile(); } }
class B extends StoredProcedure { static final String NAME = "const_proc"; B(JdbcTemplate t) { super(t, NAME); } }
class C extends StoredProcedure { C(DataSource ds) { setDataSource(ds); setSql("set_sql"); setFunction(true); } }
class D extends StoredProcedure { D(DataSource ds, String name) { super(ds, name); } }
abstract class Base extends StoredProcedure { Base(String proc, DataSource ds) { super(ds, proc); } }
`,
      "j/src/E.java": 'package a;\nimport javax.sql.DataSource;\nclass E extends Base { E(DataSource ds) { super("via_base", ds); } }\n',
      "j/src/G.java": 'import org.springframework.jdbc.object.*;\nclass G { void f(javax.sql.DataSource ds) { GenericStoredProcedure p = new GenericStoredProcedure(); p.setSql("generic"); new StoredProcedure(ds, "anon") {}; } }\n',
      "k/src/K.kt": `import javax.sql.DataSource
import org.springframework.jdbc.\`object\`.StoredProcedure
class K(ds: DataSource) : StoredProcedure(ds, "kt_proc") {
  init { compile() }
}
class L(ds: DataSource) : StoredProcedure() {
  init {
    setSql("kt_set")
  }
}
`,
      "n/src/N.java": 'import lib.StoredProcedure;\nclass N extends StoredProcedure { N(Object ds) { super(ds, "nope"); setSql("nope"); } }\n',
    });
    expect(edges).toEqual(
      [
        ...sql("j", "proc:bank.post_tx", "proc:set_sql", "proc:via_base", "proc:generic", "proc:anon").map((e) => `${e} (exact)`),
        "service:j|queries|db:sql:proc:const_proc (inferred)",
        "service:j|queries|db:sql:proc:<dynamic> (dynamic)",
        ...sql("k", "proc:kt_proc", "proc:kt_set").map((e) => `${e} (exact)`),
      ].sort(),
    );
  });
});
