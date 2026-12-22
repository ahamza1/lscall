import { describe, expect, it } from "vitest";
import { scanJvm, withPart } from "./helpers/jvm.js";

const RES = "src/main/resources/application.properties";

describe("jvm: JAX-RS routes", () => {
  it.each(["jakarta", "javax"])("java, %s.ws.rs: class + method @Path, no method @Path, regex params, arrays of verbs", async (ns) => {
    const { edges, graph } = await scanJvm({
      "s/src/main/java/a/OrderResource.java": `package a;
import ${ns}.ws.rs.*;
@Path("/orders")
public class OrderResource {
  @GET public String list() { return ""; }
  @GET @Path("/{id: \\\\d+}") public String get(@PathParam("id") long id) { return ""; }
  @POST @Path("{id}/lines/{line:[a-z]{2}}") public void add() {}
  @DELETE @Path("/{path:.+}") public void del() {}
  @HEAD public void head() {}
  String helper() { return ""; }
}
`,
    });
    expect(edges).toEqual([
      "http:DELETE:/orders/{path}|http_call|service:s (exact)",
      "http:GET:/orders/{id}|http_call|service:s (exact)",
      "http:GET:/orders|http_call|service:s (exact)",
      "http:HEAD:/orders|http_call|service:s (exact)",
      "http:POST:/orders/{id}/lines/{line}|http_call|service:s (exact)",
    ]);
    expect(graph.nodesById["http:GET:/orders"].locations[0]).toMatchObject({ line: 5 });
  });

  it("kotlin: explicit and aliased imports, constants of another class", async () => {
    const { edges } = await scanJvm({
      "k/src/main/kotlin/a/Paths.kt": 'package a\nobject Paths {\n  const val ITEMS = "/items"\n}\n',
      "k/src/main/kotlin/a/R.kt": `package a
import jakarta.ws.rs.GET
import jakarta.ws.rs.PUT
import jakarta.ws.rs.Path as Route
@Route(Paths.ITEMS)
class R(private val s: Any) {
  @GET
  suspend fun all(): String = ""
  @PUT
  @Route("/{id}")
  fun put(id: String) {}
}
`,
    });
    expect(edges).toEqual(["http:GET:/items|http_call|service:k (inferred)", "http:PUT:/items/{id}|http_call|service:k (inferred)"]);
  });

  it("@ApplicationPath, quarkus.http.root-path; quarkus.rest.path only without an application class", async () => {
    const R = 'package a;\nimport jakarta.ws.rs.*;\n@Path("x")\npublic class R { @GET public void g() {} }\n';
    const { edges } = await scanJvm({
      "one/src/main/java/a/App.java": 'package a;\nimport jakarta.ws.rs.ApplicationPath;\nimport jakarta.ws.rs.core.Application;\n@ApplicationPath("/api")\npublic class App extends Application {}\n',
      "one/src/main/java/a/R.java": R,
      "root/src/main/java/a/App.java": 'package a;\nimport jakarta.ws.rs.ApplicationPath;\n@ApplicationPath("api")\npublic class App extends jakarta.ws.rs.core.Application {}\n',
      "root/src/main/java/a/R.java": R,
      [`root/${RES}`]: "quarkus.http.root-path=/shop\nquarkus.rest.path=/ignored\n%dev.quarkus.http.root-path=/dev\n",
      "rest/src/main/java/a/R.java": R,
      [`rest/${RES}`]: "quarkus.resteasy-reactive.path=/v2\n",
      "plain/src/main/java/a/R.java": R,
    });
    expect(edges).toEqual([
      "http:GET:/api/x|http_call|service:one (exact)",
      "http:GET:/shop/api/x|http_call|service:root (inferred)",
      "http:GET:/v2/x|http_call|service:rest (inferred)",
      "http:GET:/x|http_call|service:plain (exact)",
    ]);
  });

  it("an unresolvable segment is inferred with a reason", async () => {
    const { edges, graph } = await scanJvm({
      "s/src/A.java": 'import jakarta.ws.rs.*;\nimport lib.Base;\n@Path(Base.ROOT)\nclass A { @GET @Path("/a") void a() {} }\n@Path("/v" )\nclass B { @GET @Path("/b/" + Base.TAIL) void b() {} }\n',
    });
    expect(edges).toEqual(["http:GET:/a|http_call|service:s (inferred)", "http:GET:/v/b/{TAIL}|http_call|service:s (inferred)"]);
    for (const e of Object.values(graph.edgesById)) expect(e.ambiguityReason).toBeTruthy();
  });

  it("annotations on an interface (other file, other module) and on a generic base class", async () => {
    const { edges } = await scanJvm({
      "api/src/main/java/api/StockApi.java": `package api;
import jakarta.ws.rs.*;
@Path("/stock")
public interface StockApi {
  @GET @Path("/{sku}") String get(@PathParam("sku") String sku);
  @POST void add(String body);
}
`,
      "svc/src/main/java/svc/StockResource.java": `package svc;
import api.StockApi;
public class StockResource implements StockApi {
  @Override public String get(String sku) { return ""; }
  @Override public void add(String body) {}
}
`,
      "svc/src/main/java/svc/Crud.java": 'package svc;\nimport jakarta.ws.rs.*;\npublic abstract class Crud<T> {\n  @GET public T list() { return null; }\n  @DELETE @Path("/{id}") public void del(String id) {}\n}\n',
      "svc/src/main/java/svc/Carts.java": 'package svc;\nimport jakarta.ws.rs.Path;\n@Path("/carts")\npublic class Carts extends Crud<String> {}\n',
      "kt/src/main/kotlin/kt/R.kt": "package kt\nimport api.StockApi\nclass R : StockApi {\n  override fun get(sku: String): String = \"\"\n  override fun add(body: String) {}\n}\n",
    });
    expect(edges).toEqual([
      "http:DELETE:/carts/{id}|http_call|service:svc (exact)",
      "http:GET:/carts|http_call|service:svc (exact)",
      "http:GET:/stock/{sku}#kt|http_call|service:kt (exact)",
      "http:GET:/stock/{sku}#svc|http_call|service:svc (exact)",
      "http:POST:/stock#kt|http_call|service:kt (exact)",
      "http:POST:/stock#svc|http_call|service:svc (exact)",
    ]);
  });

  it("sub-resource locators are reported, not guessed", async () => {
    const { edges, gaps } = await scanJvm({
      "s/src/A.java": 'import jakarta.ws.rs.*;\n@Path("/a")\nclass A { @Path("/{id}/lines") public Lines lines() { return new Lines(); } }\n',
      "s/src/Lines.java": 'import jakarta.ws.rs.*;\nclass Lines { @GET @Path("/x") public String all() { return ""; } }\n',
    });
    expect(edges).toEqual([]);
    expect(await gaps()).toEqual([expect.stringContaining("Lines has no @Path"), expect.stringContaining("sub-resource locator A.lines()")]);
  });

  it("negative: same annotation names of another library", async () => {
    const { edges } = await scanJvm({
      "s/src/Api.java": 'import retrofit2.http.GET;\nimport retrofit2.http.Path;\ninterface Api { @GET("/users/{id}") Object u(@Path("id") String id); }\n@lib.Path("/x") class C { @lib.GET void g() {} }\n',
      "s/src/K.kt": 'import my.routing.*\n@Path("/x")\nclass K {\n  @GET\n  fun g() {}\n}\n',
    });
    expect(edges).toEqual([]);
  });
});

