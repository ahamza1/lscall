import { describe, expect, it } from "vitest";
import { scanJvm } from "./helpers/jvm.js";

describe("jvm: stored procedures", () => {
  it("prepareCall, call text, SimpleJdbcCall, JPA, @Procedure; no bogus table", async () => {
    const { edges } = await scanJvm({
      "p/src/A.java": `import java.sql.*;
import javax.sql.DataSource;
import jakarta.persistence.*;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.core.simple.SimpleJdbcCall;
class A {
  static final String PROC = "const_proc";
  EntityManager em; JdbcTemplate jdbc; DataSource ds;
  void f(Connection c, String name, String sql) throws Exception {
    CallableStatement a = c.prepareCall("{call dbo.Ship_Order(?, ?)}");
    c.prepareCall("{? = call move_from(?)}");
    c.prepareCall("{call " + PROC + "(?)}");
    c.prepareCall("{call " + name + "(?)}");
    ds.getConnection().prepareCall("CALL sales.recalc(?)");
    jdbc.update("CALL purge(?)", 1);
    jdbc.execute(sql);
    c.prepareStatement("EXEC nightly").execute();
    c.prepareStatement("SELECT * FROM invoices").executeQuery();
    new SimpleJdbcCall(jdbc).withProcedureName("simple").withSchemaName("sales").execute();
    SimpleJdbcCall call = new SimpleJdbcCall(ds).withFunctionName("fn");
    em.createStoredProcedureQuery("jpa_proc");
    em.createNativeQuery("call native_proc()");
  }
}
`,
      "p/src/E.java": 'import jakarta.persistence.*;\n@Entity @Table(name = "e")\n@NamedStoredProcedureQueries({@NamedStoredProcedureQuery(name = "E.x", procedureName = "named_proc")})\nclass E {}\n',
      "p/src/R.java": 'import org.springframework.data.jpa.repository.*;\nimport org.springframework.data.jpa.repository.query.Procedure;\ninterface R extends JpaRepository<E, Long> { @Procedure("ann_proc") void a(); @Procedure(procedureName = "ann2") void b(); @Procedure void by_name(); @Procedure(name = "E.x") void c(); }\n',
    });
    const proc = (n: string, c = "exact") => `service:p|queries|db:sql:proc:${n} (${c})`;
    expect(edges).toEqual(
      [
        "service:p|queries|db:sql:<dynamic> (dynamic)",
        "service:p|queries|db:sql:e (exact)",
        "service:p|queries|db:sql:invoices (exact)",
        proc("<dynamic>", "dynamic"),
        proc("ship_order"),
        proc("move_from"),
        proc("const_proc", "inferred"),
        proc("sales.recalc"),
        proc("purge"),
        proc("nightly"),
        proc("sales.simple"),
        proc("fn"),
        proc("jpa_proc"),
        proc("native_proc"),
        proc("named_proc"),
        proc("ann_proc"),
        proc("ann2"),
        proc("by_name", "inferred"),
      ].sort(),
    );
  });

  it("kotlin; negative: prepareCall / withProcedureName of another library", async () => {
    const { edges } = await scanJvm({
      "k/src/K.kt": `import java.sql.Connection
import org.springframework.jdbc.core.simple.SimpleJdbcCall
fun f(c: Connection, ds: Any) {
  c.prepareCall("{call kt_proc(?)}").use { it.execute() }
  SimpleJdbcCall(ds).withSchemaName("s").withProcedureName("p")
}
`,
      "n/src/N.java": 'import lib.*;\nclass N { void f(Phone c) { c.prepareCall("{call home(?)}"); new SimpleJdbcCall(c).withProcedureName("p"); } }\n',
    });
    expect(edges).toEqual(["service:k|queries|db:sql:proc:kt_proc (exact)", "service:k|queries|db:sql:proc:s.p (exact)"]);
  });
});

