import { describe, expect, it } from "vitest";
import { scanJvm } from "./helpers/jvm.js";

const short = (edges: string[], svc: string) =>
  edges.filter((e) => e.includes(`service:${svc}`)).map((e) => `${/http:(\S+?)(?=[| ])/.exec(e)![1]} ${/\((\w+)\)$/.exec(e)![1]}`).sort();
const why = "HTTP method not statically resolvable";

describe("jvm: HTTP methods of routes", () => {
  it("java: Spring mappings and router functions", async () => {
    const { edges, graph } = await scanJvm({
      "s/src/A.java": `import org.springframework.web.bind.annotation.*;
import org.springframework.http.HttpMethod;
import org.springframework.web.servlet.function.*;
import org.springframework.context.annotation.Bean;
import static org.springframework.web.bind.annotation.RequestMethod.DELETE;
@RestController class A {
  @RequestMapping(value = "/a", method = X.M) void a() {}
  @RequestMapping(value = "/b", method = RequestMethod.PUT) void b() {}
  @RequestMapping(value = "/c", method = {RequestMethod.GET, X.M}) void c() {}
  @RequestMapping("/d") void d() {}
  @RequestMapping(value = "/e", method = Known.M) void e() {}
  @RequestMapping(value = "/f", method = DELETE) void f() {}
  @RequestMapping(value = "/g", method = X.GET) void g() {}
  @Bean RouterFunction<ServerResponse> r(HttpMethod m) {
    return RouterFunctions.route(RequestPredicates.method(m).and(RequestPredicates.path("/rf")), h::x)
      .andRoute(RequestPredicates.method(Known.H).and(RequestPredicates.path("/rk")), h::x).andRoute(RequestPredicates.path("/rn"), h::x);
  }
}
`,
      "s/src/Known.java": "import org.springframework.http.HttpMethod;\nimport org.springframework.web.bind.annotation.RequestMethod;\nclass Known { static final RequestMethod M = RequestMethod.PATCH; static final HttpMethod H = HttpMethod.valueOf(\"PUT\"); }\n",
    });
    expect(short(edges, "s")).toEqual(
      ["ANY:/a inferred", "PUT:/b exact", "ANY:/c inferred", "GET:/c exact", "ANY:/d exact", "PATCH:/e inferred", "DELETE:/f exact", "ANY:/g inferred", "ANY:/rf inferred", "PUT:/rk inferred", "ANY:/rn exact"].sort(),
    );
    for (const p of ["/a", "/c", "/rf"]) expect(graph.edgesById[`http:ANY:${p}|http_call|service:s`].ambiguityReason).toContain(why);
  });

  it("java: JAX-RS annotations", async () => {
    const { edges } = await scanJvm({
      "j/src/Purge.java": 'import jakarta.ws.rs.*;\nimport java.lang.annotation.*;\n@Target(ElementType.METHOD) @HttpMethod("DELETE") public @interface Purge {}\n',
      "j/src/Odd.java": 'import jakarta.ws.rs.*;\n@HttpMethod(X.M) public @interface Odd {}\n',
      "j/src/Prop.java": 'import jakarta.ws.rs.*;\n@HttpMethod("PROPFIND") public @interface Prop {}\n',
      "j/src/J.java": 'import jakarta.ws.rs.*;\n@Path("/j") class J { @Purge @Path("/p") public void p() {} @Odd public void o() {} @Prop @Path("/f") public void f() {} @GET public void g() {} @Deprecated public void n() {} }\n',
    });
    expect(short(edges, "j")).toEqual(["ANY:/j inferred", "ANY:/j/f inferred", "DELETE:/j/p inferred", "GET:/j exact"]);
  });

  it("kotlin: Ktor, Spring, JAX-RS", async () => {
    const { edges } = await scanJvm({
      "k/src/K.kt": `import io.ktor.http.HttpMethod
import io.ktor.server.routing.*
import io.ktor.server.application.*
import io.ktor.client.HttpClient
import io.ktor.client.request.*
val PATCHY = HttpMethod.Patch
fun Application.m(verb: HttpMethod) {
  routing {
    route("/a") { method(verb) { handle { } } }
    route("/b", HttpMethod.Put) { handle { } }
    route("/c", PATCHY) { handle { } }
    route("/d") { handle { } }
    route("/e") { method(HttpMethod("DELETE")) { handle { } } }
  }
}
class C(private val http: HttpClient) {
  suspend fun f(verb: HttpMethod) {
    http.request("http://x/r1") { method = verb }
    http.request("http://x/r2") { method = HttpMethod.Post }
    http.request("http://x/r3")
    http.request("http://x/r4") { method = PATCHY }
  }
}
`,
      "s/src/S.kt": `import org.springframework.web.bind.annotation.*
import org.springframework.web.bind.annotation.RequestMethod.PUT
@RestController
class S {
  @RequestMapping("/sa", method = [X.M])
  fun a() {}
  @RequestMapping("/sb", method = [RequestMethod.GET, PUT])
  fun b() {}
}
`,
      "j/src/J.kt": 'import jakarta.ws.rs.HttpMethod\nimport jakarta.ws.rs.Path\n@HttpMethod("PATCH")\nannotation class Tweak\n@Path("/j")\nclass J {\n  @Tweak\n  fun p() {}\n}\n',
    });
    expect(short(edges, "k")).toEqual(
      ["ANY:/a inferred", "PUT:/b exact", "PATCH:/c inferred", "ANY:/d exact", "DELETE:/e exact", "ANY:/r1 inferred", "POST:/r2 exact", "GET:/r3 exact", "PATCH:/r4 inferred"].sort(),
    );
    expect(short(edges, "s")).toEqual(["ANY:/sa inferred", "GET:/sb exact", "PUT:/sb exact"]);
    expect(short(edges, "j")).toEqual(["PATCH:/j inferred"]);
  });
});