describe("jvm: MicroProfile REST clients", () => {
  const CLIENT = (attrs: string, path = '@Path("/stock")') => `package a;
import jakarta.ws.rs.*;
import org.eclipse.microprofile.rest.client.inject.RegisterRestClient;
${path}
@RegisterRestClient${attrs}
public interface StockClient {
  @GET @Path("/items") String items();
  @POST String reserve(String body);
}
`;
  it("configKey, FQCN, mp-rest and baseUri; never a server route", async () => {
    const { edges, graph } = await scanJvm({
      "key/src/main/java/a/StockClient.java": CLIENT('(configKey = "stock")'),
      [`key/${RES}`]: "quarkus.rest-client.stock.url=${STOCK_URL:http://stock:8080/api}\n%dev.quarkus.rest-client.stock.url=http://localhost/dev\n",
      "fq/src/main/java/a/StockClient.java": CLIENT(""),
      [`fq/${RES}`]: 'quarkus.rest-client."a.StockClient".url=http://stock/fq\n',
      "mp/src/main/java/a/StockClient.java": CLIENT(""),
      "mp/src/main/resources/META-INF/microprofile-config.properties": "a.StockClient/mp-rest/url=http://stock/mp\n",
      "uri/src/main/java/a/StockClient.java": CLIENT('(baseUri = "http://stock:80/u")'),
      "none/src/main/java/a/StockClient.java": CLIENT(""),
    });
    expect(edges).toEqual([
      "service:fq|http_call|http:GET:/fq/stock/items (inferred)",
      "service:fq|http_call|http:POST:/fq/stock (inferred)",
      "service:key|http_call|http:GET:/api/stock/items (inferred)",
      "service:key|http_call|http:POST:/api/stock (inferred)",
      "service:mp|http_call|http:GET:/mp/stock/items (inferred)",
      "service:mp|http_call|http:POST:/mp/stock (inferred)",
      "service:none|http_call|http:GET:/stock/items (inferred)",
      "service:none|http_call|http:POST:/stock (inferred)",
      "service:uri|http_call|http:GET:/u/stock/items (exact)",
      "service:uri|http_call|http:POST:/u/stock (exact)",
    ]);
    expect(graph.edgesById["service:key|http_call|http:POST:/api/stock"].resolvedFrom).toEqual([`key/${RES}:1`]);
    expect(graph.edgesById["service:none|http_call|http:POST:/stock"].ambiguityReason).toContain("not configured");
  });

  it("%prod beats the default, env spelling as fallback, YAML", async () => {
    const { edges } = await scanJvm({
      "p/src/main/java/a/StockClient.java": CLIENT('(configKey = "stock")'),
      "p/src/main/resources/application.yml": 'quarkus:\n  rest-client:\n    stock:\n      url: http://x/default\n"%prod":\n  quarkus:\n    rest-client:\n      stock:\n        url: http://x/prod\n',
      "e/src/main/java/a/StockClient.java": CLIENT('(configKey = "stock")'),
      "e/.env": "QUARKUS_REST_CLIENT_STOCK_URL=http://x/env\n",
    });
    expect(withPart(edges, "POST")).toEqual(["service:e|http_call|http:POST:/env/stock (inferred)", "service:p|http_call|http:POST:/prod/stock (inferred)"]);
  });

  it("kotlin interface; a class implementing a client interface is not a route; RestClientBuilder", async () => {
    const { edges } = await scanJvm({
      "k/src/main/kotlin/a/C.kt": `package a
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
`,
      "k/src/main/kotlin/a/Fake.kt": 'package a\nclass FakePrices : Prices {\n  override fun current() = "1"\n}\n',
      "b/src/B.java": `import jakarta.ws.rs.*;
import org.eclipse.microprofile.rest.client.RestClientBuilder;
import java.net.URI;
interface Tax { @GET @Path("/tax") String tax(); }
class B { Tax t = RestClientBuilder.newBuilder().baseUri(URI.create("http://tax/v1")).build(Tax.class); }
`,
    });
    expect(edges).toEqual(["service:b|http_call|http:GET:/v1/tax (exact)", "service:k|http_call|http:GET:/prices/current (exact)"]);
  });
});