describe("jvm: Elasticsearch, Twilio, SendGrid", () => {
  it("java API client, high level client, Spring Data repository", async () => {
    const { edges } = await scanJvm({
      "e/src/A.java": `import co.elastic.clients.elasticsearch.ElasticsearchClient;
import co.elastic.clients.elasticsearch.core.*;
import org.elasticsearch.client.RestHighLevelClient;
import org.elasticsearch.action.search.SearchRequest;
import org.elasticsearch.action.index.IndexRequest;
class A {
  ElasticsearchClient es; RestHighLevelClient old; ProductSearch search;
  void f(Object doc) throws Exception {
    es.search(s -> s.index("products").query(q -> q.matchAll(m -> m)), Object.class);
    es.index(i -> i.index("Audit").id("1").document(doc));
    es.bulk(b -> b.operations(op -> op.index(idx -> idx.index("bulk").document(doc))));
    es.get(GetRequest.of(g -> g.index("of").id("1")), Object.class);
    SearchRequest r = new SearchRequest("legacy");
    old.search(r, null);
    old.index(new IndexRequest("legacy-w").id("1"), null);
    es.delete(d -> d.index(name()));
    search.findAll();
  }
}
`,
      "e/src/P.java": 'import org.springframework.data.elasticsearch.annotations.Document;\n@Document(indexName = "catalog") class P {}\n',
      "e/src/ProductSearch.java": "import org.springframework.data.elasticsearch.repository.ElasticsearchRepository;\ninterface ProductSearch extends ElasticsearchRepository<P, String> {}\n",
      "k/src/K.kt": 'import co.elastic.clients.elasticsearch.ElasticsearchClient\nclass K(private val es: ElasticsearchClient) {\n  fun f() = es.search({ s -> s.index("kt") }, Any::class.java)\n}\n',
      "n/src/N.java": 'import lib.ElasticsearchClient;\nclass N { ElasticsearchClient es; void f() { es.search("x"); } }\n',
    });
    expect(edges).toEqual([
      "service:e|queries|db:elastic:catalog (exact)",
      "service:e|reads_from|db:elastic:legacy (exact)",
      "service:e|reads_from|db:elastic:of (exact)",
      "service:e|reads_from|db:elastic:products (exact)",
      "service:e|writes_to|db:elastic:<dynamic> (dynamic)",
      "service:e|writes_to|db:elastic:audit (exact)",
      "service:e|writes_to|db:elastic:bulk (exact)",
      "service:e|writes_to|db:elastic:legacy-w (exact)",
      "service:k|reads_from|db:elastic:kt (exact)",
    ]);
  });

  it("Twilio and SendGrid", async () => {
    const { edges } = await scanJvm({
      "t/src/A.java": 'import com.twilio.Twilio;\nimport com.twilio.rest.api.v2010.account.Message;\nimport com.twilio.type.PhoneNumber;\nclass A { void f() { Twilio.init("a", "b"); Message.creator(new PhoneNumber("1"), new PhoneNumber("2"), "x").create(); } }\n',
      "s/src/A.java": 'import com.sendgrid.*;\nclass A { void f(Request r) throws Exception { SendGrid sg = new SendGrid("k"); sg.api(r); } }\n',
      "c/src/A.java": 'import com.sendgrid.SendGrid;\nclass A { void f(Object r) throws Exception { new SendGrid("k").api(r); } }\n',
      "k/src/K.kt": 'import com.twilio.rest.api.v2010.account.Call\nimport com.sendgrid.SendGrid\nfun f(r: Any) {\n  Call.creator(null, null, null).create()\n  SendGrid("k").api(r)\n}\n',
      "n/src/A.java": 'import lib.Message;\nclass A { void f() { Message.creator("x").create(); } }\n',
    });
    expect(edges).toEqual([
      "service:c|http_call|saas:sendgrid (exact)",
      "service:k|http_call|saas:sendgrid (exact)",
      "service:k|http_call|saas:twilio (exact)",
      "service:s|http_call|saas:sendgrid (exact)",
      "service:t|http_call|saas:twilio (exact)",
    ]);
  });
});

describe("jvm: Ktor", () => {
  it("server: nested routes, methods, extension functions across files, type-safe routes as gaps", async () => {
    const { edges, gaps } = await scanJvm({
      "k/src/main/kotlin/App.kt": `package a
import io.ktor.client.HttpClient
import io.ktor.http.HttpMethod
import io.ktor.server.application.*
import io.ktor.server.routing.*
const val BASE = "/base"
fun Application.module(http: Repo) {
  routing {
    get("/health") { call.respond("ok") }
    route("/api") {
      authenticate("jwt") {
        orders()
        get { call.respond(http.get("/nope")) }
      }
      route("/m", HttpMethod.Put) { handle { } }
      method(HttpMethod.Patch) { handle { } }
      get<Articles> { }
    }
    route(BASE) { delete("{path...}") { } }
  }
}
`,
      "k/src/main/kotlin/Orders.kt": `package a
import io.ktor.server.routing.Route
import io.ktor.server.routing.get
import io.ktor.server.routing.post
import io.ktor.server.routing.route
fun Route.orders() {
  route("/orders") {
    get("/{id}") { }
    lines()
  }
}
fun Route.lines() {
  post("/{id}/lines/{n?}") { }
}
fun Route.lost() {
  get("/lost") { }
}
`,
      "n/src/N.kt": 'import my.dsl.*\nfun f() {\n  routing {\n    get("/x") { }\n  }\n}\n',
    });
    expect(edges).toEqual([
      "http:DELETE:/base/{path}|http_call|service:k (inferred)",
      "http:GET:/api/orders/{id}|http_call|service:k (exact)",
      "http:GET:/api|http_call|service:k (exact)",
      "http:GET:/health|http_call|service:k (exact)",
      "http:GET:/lost|http_call|service:k (inferred)",
      "http:PATCH:/api|http_call|service:k (exact)",
      "http:POST:/api/orders/{id}/lines/{n}|http_call|service:k (exact)",
      "http:PUT:/api/m|http_call|service:k (exact)",
    ]);
    expect(await gaps()).toEqual([expect.stringContaining("get<Articles>")]);
  });

  it("client: verbs, block URL, defaultRequest base, request { method }, unresolved URL", async () => {
    const { edges } = await scanJvm({
      "c/src/C.kt": `import io.ktor.client.*
import io.ktor.client.engine.cio.CIO
import io.ktor.client.request.*
import io.ktor.http.*
class C(private val injected: HttpClient, private val cache: Cache) {
  private val client = HttpClient(CIO) {
    defaultRequest { url("http://orders:8080/api/") }
  }
  suspend fun f(id: String, u: Any) {
    injected.get("http://stock/items").body<String>()
    injected.post("http://stock/items/$id") {
      setBody("x")
    }
    injected.request("http://stock/any") { method = HttpMethod.Put }
    injected.delete { url("http://stock/block") }
    client.get("orders")
    client.get("/root")
    injected.get(build(u))
    cache.get("/nope")
  }
}
`,
    });
    expect(edges).toEqual([
      "service:c|http_call|http:ANY:<dynamic> (dynamic)",
      "service:c|http_call|http:DELETE:/block (exact)",
      "service:c|http_call|http:GET:/api/orders (exact)",
      "service:c|http_call|http:GET:/items (exact)",
      "service:c|http_call|http:GET:/root (exact)",
      "service:c|http_call|http:POST:/items/{id} (inferred)",
      "service:c|http_call|http:PUT:/any (exact)",
    ]);
  });
});
