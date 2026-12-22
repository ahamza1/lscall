import { describe, expect, it } from "vitest";
import { scanJvm } from "./helpers/jvm.js";

const out = (svc: string, method: string, path: string, conf = "exact") => `service:${svc}|http_call|http:${method}:${path} (${conf})`;

describe("jvm: JAX-RS client", () => {
  it.each(["jakarta", "javax"])("java, %s: chains, targets in fields and locals, builders, async, config", async (ns) => {
    const { edges } = await scanJvm({
      "j/src/main/resources/application.properties": "stock.url=http://stock/api\n",
      "j/src/main/java/A.java": `import ${ns}.ws.rs.client.*;
import ${ns}.ws.rs.core.*;
import java.net.URI;
import org.eclipse.microprofile.config.inject.ConfigProperty;
class A {
  @ConfigProperty(name = "stock.url") String url;
  private final Client client = ClientBuilder.newBuilder().build();
  private WebTarget orders;
  A() { this.orders = client.target("http://orders/v1").path("orders"); }
  void f(String id, Object body, String verb) {
    ClientBuilder.newClient().target("http://x/base").path("/one").request(MediaType.APPLICATION_JSON).get(String.class);
    orders.request().post(Entity.json(body));
    orders.path("{id}").resolveTemplate("id", id).request().header("a", "b").delete();
    WebTarget t = client.target(URI.create("http://x/uri"));
    Invocation.Builder b = t.queryParam("q", 1).request();
    b.put(Entity.json(body));
    b.method("PATCH", Entity.json(body));
    client.target(UriBuilder.fromUri("http://x").path("built")).request().async().get();
    client.target(url).path("cfg").request().buildGet().invoke();
    client.target("http://x/verb").request().method(verb);
    base().path("helper").request().head();
  }
  private WebTarget base() { return client.target("http://x/b"); }
}
`,
    });
    expect(edges).toEqual(
      [
        out("j", "GET", "/base/one"),
        out("j", "POST", "/v1/orders"),
        out("j", "DELETE", "/v1/orders/{id}", "inferred"),
        out("j", "PUT", "/uri"),
        out("j", "PATCH", "/uri"),
        out("j", "GET", "/built"),
        out("j", "GET", "/api/cfg", "inferred"),
        out("j", "ANY", "/verb", "inferred"),
        out("j", "HEAD", "/b/helper"),
      ].sort(),
    );
  });

  it("kotlin; unresolvable targets; negative: other clients", async () => {
    const { edges } = await scanJvm({
      "k/src/K.kt": `import jakarta.ws.rs.client.ClientBuilder
import jakarta.ws.rs.client.WebTarget
class K(private val injected: WebTarget) {
  private val client = ClientBuilder.newClient()
  fun f(id: String) {
    client.target("http://x/items/$id").request().get(String::class.java)
    injected.path("rel").request().get()
  }
}
`,
      "u/src/U.java": 'import jakarta.ws.rs.client.*;\nclass U { void f(Client c, String url) { c.target(url).request().get(); } }\n',
      "n/src/N.java": 'import lib.Client;\nclass N { Client c; void f() { c.target("http://x/no").path("p").request().get(); } }\n',
    });
    expect(edges).toEqual([out("k", "GET", "/items/{id}", "inferred"), out("k", "GET", "/rel", "inferred"), "service:u|http_call|http:ANY:<dynamic> (dynamic)"]);
  });

  it("RestClientBuilder and QuarkusRestClientBuilder, also through a variable", async () => {
    const { edges } = await scanJvm({
      "b/src/B.java": `import jakarta.ws.rs.*;
import io.quarkus.rest.client.reactive.QuarkusRestClientBuilder;
import org.eclipse.microprofile.rest.client.RestClientBuilder;
import java.net.URI;
interface Tax { @GET @Path("/tax") String tax(); }
interface Vat { @POST @Path("/vat") String vat(); }
class B {
  Tax t = QuarkusRestClientBuilder.newBuilder().baseUri(URI.create("http://tax/q")).build(Tax.class);
  Vat vat() {
    RestClientBuilder builder = RestClientBuilder.newBuilder();
    builder.baseUri(URI.create("http://vat/v"));
    return builder.build(Vat.class);
  }
}
`,
      "k/src/K.kt": `import jakarta.ws.rs.GET
import jakarta.ws.rs.Path
import io.quarkus.rest.client.reactive.QuarkusRestClientBuilder
import java.net.URI
interface Fx {
  @GET
  @Path("/fx")
  fun fx(): String
}
class K {
  val fx = QuarkusRestClientBuilder.newBuilder().baseUri(URI("http://fx/k")).build(Fx::class.java)
}
`,
    });
    expect(edges).toEqual([out("b", "GET", "/q/tax"), out("b", "POST", "/v/vat"), out("k", "GET", "/k/fx")]);
  });
});

describe("jvm: Ktor default request base URL", () => {
  it("follows the documented slash rules", async () => {
    const client = (v: string, base: string) => `  val ${v} = HttpClient { defaultRequest { url("${base}") } }\n`;
    const { edges } = await scanJvm({
      "k/src/K.kt": `import io.ktor.client.HttpClient
import io.ktor.client.plugins.defaultRequest
import io.ktor.client.request.get
class K {
${client("dir", "https://x.example/dir/")}${client("file", "https://x.example/top/file")}
  suspend fun f() {
    dir.get("a")
    file.get("b")
    dir.get("/c")
  }
}
`,
    });
    expect(edges.map((e) => e.split("|")[2].split(" ")[0])).toEqual(["http:GET:/c", "http:GET:/dir/a", "http:GET:/top/b"]);
  });
});
