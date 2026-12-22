import { describe, expect, it } from "vitest";
import { scanJvm } from "./helpers/jvm.js";

const routes = (edges: string[], svc = "") => edges.filter((e) => e.startsWith("http:") && e.includes(`|service:${svc}`)).map((e) => e.replace(/(?:#\w+)?\|http_call\|service:\w+/, "").slice(5)).sort();

describe("jvm: Spring base paths", () => {
  it("servlet context path and dispatcher path, WebFlux base path", async () => {
    const ctl = 'import org.springframework.web.bind.annotation.*;\n@RestController @RequestMapping("/a") class C { @GetMapping("/x/{id}") String x() { return ""; } }\n';
    const { edges, graph } = await scanJvm({
      "m/src/main/resources/application.properties": "server.servlet.context-path=/ctx\nspring.mvc.servlet.path=/mvc\n",
      "m/src/main/java/C.java": ctl,
      "w/src/main/resources/application.yml": "spring:\n  webflux:\n    base-path: /flux\n",
      "w/src/main/java/C.java": ctl,
      "r/src/main/resources/application.properties": "server.servlet.context-path=/\n",
      "r/src/main/java/C.java": ctl,
    });
    expect(routes(edges, "m")).toEqual(["GET:/ctx/mvc/a/x/{id} (inferred)"]);
    expect(routes(edges, "w")).toEqual(["GET:/flux/a/x/{id} (inferred)"]);
    expect(routes(edges, "r")).toEqual(["GET:/a/x/{id} (exact)"]);
    const e = graph.edgesById["http:GET:/ctx/mvc/a/x/{id}|http_call|service:m"];
    expect(e.ambiguityReason).toContain("server.servlet.context-path");
    expect(e.resolvedFrom?.join()).toContain("application.properties:1");
  });
});

describe("jvm: Spring RouterFunctions, qualified", () => {
  it("builder in a variable, predicate in a field, relaxed property name", async () => {
    const { edges } = await scanJvm({
      "j/src/main/resources/application.properties": "server.servlet.contextPath=/ctx\n",
      "j/src/main/java/A.java": `import org.springframework.web.servlet.function.*;
import org.springframework.context.annotation.*;
class Cfg {
  RequestPredicate p = RequestPredicates.GET("/pv");
  @Bean RouterFunction<ServerResponse> r(H h) {
    RouterFunctions.Builder b = RouterFunctions.route();
    b.GET("/bv", h::x);
    b.path("/admin", x -> x.nest(RequestPredicates.path("/in"), y -> { y.DELETE("/deep/{id}", h::x); }));
    b.resources("/static/**", null);
    return b.build();
  }
  @Bean RouterFunction<ServerResponse> s(H h) { return RouterFunctions.route(p, h::x).and(RouterFunctions.route(RequestPredicates.GET("/and"), h::x)); }
}
`,
    });
    expect(routes(edges)).toEqual(["DELETE:/ctx/admin/in/deep/{id} (inferred)", "GET:/ctx/and (inferred)", "GET:/ctx/bv (inferred)", "GET:/ctx/pv (inferred)"]);
  });
});

describe("jvm: inherited Spring mappings", () => {
  it("java: base class, interface, overrides, class-level mapping of a supertype", async () => {
    const { edges } = await scanJvm({
      "j/src/a/Base.java": 'package a;\nimport org.springframework.web.bind.annotation.*;\npublic abstract class Base<T> { @GetMapping("/inherited") String i() { return ""; } @PostMapping("/old") void over() {} }\n',
      "j/src/a/Api.java": 'package a;\nimport org.springframework.web.bind.annotation.*;\n@RequestMapping("/api") public interface Api { @GetMapping("/contract/{id}") String c(String id); }\n',
      "j/src/a/C.java": `package a;
import org.springframework.web.bind.annotation.*;
@RestController @RequestMapping({"/a", "/b"}) class C extends Base<String> { @Override @PutMapping("/new") void over() {} }
@RestController class Impl implements Api { public String c(String id) { return ""; } }
@RestController @RequestMapping("/impl") class Impl2 implements Api { public String c(String id) { return ""; } }
class Fake implements Api { public String c(String id) { return ""; } }
`,
    });
    expect(routes(edges)).toEqual(["GET:/a/inherited (exact)", "GET:/api/contract/{id} (exact)", "GET:/b/inherited (exact)", "GET:/impl/contract/{id} (exact)", "PUT:/a/new (exact)", "PUT:/b/new (exact)"]);
  });

  it("kotlin, feign clients extending an interface, and mappings nobody implements", async () => {
    const { edges, gaps } = await scanJvm({
      "k/src/K.kt": `package a
import org.springframework.web.bind.annotation.*
interface Api {
  @GetMapping("/c")
  fun c(): String
}
abstract class Base {
  @DeleteMapping("/d")
  fun d() {}
}
@RestController
@RequestMapping("/k")
class K : Base(), Api {
  override fun c() = ""
}
`,
      "f/src/F.java": 'import org.springframework.web.bind.annotation.*;\nimport org.springframework.cloud.openfeign.FeignClient;\ninterface Shared { @GetMapping("/s") String s(); }\n@FeignClient(name = "x", path = "/x") interface X extends Shared {}\nclass XFallback implements X { public String s() { return ""; } }\n',
      "n/src/N.java": 'import org.springframework.web.bind.annotation.*;\ninterface Alone { @GetMapping("/alone") String s(); }\n',
    });
    expect(edges).toEqual(["http:DELETE:/k/d|http_call|service:k (exact)", "http:GET:/k/c|http_call|service:k (exact)", "service:f|http_call|http:GET:/x/s (exact)"]);
    expect(await gaps()).toEqual([expect.stringContaining("Alone")]);
  });
});

describe("jvm: Spring RouterFunctions", () => {
  it("java: predicates, builder, nesting, composition", async () => {
    const { edges } = await scanJvm({
      "j/src/F.java": `import org.springframework.web.reactive.function.server.*;
import org.springframework.context.annotation.Bean;
import org.springframework.http.HttpMethod;
import static org.springframework.web.reactive.function.server.RouterFunctions.*;
import static org.springframework.web.reactive.function.server.RequestPredicates.*;
class F {
  static final String BASE = "/const";
  @Bean RouterFunction<ServerResponse> r(H h) { return route(GET("/fn/{id}").and(accept(JSON)), h::x).andRoute(POST("/fn"), h::y).andRoute(method(HttpMethod.PUT).and(path("/m")), h::y); }
  @Bean RouterFunction<ServerResponse> n(H h) { return nest(path("/nest"), nest(accept(JSON), route(GET("/in"), h::x)).andNest(path("/deep"), route(DELETE("/er"), h::x))); }
  @Bean RouterFunction<ServerResponse> b(H h) {
    return route().GET("/list", h::x).POST("/list", accept(JSON), h::y)
      .path("/p", b -> b.GET("/bl", h::x).GET(h::x).nest(accept(JSON), c -> c.PATCH("/{id:[0-9]+}", h::x)))
      .path("/s", () -> route().GET("/sup", h::x).build())
      .route(OPTIONS("/o"), h::x).add(sub(h)).build();
  }
  private RouterFunction<ServerResponse> sub(H h) { return route().GET(BASE, h::x).build(); }
  @Bean RouterFunction<ServerResponse> v(H h) { RouterFunction<ServerResponse> inner = route(GET("/inner"), h::x); return nest(path("/outer"), inner); }
  RouterFunction<ServerResponse> loose(H h) { return RouterFunctions.route(RequestPredicates.GET("/loose"), h::x); }
}
`,
    });
    expect(routes(edges)).toEqual(
      [
        "GET:/fn/{id} (exact)", "POST:/fn (exact)", "PUT:/m (exact)", "GET:/nest/in (exact)", "DELETE:/nest/deep/er (exact)", "GET:/list (exact)", "POST:/list (exact)", "GET:/p/bl (exact)", "GET:/p (exact)",
        "PATCH:/p/{id} (exact)", "GET:/s/sup (exact)", "OPTIONS:/o (exact)", "GET:/const (inferred)", "GET:/outer/inner (exact)", "GET:/loose (inferred)",
      ].sort(),
    );
  });

  it("kotlin: router and coRouter, nest, extension functions, base path", async () => {
    const { edges } = await scanJvm({
      "k/src/main/resources/application.properties": "server.servlet.context-path=/ignored\nspring.webflux.base-path=/base\n",
      "k/src/main/kotlin/K.kt": `import org.springframework.context.annotation.Bean
import org.springframework.http.MediaType
import org.springframework.web.reactive.function.server.*
class K {
  @Bean
  fun co(h: H) = coRouter {
    "/api".nest {
      GET("/x/{id}", h::get)
      accept(MediaType.APPLICATION_JSON).nest {
        POST("/x") { req -> h.post(req) }
      }
      ("/y" and accept(MediaType.TEXT_HTML)).nest {
        DELETE("", h::del)
      }
      users(h)
    }
  }
  @Bean
  fun plain(h: H) = router {
    (GET("/p") or GET("/q")).invoke(h::x)
    path("/n").nest { PUT("/z", accept(MediaType.APPLICATION_JSON), h::x) }
  }
}
fun CoRouterFunctionDsl.users(h: H) {
  GET("/users", h::x)
}
`,
      "s/src/S.kt": `import org.springframework.web.servlet.function.router
import org.springframework.context.annotation.Bean
class S {
  @Bean
  fun r() = router {
    GET("/servlet") { ServerResponse.ok().build() }
  }
}
`,
      "n/src/N.kt": 'import lib.router\nfun f() = router {\n  GET("/no") { }\n}\n',
      "n/src/N.java": 'import static lib.Routes.*;\nclass N { Object f() { return route(GET("/no2"), null); } Object g() { return route().GET("/no3", null).build(); } }\n',
    });
    expect(routes(edges, "k")).toEqual(["DELETE:/base/api/y (inferred)", "GET:/base/api/users (inferred)", "GET:/base/api/x/{id} (inferred)", "GET:/base/p (inferred)", "GET:/base/q (inferred)", "POST:/base/api/x (inferred)", "PUT:/base/n/z (inferred)"]);
    expect(routes(edges, "s")).toEqual(["GET:/servlet (exact)"]);
    expect(routes(edges, "n")).toEqual([]);
  });
});

describe("jvm: routers held in variables", () => {
  it("java: assigned, reassigned, in fields and builders", async () => {
    const { edges, graph } = await scanJvm({
      "j/src/A.java": `import org.springframework.web.reactive.function.server.*;
import org.springframework.context.annotation.Bean;
import static org.springframework.web.reactive.function.server.RouterFunctions.*;
import static org.springframework.web.reactive.function.server.RequestPredicates.*;
class A {
  private final RouterFunction<ServerResponse> fld = route(GET("/fld"), h::a);
  private RouterFunction<ServerResponse> ctor;
  A() { this.ctor = route(GET("/ctor"), h::a); }
  @Bean RouterFunction<ServerResponse> later(H h) { RouterFunction<ServerResponse> z; z = route(GET("/z1"), h::a); return nest(path("/m"), z); }
  @Bean RouterFunction<ServerResponse> branch(H h) { RouterFunction<ServerResponse> x = route(GET("/x1"), h::a); if (y) x = route(GET("/x2"), h::a); return nest(path("/n"), x); }
  @Bean RouterFunction<ServerResponse> grow(H h) { RouterFunction<ServerResponse> x = route(GET("/g1"), h::a); x = x.andRoute(GET("/g2"), h::a); return nest(path("/g"), x); }
  @Bean RouterFunction<ServerResponse> fields() { return nest(path("/f"), fld).andNest(path("/c"), ctor); }
  @Bean RouterFunction<ServerResponse> builder(H h) { RouterFunctions.Builder b = route(); b.GET("/b1", h::a); b.path("/in", i -> i.GET("/b2", h::a)); return nest(path("/b"), b.build()); }
  @Bean RouterFunction<ServerResponse> plain(H h) { RouterFunction<ServerResponse> p; p = route(GET("/plain"), h::a); return p; }
}
`,
    });
    expect(routes(edges)).toEqual(
      ["GET:/m/z1 (exact)", "GET:/n/x1 (inferred)", "GET:/n/x2 (inferred)", "GET:/g/g1 (exact)", "GET:/g/g2 (exact)", "GET:/f/fld (exact)", "GET:/c/ctor (exact)", "GET:/b/b1 (exact)", "GET:/b/in/b2 (exact)", "GET:/plain (exact)"].sort(),
    );
    expect(graph.edgesById["http:GET:/n/x1|http_call|service:j"].ambiguityReason).toContain("one of 2 routers");
  });

  it("kotlin", async () => {
    const { edges } = await scanJvm({
      "k/src/K.kt": `import org.springframework.context.annotation.Bean
import org.springframework.web.reactive.function.server.*
class K {
  @Bean
  fun r(h: H, x: Boolean): RouterFunction<ServerResponse> {
    var a = router { GET("/a1", h::x) }
    if (x) {
      a = router { GET("/a2", h::x) }
    }
    return router { "/n".nest { add(a) } }
  }
}
`,
    });
    expect(routes(edges)).toEqual(["GET:/n/a1 (inferred)", "GET:/n/a2 (inferred)"]);
  });
});

describe("jvm: composed Spring annotations", () => {
  it("java and kotlin: stereotypes with a mapping, aliases, composed method mappings", async () => {
    const { edges } = await scanJvm({
      "j/src/a/ApiController.java": 'package a;\nimport org.springframework.web.bind.annotation.*;\n@RestController @RequestMapping("/api/v1") public @interface ApiController {}\n',
      "j/src/a/V2.java": 'package a;\nimport org.springframework.web.bind.annotation.*;\nimport org.springframework.core.annotation.AliasFor;\n@RestController @RequestMapping("/dflt") public @interface V2 { @AliasFor(annotation = RequestMapping.class, attribute = "path") String[] value() default {}; }\n',
      "j/src/a/Outer.java": "package a;\n@ApiController public @interface Outer {}\n",
      "j/src/a/JsonGet.java": 'package a;\nimport org.springframework.web.bind.annotation.*;\nimport org.springframework.core.annotation.AliasFor;\n@RequestMapping(method = RequestMethod.GET, produces = "application/json") public @interface JsonGet { @AliasFor(annotation = RequestMapping.class) String[] path() default {}; }\n',
      "j/src/a/A.java": `package a;
import org.springframework.web.bind.annotation.*;
@ApiController class A { @GetMapping("/meta") void m() {} @JsonGet(path = "/json") void j() {} }
@Outer class B { @GetMapping("/outer") void m() {} }
@V2("/two") class C { @GetMapping("/c") void m() {} }
@V2 class D { @GetMapping("/d") void m() {} }
@ApiController @RequestMapping("/own") class E { @GetMapping("/e") void m() {} }
@Deprecated @RestController class F { @GetMapping("/f") void m() {} }
`,
      "k/src/K.kt": `import org.springframework.core.annotation.AliasFor
import org.springframework.web.bind.annotation.*
@RestController
@RequestMapping("/kt")
annotation class KtApi
@RestController
@RequestMapping
annotation class KtPath(@get:AliasFor(annotation = RequestMapping::class, attribute = "path") val value: Array<String> = [])
@KtApi
class K {
  @GetMapping("/x")
  fun x() = ""
}
@KtPath(["/p"])
class P {
  @GetMapping("/y")
  fun y() = ""
}
`,
      "n/src/N.java": 'import lib.ApiController;\nimport org.springframework.web.bind.annotation.*;\n@ApiController class N { @GetMapping("/n") void m() {} }\n',
    });
    expect(routes(edges, "j")).toEqual(["GET:/api/v1/json (exact)", "GET:/api/v1/meta (exact)", "GET:/api/v1/outer (exact)", "GET:/d (exact)", "GET:/f (exact)", "GET:/own/e (exact)", "GET:/two/c (exact)"]);
    expect(routes(edges, "k")).toEqual(["GET:/kt/x (exact)", "GET:/p/y (exact)"]);
    expect(routes(edges, "n")).toEqual(["GET:/n (inferred)"]);
  });
});

describe("jvm: Kotlin class annotations the grammar splits off", () => {
  it("are kept, also after a syntax error; a class it swallows whole is recovered", async () => {
    const { edges, gaps } = await scanJvm({
      "k/src/K.kt": `import org.springframework.web.bind.annotation.*
@Tag("t")
annotation class First
annotation class Second(val value: Array<String> = [])
@Second
class Dto {
  fun x() = ""
}
@RequestMapping(["/p"])
class P {
  @GetMapping("/y")
  fun y() = ""
}
`,
      "s/src/S.kt": `import org.springframework.web.bind.annotation.*
@RestController
@RequestMapping("/s")
class S {
  @GetMapping("/x")
  fun x() = ""
}
class Other {
  fun q() = ""
}
`,
    });
    expect(routes(edges, "k")).toEqual(["GET:/p/y (exact)"]);
    expect(routes(edges, "s")).toEqual(["GET:/s/x (exact)"]);
    expect(await gaps()).toEqual([]);
  });
});

describe("jvm: PathMatchConfigurer.addPathPrefix", () => {
  const cfg = (body: string, extra = "") =>
    `package a.cfg;\nimport org.springframework.web.servlet.config.annotation.*;\nimport org.springframework.web.method.HandlerTypePredicate;\nimport org.springframework.web.bind.annotation.*;\nimport org.springframework.beans.factory.annotation.Value;\nclass Cfg implements WebMvcConfigurer { ${extra} public void configurePathMatch(PathMatchConfigurer c) { ${body} } }\n`;
  const ctl = 'package a.web;\nimport org.springframework.web.bind.annotation.*;\nimport org.springframework.stereotype.Controller;\n@RestController @RequestMapping("/b") class B { @GetMapping("/r") void m() {} }\n@Controller class P { @GetMapping("/page") void m() {} }\n';

  it("evaluates predicates; an unknown one makes the routes inferred", async () => {
    const { edges, graph } = await scanJvm({
      "ann/src/Cfg.java": cfg('c.addPathPrefix("/pfx", HandlerTypePredicate.forAnnotation(RestController.class));'),
      "ann/src/C.java": ctl,
      "base/src/main/resources/application.properties": "api.prefix=/cfgd\n",
      "base/src/main/java/Cfg.java": cfg('c.addPathPrefix("/no", HandlerTypePredicate.forBasePackage("a.we")).addPathPrefix(prefix, HandlerTypePredicate.forBasePackage("a.web"));', '@Value("${api.prefix}") String prefix;'),
      "base/src/main/java/C.java": ctl,
      "lam/src/Cfg.java": cfg('c.addPathPrefix("/lam", t -> t.isAnnotationPresent(RestController.class) && t.getPackageName().startsWith("a."));'),
      "lam/src/C.java": ctl,
      "unk/src/Cfg.java": cfg('c.addPathPrefix("/unk", t -> special(t));'),
      "unk/src/C.java": ctl,
      "cond/src/Cfg.java": cfg('if (on) c.addPathPrefix("/cond", HandlerTypePredicate.forAnyHandlerType());'),
      "cond/src/C.java": ctl,
    });
    expect(routes(edges, "ann")).toEqual(["GET:/page (exact)", "GET:/pfx/b/r (exact)"]);
    expect(routes(edges, "base")).toEqual(["GET:/cfgd/b/r (inferred)", "GET:/cfgd/page (inferred)"]);
    expect(routes(edges, "lam").filter((x) => x.includes("/b/"))).toEqual(["GET:/lam/b/r (exact)"]);
    for (const s of ["unk", "cond"]) {
      const own = Object.values(graph.edgesById).filter((e) => e.target === `service:${s}`);
      expect(own.map((e) => e.confidence)).toEqual(["inferred", "inferred"]);
      for (const e of own) expect(e.ambiguityReason).toContain("addPathPrefix");
    }
  });

  it("kotlin configuration; negative: another addPathPrefix", async () => {
    const { edges } = await scanJvm({
      "k/src/Cfg.kt": `package a
import org.springframework.web.reactive.config.PathMatchConfigurer
import org.springframework.web.reactive.config.WebFluxConfigurer
import org.springframework.web.bind.annotation.*
class Cfg : WebFluxConfigurer {
  override fun configurePathMatching(configurer: PathMatchConfigurer) {
    configurer.addPathPrefix("/kt") { it.isAnnotationPresent(RestController::class.java) }
  }
}
@RestController
class K {
  @GetMapping("/x")
  fun x() = ""
}
`,
      "n/src/N.java": 'import lib.Paths;\nimport org.springframework.web.bind.annotation.*;\nclass Cfg { void f(Paths p) { p.addPathPrefix("/no", null); } }\n@RestController class N { @GetMapping("/n") void m() {} }\n',
    });
    expect(routes(edges)).toEqual(["GET:/kt/x (exact)", "GET:/n (exact)"]);
  });
});