describe("jvm: reactive messaging", () => {
  it("java: topics from mp.messaging, channel name as default, several connectors", async () => {
    const { edges } = await scanJvm({
      "m/src/main/java/a/M.java": `package a;
import org.eclipse.microprofile.reactive.messaging.*;
import io.smallrye.reactive.messaging.MutinyEmitter;
import io.smallrye.mutiny.Multi;
import jakarta.inject.Inject;
class M {
  @Inject @Channel("orders-out") Emitter<String> orders;
  @Channel("mails") MutinyEmitter<String> mails;
  @Channel("prices") Multi<String> prices;
  @Incoming("payments") void pay(String s) {}
  @Incoming("many") @Outgoing("jobs") String relay(String s) { return s; }
  @Incoming("legacy") void legacy(String s) {}
}
`,
      [`m/${RES}`]: `mp.messaging.outgoing.orders-out.connector=smallrye-kafka
mp.messaging.outgoing.orders-out.topic=\${ORDERS_TOPIC:orders-topic}
%dev.mp.messaging.outgoing.orders-out.topic=dev-topic
mp.messaging.outgoing.mails.connector=smallrye-rabbitmq
mp.messaging.outgoing.mails.exchange.name=mail-x
mp.messaging.incoming.prices.connector=smallrye-kafka
mp.messaging.incoming.payments.connector=smallrye-rabbitmq
mp.messaging.incoming.payments.queue.name=payments-q
mp.messaging.incoming.many.connector=smallrye-kafka
mp.messaging.incoming.many.topics=a,b
mp.messaging.outgoing.jobs.connector=smallrye-amqp
mp.messaging.outgoing.jobs.address=queue://jobs
mp.messaging.incoming.legacy.connector=smallrye-jms
mp.messaging.incoming.legacy.destination=legacy.in
`,
    });
    expect(edges).toEqual([
      "kafka:a|consumes|service:m (inferred)",
      "kafka:b|consumes|service:m (inferred)",
      "kafka:prices|consumes|service:m (inferred)",
      "queue:jms:legacy.in|consumes|service:m (inferred)",
      "queue:rabbitmq:payments-q|consumes|service:m (inferred)",
      "service:m|publishes|kafka:orders-topic (inferred)",
      "service:m|publishes|queue:jms:jobs (inferred)",
      "service:m|publishes|queue:rabbitmq:mail-x (inferred)",
    ]);
  });

  it("in-memory channels are not topics; an unattached channel uses the build file's connector, else is dynamic", async () => {
    const { edges, graph } = await scanJvm({
      "mem/src/A.java": 'import org.eclipse.microprofile.reactive.messaging.*;\nclass A { @Outgoing("local") String a() { return ""; } }\n',
      "mem/src/B.java": 'import org.eclipse.microprofile.reactive.messaging.*;\nclass B { @Incoming("local") void b(String s) {} }\n',
      "dep/pom.xml": "<project><artifactId>dep</artifactId><dependencies><dependency><artifactId>quarkus-messaging-kafka</artifactId></dependency></dependencies></project>",
      "dep/src/main/kotlin/K.kt": `import org.eclipse.microprofile.reactive.messaging.Channel
import org.eclipse.microprofile.reactive.messaging.Emitter
import org.eclipse.microprofile.reactive.messaging.Incoming
class K {
  @Inject
  @field:Channel("shipments")
  lateinit var out: Emitter<String>
  @Incoming("returns")
  fun on(s: String) {}
}
class P(@Channel("audit") private val audit: Emitter<String>)
`,
      "unk/src/U.java": 'import org.eclipse.microprofile.reactive.messaging.*;\nclass U { @Incoming("x") void b(String s) {} }\n',
      "bad/src/U.java": `import org.eclipse.microprofile.reactive.messaging.*;\nclass U { @Incoming("x") void b(String s) {} }\n`,
      [`bad/${RES}`]: "mp.messaging.incoming.x.connector=smallrye-kafka\nmp.messaging.incoming.x.topic=${NOPE}\n",
    });
    expect(edges).toEqual([
      "kafka:<dynamic>|consumes|service:bad (dynamic)",
      "kafka:<dynamic>|consumes|service:unk (dynamic)",
      "kafka:returns|consumes|service:dep (inferred)",
      "service:dep|publishes|kafka:audit (inferred)",
      "service:dep|publishes|kafka:shipments (inferred)",
    ]);
    expect(graph.edgesById["kafka:<dynamic>|consumes|service:bad"].ambiguityReason).toContain("NOPE");
  });

  it("negative: annotations of another package", async () => {
    const { edges } = await scanJvm({ "n/src/N.java": 'import my.bus.*;\nclass N { @Incoming("x") void a() {} @Channel("y") Emitter<String> e; }\n' });
    expect(edges).toEqual([]);
  });
});

