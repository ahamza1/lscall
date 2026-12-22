import { describe, expect, it } from "vitest";
import { scanJvm } from "./helpers/jvm.js";

const IMPORTS = "import io.ktor.server.application.*\nimport io.ktor.server.routing.*\n";
const paths = (edges: string[]) => edges.map((e) => e.replace(/\|http_call\|service:\w+/, ""));

describe("jvm: Ktor routes on a Route receiver or parameter", () => {
  it("composes the prefix at the call site across files", async () => {
    const { edges } = await scanJvm({
      "k/src/App.kt": `package app
${IMPORTS}import app.items.itemRoutes
import app.extra.routes as extraRoutes
fun Application.module(users: UserRoutes) {
  routing {
    route("/api") {
      registerOrders(this)
      users.register(this)
      CartRoutes().register(this)
      route("/v2") { itemRoutes(prefix = "x", route = this) }
      extraRoutes()
    }
    val admin = route("/admin") { }
    admin.get("/stats") { }
    registerOrders(admin)
    this.health()
    with(MemberRoutes()) { members() }
  }
}
`,
      "k/src/Orders.kt": `package app
${IMPORTS}
fun registerOrders(r: Route) {
  r.route("/orders") {
    get { }
    r.get("/top") { }
    get("/{id}") { }
  }
  r.post("/orders") { }
}
fun Route.health() = get("/health") { }
class UserRoutes { fun register(route: Route) { route.get("/users") { } } }
class CartRoutes { fun register(route: Route) { with(route) { } ; route.get("/carts") { } } }
class MemberRoutes { fun Route.members() { get("/members") { } } }
`,
      "k/src/Items.kt": `package app.items\n${IMPORTS}fun itemRoutes(prefix: String, route: Route) {\n  route.get("/items") { }\n}\n`,
      "k/src/Extra.kt": `package app.extra\n${IMPORTS}fun Route.routes() {\n  get("/extra") { }\n}\n`,
      "k/src/Unused.kt": `package app.unused\n${IMPORTS}fun Route.routes() {\n  get("/unused") { }\n}\n`,
    });
    expect(paths(edges).sort()).toEqual([
      "http:GET:/admin/orders (exact)",
      "http:GET:/admin/orders/{id} (exact)",
      "http:GET:/admin/stats (exact)",
      "http:GET:/admin/top (exact)",
      "http:GET:/api/carts (exact)",
      "http:GET:/api/extra (exact)",
      "http:GET:/api/orders (exact)",
      "http:GET:/api/orders/{id} (exact)",
      "http:GET:/api/top (exact)",
      "http:GET:/api/users (exact)",
      "http:GET:/api/v2/items (exact)",
      "http:GET:/health (exact)",
      "http:GET:/members (exact)",
      "http:GET:/unused (inferred)",
      "http:POST:/admin/orders (exact)",
      "http:POST:/api/orders (exact)",
    ].sort());
  });

  it("unknown callers are inferred with a reason; negative: other receivers", async () => {
    const { edges, graph } = await scanJvm({
      "k/src/K.kt": `${IMPORTS}interface Ctl { fun register(r: Route) }
class A : Ctl { override fun register(r: Route) { r.get("/a") { } } }
class B : Ctl { override fun register(r: Route) { r.get("/b") { } } }
fun Application.m(all: List<Ctl>, cache: Cache) {
  routing {
    route("/one") { all.forEach { it.register(this) } }
    get("/ok") { cache.get("/nope") { } }
    cache.route("/nope") { }
  }
}
fun other(cache: Cache) { cache.get("/nope2") { } }
`,
      "n/src/N.kt": 'import lib.*\nfun f(r: Route) {\n  r.get("/x") { }\n}\n',
    });
    expect(paths(edges)).toEqual(["http:GET:/ok (exact)", "http:GET:/one/a (inferred)", "http:GET:/one/b (inferred)"]);
    expect(graph.edgesById["http:GET:/one/a|http_call|service:k"].ambiguityReason).toContain("register");
  });
});

describe("jvm: Ktor client base URLs", () => {
  it("defaultRequest: url string, url { path }, takeFrom, protocol + host; last segment without a slash is replaced", async () => {
    const client = (name: string, body: string) => `  private val ${name} = HttpClient(CIO) {\n    defaultRequest {\n      ${body}\n    }\n  }\n`;
    const { edges } = await scanJvm({
      "c/src/C.kt": `import io.ktor.client.HttpClient
import io.ktor.client.engine.cio.CIO
import io.ktor.client.plugins.defaultRequest
import io.ktor.client.request.get
class C {
${client("a", 'url("https://x/base/")')}${client("b", 'url { protocol = URLProtocol.HTTPS; host = "api.x"; path("v9/") }')}${client("c", 'url { takeFrom("https://x/taken/") }')}${client("d", 'host = "x"')}${client("e", 'url("https://x/dropped")')}${client("g", 'url.path("dot/")')}
  suspend fun f() {
    a.get("one")
    a.get("/abs")
    b.get("two")
    c.get("three")
    d.get("four")
    e.get("five")
    g.get("six")
  }
}
`,
    });
    expect(paths(edges).map((e) => e.replace("service:c|http_call|", ""))).toEqual(
      ["/base/one", "/abs", "/v9/two", "/taken/three", "/four", "/five", "/dot/six"].map((p) => `http:GET:${p} (exact)`).sort(),
    );
  });
});