describe("jvm: HTTP methods of clients", () => {
  it("java: RestTemplate, WebClient, HttpRequest, OkHttp", async () => {
    const { edges, graph } = await scanJvm({
      "c/src/C.java": `import org.springframework.web.client.RestTemplate;
import org.springframework.web.reactive.function.client.WebClient;
import org.springframework.http.HttpMethod;
import java.net.URI;
import java.net.http.*;
import okhttp3.Request;
class C {
  static final HttpMethod K = HttpMethod.PUT;
  static final String S = "PATCH";
  RestTemplate rt; WebClient wc;
  void f(HttpMethod m, String s, boolean x, String url, Object b) {
    rt.exchange("http://x/a", m, null, String.class);
    rt.exchange("http://x/b", K, null, String.class);
    rt.exchange("http://x/c", x ? HttpMethod.GET : HttpMethod.POST, null, String.class);
    wc.method(m).uri("http://x/d").retrieve();
    wc.method(HttpMethod.DELETE).uri("http://x/e").retrieve();
    HttpRequest.newBuilder().uri(URI.create("http://x/f")).method(s, null).build();
    HttpRequest.newBuilder(URI.create("http://x/g")).method(S, null).build();
    HttpRequest.newBuilder(URI.create("http://x/h")).header("a", "b").build();
    HttpRequest.newBuilder(new URI("http://x/i")).POST(null).build();
    new Request.Builder().url("http://x/j").method(s, null).build();
    new Request.Builder().url("http://x/k").delete().build();
    new Request.Builder().url(url).get().build();
    HttpRequest.Builder hb = HttpRequest.newBuilder().uri(URI.create("http://x/l"));
    if (x) hb.PUT(null); else hb.DELETE();
    hb.build();
  }
}
`,
      "n/src/N.java": 'import lib.HttpRequest;\nimport lib.Request;\nclass N { void f(String s) { HttpRequest.newBuilder("http://x/no").method(s, null).build(); new Request.Builder().url("http://x/no").build(); } }\n',
    });
    expect(short(edges, "c")).toEqual(
      ["ANY:/a inferred", "PUT:/b inferred", "GET:/c inferred", "POST:/c inferred", "ANY:/d inferred", "DELETE:/e exact", "ANY:/f inferred", "PATCH:/g inferred", "GET:/h exact", "POST:/i exact", "ANY:/j inferred", "DELETE:/k exact", "ANY:<dynamic> dynamic", "PUT:/l inferred", "DELETE:/l inferred"].sort(),
    );
    for (const p of ["/a", "/d", "/f", "/j"]) expect(graph.edgesById[`service:c|http_call|http:ANY:${p}`].ambiguityReason).toContain(why);
    expect(short(edges, "n")).toEqual([]);
  });

  it("kotlin: OkHttp and HttpRequest", async () => {
    const { edges } = await scanJvm({
      "k/src/K.kt": `import okhttp3.*
import okhttp3.HttpUrl.Companion.toHttpUrl
import java.net.URI
import java.net.http.HttpRequest
class K {
  fun f(verb: String, body: RequestBody) {
    Request.Builder().url("http://x/a").post(body).build()
    Request.Builder().url("http://x/b".toHttpUrl()).method(verb, body).build()
    HttpRequest.newBuilder().uri(URI("http://x/c")).method("PUT", null).build()
  }
}
`,
    });
    expect(short(edges, "k")).toEqual(["ANY:/b inferred", "POST:/a exact", "PUT:/c exact"]);
  });
});