describe("jvm: Panache", () => {
  it("java active record + repository (qualified and inherited calls)", async () => {
    const { edges } = await scanJvm({
      "p/src/main/java/a/Order.java": `package a;
import io.quarkus.hibernate.orm.panache.PanacheEntity;
import jakarta.persistence.*;
@Entity @Table(name = "q_orders")
public class Order extends PanacheEntity {
  public String status;
  public static java.util.List<Order> open() { return list("status", "open"); }
}
`,
      "p/src/main/java/a/Customer.java": 'package a;\nimport jakarta.persistence.*;\n@Entity public class Customer { @Id Long id; }\n',
      "p/src/main/java/a/CustomerRepository.java": `package a;
import io.quarkus.hibernate.orm.panache.PanacheRepositoryBase;
public class CustomerRepository implements PanacheRepositoryBase<Customer, Long> {
  Customer byName(String n) { return find("name", n).firstResult(); }
}
`,
      "p/src/main/java/b/S.java": `package b;
import a.Order;
import a.CustomerRepository;
class S {
  CustomerRepository customers;
  void f() {
    Order o = new Order();
    o.persist();
    Order.find("status", "x").list();
    customers.deleteById(1L);
  }
}
`,
    });
    expect(edges).toEqual([
      "service:p|queries|db:sql:customer (inferred)",
      "service:p|queries|db:sql:q_orders (exact)",
      "service:p|reads_from|db:sql:customer (inferred)",
      "service:p|reads_from|db:sql:q_orders (exact)",
      "service:p|writes_to|db:sql:customer (inferred)",
      "service:p|writes_to|db:sql:q_orders (exact)",
    ]);
  });

  it("kotlin companion, base entity class, MongoDB; same entity name in two services", async () => {
    const { edges } = await scanJvm({
      "k/src/main/kotlin/a/Item.kt": `package a
import io.quarkus.hibernate.orm.panache.kotlin.PanacheCompanion
import io.quarkus.hibernate.orm.panache.kotlin.PanacheEntity
import jakarta.persistence.Entity
import jakarta.persistence.Table
@Entity
@Table(name = "items_k")
class Item : PanacheEntity() {
  companion object : PanacheCompanion<Item> {
    fun cheap() = find("price < 1")
  }
}
`,
      "k/src/main/kotlin/a/S.kt": "package a\nclass S {\n  fun f() {\n    val i = Item()\n    i.persistAndFlush()\n    Item.deleteAll()\n  }\n}\n",
      "j/src/main/java/a/Base.java": "package a;\nimport io.quarkus.hibernate.orm.panache.PanacheEntityBase;\npublic abstract class Base extends PanacheEntityBase {}\n",
      "j/src/main/java/a/Item.java": 'package a;\nimport jakarta.persistence.*;\n@Entity @Table(name = "items_j") public class Item extends Base {}\n',
      "j/src/main/java/a/S.java": "package a;\nclass S { long n() { return Item.count(); } }\n",
      "m/src/main/java/a/Person.java": 'package a;\nimport io.quarkus.mongodb.panache.PanacheMongoEntity;\nimport io.quarkus.mongodb.panache.common.MongoEntity;\n@MongoEntity(collection = "People")\npublic class Person extends PanacheMongoEntity { void s() { persist(); } static Object a() { return listAll(); } }\n',
    });
    expect(edges).toEqual([
      "service:j|queries|db:sql:items_j (exact)",
      "service:j|reads_from|db:sql:items_j (exact)",
      "service:k|queries|db:sql:items_k (exact)",
      "service:k|reads_from|db:sql:items_k (exact)",
      "service:k|writes_to|db:sql:items_k (exact)",
      "service:m|reads_from|db:mongo:people (exact)",
      "service:m|writes_to|db:mongo:people (exact)",
    ]);
  });

  it("negative: persist/find on unrelated classes", async () => {
    const { edges } = await scanJvm({
      "n/src/A.java": 'import lib.Cache;\nclass Order { static void find(String s) {} }\nclass A { Cache c; void persist() {} void f() { c.persist(); Order.find("x"); persist(); find("y"); } }\n',
    });
    expect(edges).toEqual([]);
  });
});
