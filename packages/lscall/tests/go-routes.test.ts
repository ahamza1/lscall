import { describe, expect, it } from "vitest";
import { getLanguageFacts } from "../src/extractors/languages/index.js";
import { makeCtx } from "./helpers.js";

const MOD = "module github.com/acme/svc\n\ngo 1.22\n";
const IMPORTS: Record<string, string> = {
  gin: "github.com/gin-gonic/gin",
  chi: "github.com/go-chi/chi/v5",
  echo: "github.com/labstack/echo/v4",
  mux: "github.com/gorilla/mux",
  fiber: "github.com/gofiber/fiber/v2",
  http: "net/http",
  users: "github.com/acme/svc/internal/users",
  orders: "github.com/acme/svc/internal/orders",
  server: "github.com/acme/svc/server",
};

/** A Go file: package name, imports by the keys above, body. */
const go = (pkg: string, imports: string, body: string) => `package ${pkg}\n\nimport (\n${imports.split(" ").filter(Boolean).map((i) => `\t"${IMPORTS[i]}"`).join("\n")}\n)\n${body}\n`;

/** `METHOD path [confidence when not exact]` of every route of the scan, sorted. */
async function routes(files: Record<string, string>): Promise<string[]> {
  const { ctx } = makeCtx({ "svc/go.mod": MOD, ...Object.fromEntries(Object.entries(files).map(([k, v]) => [`svc/${k}`, v])) });
  const facts = await getLanguageFacts(ctx);
  return facts.flatMap((f) => f.routes.map((r) => `${r.method} ${r.path}${r.confidence === "exact" ? "" : ` ${r.confidence}`}`)).sort();
}

describe("go routes: groups passed to functions", () => {
  it("gin: function in the same package (other file), another package, two callers, nested groups", async () => {
    expect(
      await routes({
        "main.go": go("main", "gin users", `
func main() {
	r := gin.Default()
	v1 := r.Group("/api/v1")
	health(r)
	users.Register(v1, nil)
	users.Register(r.Group("/api/v2"), nil)
}`),
        "health.go": go("main", "gin", `func health(r gin.IRouter) { r.GET("/healthz", h) }`),
        "internal/users/routes.go": go("users", "gin", `
func Register(rg *gin.RouterGroup, db any) {
	g := rg.Group("/users")
	g.GET("/:id", get)
	nested(g)
}
func nested(g *gin.RouterGroup) { g.Group("/x").POST("", h) }`),
      }),
    ).toEqual(["GET /api/v1/users/{id}", "GET /api/v2/users/{id}", "GET /healthz", "POST /api/v1/users/x", "POST /api/v2/users/x"]);
  });

  it("methods on handler structs: constructor result, struct field, composite literal, interface slice", async () => {
    const files = (call: string) => ({
      "main.go": go("main", "gin users orders", `
type app struct { users *users.Handler }
type registrar interface { Register(rg *gin.RouterGroup) }
func main() {
	r := gin.New()
	api := r.Group("/api")
	a := &app{users: users.NewHandler(nil)}
	${call}
}`),
      "internal/users/h.go": go("users", "gin", `
type Handler struct{}
func NewHandler(db any) *Handler { return &Handler{} }
func (h *Handler) Register(rg *gin.RouterGroup) { rg.GET("/users", h.list) }`),
      "internal/orders/h.go": go("orders", "gin", `
type Handler struct{}
func (h Handler) Register(rg *gin.RouterGroup) { rg.GET("/orders", h.list) }`),
    });
    const alone = "GET /orders inferred";
    expect(await routes(files("h := users.NewHandler(nil)\n\th.Register(api)"))).toEqual(["GET /api/users", alone]);
    expect(await routes(files("a.users.Register(api)"))).toEqual(["GET /api/users", alone]);
    expect(await routes(files("users.NewHandler(nil).Register(api)"))).toEqual(["GET /api/users", alone]);
    expect(await routes(files("(&orders.Handler{}).Register(api)"))).toEqual(["GET /api/orders", "GET /users inferred"]);
    expect(await routes(files("var h orders.Handler\n\th.Register(api)"))).toEqual(["GET /api/orders", "GET /users inferred"]);
    // every element of the literal slice has a known type
    expect(await routes(files("for _, h := range []registrar{a.users, orders.Handler{}} {\n\t\th.Register(api)\n\t}"))).toEqual(["GET /api/orders", "GET /api/users"]);
  });

  it("routers kept in struct fields, package variables, embedded, and returned by functions", async () => {
    expect(
      await routes({
        "server/server.go": go("server", "gin", `
type Server struct { engine *gin.Engine; api *gin.RouterGroup }
func New() *Server {
	s := &Server{engine: gin.New()}
	s.api = s.engine.Group("/api")
	return s
}
func (s *Server) API() *gin.RouterGroup { return s.api }
func (s *Server) Routes() { s.api.GET("/a", h) }`),
        "server/more.go": go("server", "gin", `
type Embedded struct { *gin.RouterGroup }
func (s *Server) more() { s.api.GET("/b", h); e := Embedded{RouterGroup: s.engine.Group("/emb")}; e.GET("/c", h) }`),
        "main.go": go("main", "server", `
func main() {
	s := server.New()
	g := s.API().Group("/d")
	g.GET("/e", h)
	Router.GET("/pkg", h)
}`),
        "router.go": go("main", "gin", `var Router = gin.Default().Group("/v")\nvar Root *gin.Engine\nfunc init() { Root = gin.New() }`),
        "use.go": go("main", "", `func use() { Root.GET("/root", h) }`),
      }),
    ).toEqual(["GET /api/a", "GET /api/b", "GET /api/d/e", "GET /emb/c", "GET /root", "GET /v/pkg"]);
  });

  it("echo groups, closures, and functions returning a registration function", async () => {
    expect(
      await routes({
        "main.go": go("main", "echo users", `
func main() {
	e := echo.New()
	reg := func(g *echo.Group) { g.GET("/c", h) }
	reg(e.Group("/one"))
	reg(e.Group("/two"))
	users.Routes(nil)(e.Group("/three"))
	e.Match([]string{"GET", "POST"}, "/m", h)
}`),
        "internal/users/r.go": go("users", "echo", `func Routes(db any) func(*echo.Group) { return func(g *echo.Group) { g.POST("/u", h) } }`),
      }),
    ).toEqual(["GET /m", "GET /one/c", "GET /two/c", "POST /m", "POST /three/u"]);
  });

  it("recursion terminates and keeps the outer callers; unresolvable prefixes are never exact", async () => {
    expect(
      await routes({
        "main.go": go("main", "gin", `
func main() { r := gin.New(); walk(r.Group("/t"), 3); lost(r.Group("/api/" + version())); prefixed(r, "/p") }
func walk(g *gin.RouterGroup, n int) { g.GET("/leaf", h); walk(g.Group("/x"), n-1); other(g) }
func other(g *gin.RouterGroup) { walk(g, 0) }
func self(g *gin.RouterGroup) { g.GET("/self", h); self(g) }
func lost(g *gin.RouterGroup) { g.GET("/l", h) }
func prefixed(r *gin.Engine, prefix string) { r.Group(prefix).GET("/z", h) }`),
      }),
    ).toEqual(["GET /api/{param}/l inferred", "GET /self inferred", "GET /p/z", "GET /t/leaf"].sort());
  });

  it("prefix constants from another file or package are inferred", async () => {
    expect(
      await routes({
        "main.go": go("main", "gin users", `func main() { r := gin.New(); r.Group(base).GET("/a", h); r.Group(users.Prefix).GET("/b", h) }`),
        "const.go": `package main\nconst base = "/base"\n`,
        "internal/users/c.go": `package users\nconst (\n\troot = "/u" // comment\n\tPrefix string = root + "/v1"\n)\n`,
      }),
    ).toEqual(["GET /base/a inferred", "GET /u/v1/b inferred"]);
  });

  it("same names in two modules of a monorepo do not mix; unrelated Register methods emit nothing", async () => {
    const svc = (p: string) => go("main", "gin", `
type H struct{}
func (h *H) Register(g *gin.RouterGroup) { g.GET("/x", f) }
func main() { r := gin.New(); var h interface{ Register(*gin.RouterGroup) } = pick(); h.Register(r.Group("${p}")); cache.Get("/not-a-route"); reg.Register("/nope", f) }`);
    const { ctx } = makeCtx({ "a/go.mod": "module ex.com/a\n", "a/main.go": svc("/a"), "b/go.mod": "module ex.com/b\n", "b/main.go": svc("/b") });
    const facts = await getLanguageFacts(ctx);
    expect(facts.map((f) => [f.service, f.routes.map((r) => r.path)])).toEqual([["a", ["/a/x"]], ["b", ["/b/x"]]]);
  });
});

describe("go routes: mounts", () => {
  it("chi: Mount of a local router, a function result, a resource method and an http.Handler result; Route with a function value", async () => {
    expect(
      await routes({
        "main.go": go("main", "chi users orders http", `
type things struct{}
func (t things) Routes() chi.Router { r := chi.NewRouter(); r.Get("/", h); r.Get("/{id}", h); return r }
func main() {
	r := chi.NewRouter()
	admin := chi.NewRouter()
	admin.Get("/stats", h)
	r.Mount("/admin", admin)
	r.Mount("/things", things{}.Routes())
	r.Route("/v1", func(r chi.Router) {
		r.Mount("/users", users.Router())
		r.Route("/orders", orders.Routes)
		r.Route("/carts", orders.Carts(nil))
		r.Group(orders.Open)
	})
	r.Mount("/debug", profiler())
	http.ListenAndServe(":80", r)
}`),
        "internal/users/r.go": go("users", "chi http", `func Router() http.Handler { r := chi.NewRouter(); r.Use(mw); r.Post("/", h); return r }`),
        "internal/orders/r.go": go("orders", "chi", `
func Routes(r chi.Router) { r.Get("/{id}", h) }
func Open(r chi.Router) { r.Get("/open", h) }
func Carts(db any) func(r chi.Router) { return func(r chi.Router) { r.Delete("/{id}", h) } }`),
      }),
    ).toEqual(["DELETE /v1/carts/{id}", "GET /admin/stats", "GET /things", "GET /things/{id}", "GET /v1/open", "GET /v1/orders/{id}", "POST /v1/users"]);
  });

  it("chi: one router mounted twice, nested mounts", async () => {
    expect(
      await routes({
        "main.go": go("main", "chi", `
func main() {
	r, api, leaf := chi.NewRouter(), chi.NewRouter(), chi.NewRouter()
	leaf.Get("/x", h)
	api.Mount("/leaf", leaf)
	r.Mount("/a", api)
	r.Mount("/b", api)
}`),
      }),
    ).toEqual(["GET /a/leaf/x", "GET /b/leaf/x"]);
  });

  it("gorilla: subrouters passed on, StripPrefix; net/http: ServeMux behind StripPrefix and middleware, plain delegation", async () => {
    expect(
      await routes({
        "main.go": go("main", "mux users http", `
func main() {
	r := mux.NewRouter()
	users.Register(r.PathPrefix("/api").Subrouter())
	legacy := mux.NewRouter()
	legacy.HandleFunc("/old", h).Methods("GET")
	r.PathPrefix("/legacy/").Handler(http.StripPrefix("/legacy", legacy))
	http.Handle("/", r)
}`),
        "internal/users/r.go": go("users", "mux", `func Register(r *mux.Router) { r.HandleFunc("/users/{id}", h).Methods("GET", "PUT") }`),
        "mux.go": go("main", "http", `
func logging(next http.Handler) http.Handler { return next }
func serve() {
	top := http.NewServeMux()
	inner := http.NewServeMux()
	deep := http.NewServeMux()
	deep.HandleFunc("GET /d", h)
	inner.HandleFunc("GET /items/{id}", h)
	inner.Handle("/deep/", http.StripPrefix("/deep", deep))
	top.Handle("/inner/", http.StripPrefix("/inner", logging(inner)))
	full := http.NewServeMux()
	full.HandleFunc("POST /full/x", h)
	top.Handle("/full/", full)
	top.Handle("/static/", http.StripPrefix("/static/", http.FileServer(dir)))
	http.ListenAndServe(":80", logging(top))
}`),
      }),
    ).toEqual(["ANY /static", "GET /api/users/{id}", "GET /inner/deep/d", "GET /inner/items/{id}", "GET /legacy/old", "POST /full/x", "PUT /api/users/{id}"]);
  });
});

describe("go routes: fiber", () => {
  it("verbs, params, Group, Route closure, Mount, groups passed to functions", async () => {
    expect(
      await routes({
        "main.go": go("main", "fiber users", `
func main() {
	app := fiber.New(fiber.Config{AppName: "x"})
	app.Get("/", h).All("/any", h)
	app.Add("PATCH", "/add", h)
	app.Get("/n/:id<int>", h)
	app.Get("/f/:from-:to?", h)
	app.Get("/files/*", h)
	app.Use("/mw", logger)
	api := app.Group("/api", mw)
	users.Register(api)
	app.Route("/r", func(r fiber.Router) { r.Post("/p", h) }, "name.")
	sub := fiber.New()
	sub.Get("/s", h)
	app.Mount("/mnt", sub)
	api.Mount("/mnt2", users.App())
}
func handler(c *fiber.Ctx) error { c.Get("X-Header"); return c.Next() }`),
        "internal/users/r.go": go("users", "fiber", `
func Register(r fiber.Router) { r.Delete("/users/:id", h) }
func App() *fiber.App { a := fiber.New(); a.Get("/a", h); return a }`),
      }),
    ).toEqual([
      "ANY /any", "DELETE /api/users/{id}", "GET /", "GET /api/mnt2/a", "GET /f/{from}-{to}", "GET /files/{wildcard}", "GET /mnt/s", "GET /n/{id}", "PATCH /add", "POST /r/p",
    ]);
  });

  it("v3: Use(prefix, app), Add with a method list, Route chains", async () => {
    IMPORTS.fiber = "github.com/gofiber/fiber/v3";
    expect(
      await routes({
        "main.go": go("main", "fiber", `
func main() {
	app := fiber.New()
	sub := fiber.New()
	sub.Get("/s", h)
	app.Use("/v3", sub)
	app.Add([]string{"GET", fiber.MethodPost}, "/add", h)
	app.RouteChain("/chain").Get(h).Post(h)
}`),
      }),
    ).toEqual(["GET /add", "GET /chain", "GET /v3/s", "POST /add", "POST /chain"]);
  });

  it("negative: Get on an unrelated library or a fiber client is no route", async () => {
    expect(await routes({ "main.go": `package main\nimport "github.com/other/web"\nfunc main() { app := web.New(); app.Get("/x", h); app.Group("/y").Get("/z", h) }\n` })).toEqual([]);
  });
});

describe("go routes: gorilla route builders", () => {
  it("Path / Methods / HandlerFunc in any order, StrictSlash, a StripPrefix handler held in a variable", async () => {
    expect(
      await routes({
        "main.go": go("main", "mux http", `
var router *mux.Router
func init() { router = mux.NewRouter().StrictSlash(true) }
func main() {
	router.Path("/a").Methods("GET").HandlerFunc(h)
	router.Methods("POST").Path("/a").Handler(h)
	router.Path("/any").HandlerFunc(h)
	s := router.PathPrefix("/s").Subrouter()
	s.HandleFunc("/x", h).Methods("GET")
	v := http.NewServeMux()
	v.HandleFunc("GET /u", h)
	wrapped := http.StripPrefix("/v2", v)
	http.Handle("/v1/", http.StripPrefix("/v1", v))
	http.Handle("/v2/", wrapped)
}`),
      }),
    ).toEqual(["ANY /any", "GET /a", "GET /s/x", "GET /v1/u", "GET /v2/u", "POST /a"]);
  });

  it("net/http only: a mux passed to a function and mounted behind StripPrefix", async () => {
    expect(
      await routes({
        "main.go": go("main", "http", `
func main() { m := http.NewServeMux(); api := http.NewServeMux(); add(api); m.Handle("/v1/", http.StripPrefix("/v1", api)); m.HandleFunc("GET /h", h) }
func add(mux interface{ HandleFunc(string, any) }) {}
func add2(m *http.ServeMux) { m.HandleFunc("GET /alone", h) }`),
        "api.go": go("main", "http", `func routes() http.Handler { mux := http.NewServeMux(); mux.HandleFunc("GET /u", h); return mux }
func top() { t := http.NewServeMux(); t.Handle("/r/", http.StripPrefix("/r", routes())) }`),
      }),
    ).toEqual(["GET /alone", "GET /h", "GET /r/u"]);
  });
});

describe("go routes: prefixes and paths passed as strings", () => {
  it("one route per call site, paired with the router of that call", async () => {
    expect(
      await routes({
        "main.go": go("main", "gin", `
const adminPath = "/admin"
func main() {
	r := gin.New()
	api := r.Group("/api")
	Register(api, "/users")
	Register(r.Group("/v2"), "orders")
	Register(r, adminPath)
}
func Register(g gin.IRouter, prefix string) {
	sub := g.Group(prefix)
	sub.GET("/:id", h)
	nested(sub, prefix, "/tail")
}
func nested(g gin.IRouter, name, suffix string) { g.POST(suffix, h); g.PUT("/by"+name, h) }`),
      }),
    ).toEqual(
      ["GET /admin/{id} inferred", "GET /api/users/{id}", "GET /v2/orders/{id}", "POST /admin/tail inferred", "POST /api/users/tail", "POST /v2/orders/tail", "PUT /admin/by/admin inferred", "PUT /api/users/by/users", "PUT /v2/orders/byorders"].sort(),
    );
  });

  it("methods on a struct router, returned routers and net/http patterns", async () => {
    expect(
      await routes({
        "main.go": go("main", "http", `
type server struct { mux *http.ServeMux }
func (s *server) crud(base string) { s.mux.HandleFunc("GET "+base+"/{id}", h); s.mux.HandleFunc("POST "+base, h) }
func main() { s := &server{mux: http.NewServeMux()}; s.crud("/a"); s.crud("/b") }`),
      }),
    ).toEqual(["GET /a/{id}", "GET /b/{id}", "POST /a", "POST /b"]);
    expect(
      await routes({
        "main.go": go("main", "chi", `
func New(base string) http.Handler { r := chi.NewRouter(); r.Route(base, func(r chi.Router) { r.Get("/x", h) }); return r }
func main() { http.ListenAndServe(":1", New("/svc")) }`),
      }),
    ).toEqual(["GET /svc/x"]);
  });

  it("unresolvable, reassigned and never-called prefixes are inferred, never exact", async () => {
    expect(
      await routes({
        "main.go": go("main", "gin", `
func main() { r := gin.New(); Reg(r, os.Args[1]); Trim(r, "/t/") }
func Reg(r *gin.Engine, prefix string) { r.GET(prefix+"/a", h) }
func Trim(r *gin.Engine, prefix string) { prefix = clean(prefix); r.GET(prefix+"/b", h) }
func Lonely(r *gin.Engine, prefix string) { r.GET("/l/"+prefix+"/c", h) }`),
      }),
    ).toEqual(["GET /a inferred", "GET /b inferred", "GET /l/{prefix}/c inferred"]);
  });

  it("recursion with a growing prefix terminates", async () => {
    expect(
      await routes({
        "main.go": go("main", "gin", `
func main() { walk(gin.New(), "/r", 3) }
func walk(r *gin.Engine, p string, n int) { r.GET(p, h); walk(r, p+"/x", n-1) }`),
      }),
    ).toContain("GET /r");
  });
});

describe("go routes: registration functions in slices and maps", () => {
  it("slices, maps with a prefix key, structs, modules and paths", async () => {
    expect(
      await routes({
        "main.go": go("main", "gin", `
type entry struct { prefix string; reg func(*gin.RouterGroup) }
var registrars = []func(*gin.RouterGroup){a, func(g *gin.RouterGroup) { g.GET("/lit", h) }}
func main() {
	r := gin.New()
	api := r.Group("/api")
	for _, reg := range registrars { reg(api) }
	for prefix, reg := range map[string]func(*gin.RouterGroup){"/m1": b, "/m2": b} { reg(r.Group(prefix)) }
	for _, e := range []entry{{"/s1", c}, {prefix: "/s2", reg: d}} { e.reg(r.Group(e.prefix)) }
	for _, m := range []Module{&users{}, orders{}} { m.Attach(api) }
	for _, p := range []string{"/p1", "/p2"} { r.GET(p, h) }
}
type Module interface { Attach(*gin.RouterGroup) }
type users struct{}
type orders struct{}
func (*users) Attach(g *gin.RouterGroup) { g.GET("/users", h) }
func (orders) Attach(g *gin.RouterGroup) { g.GET("/orders", h) }
func a(g *gin.RouterGroup) { g.GET("/a", h) }
func b(g *gin.RouterGroup) { g.GET("/b", h) }
func c(g *gin.RouterGroup) { g.GET("/c", h) }
func d(g *gin.RouterGroup) { g.GET("/d", h) }`),
      }),
    ).toEqual(["/api/a", "/api/lit", "/api/orders", "/api/users", "/m1/b", "/m2/b", "/p1", "/p2", "/s1/c", "/s2/d"].map((x) => "GET " + x));
  });

  it("a slice built with append leaves its routes inferred; an unknown element does not hide the known ones", async () => {
    expect(
      await routes({
      "main.go": go("main", "gin", `
func main() {
	r := gin.New()
	var regs []func(*gin.RouterGroup)
	regs = append(regs, a)
	for _, reg := range regs { reg(r.Group("/x")) }
	for _, reg := range []func(*gin.RouterGroup){b, pick()} { reg(r.Group("/y")) }
}
func a(g *gin.RouterGroup) { g.GET("/a", h) }
func b(g *gin.RouterGroup) { g.GET("/b", h) }`),
      }),
    ).toEqual(["GET /a inferred", "GET /y/b"]);
  });

  it("a slice that arrives as a parameter leaves the routes inferred", async () => {
    expect(
      await routes({
        "main.go": go("main", "gin", `
func main() { r := gin.New(); all(r.Group("/api"), a) }
func all(g *gin.RouterGroup, regs ...func(*gin.RouterGroup)) { for _, reg := range regs { reg(g) } }
func a(g *gin.RouterGroup) { g.GET("/a", h) }`),
      }),
    ).toEqual(["GET /a inferred"]);
  });
});

describe("go routes: router variables with several possible values", () => {
  const main = (body: string, extra = "", imports = "gin") => routes({ "main.go": go("main", imports, `func main() {\n${body}\n}\n${extra}`) });

  it("if / else, switch, conditional override and var without value", async () => {
    expect(await main(`r := gin.New(); g := r.Group("/s"); if x { g = g.Group("/one") } else { g = g.Group("/two") }; g.GET("/sw", h)`)).toEqual(["GET /s/one/sw inferred", "GET /s/two/sw inferred"]);
    expect(await main(`g := gin.New().Group("/s"); switch x { case 1: g = g.Group("/one"); case 2: g = g.Group("/two") }; g.GET("/sw", h)`)).toEqual(["GET /s/one/sw inferred", "GET /s/sw inferred", "GET /s/two/sw inferred"]);
    expect(await main(`g := gin.New().Group("/s"); switch x { case 1: g = g.Group("/one"); default: g = g.Group("/two") }; g.GET("/sw", h)`)).toEqual(["GET /s/one/sw inferred", "GET /s/two/sw inferred"]);
    expect(await main(`r := gin.New(); k := r.Group("/k"); if y { k = r.Group("/z") }; k.GET("/w", h)`)).toEqual(["GET /k/w inferred", "GET /z/w inferred"]);
    expect(await main(`r := gin.New(); var g *gin.RouterGroup; if x { g = r.Group("/t") } else { g = r.Group("/f") }; g.GET("/cond", h); s := g.Group("/sub"); s.GET("/deep", h); reg(g)`, `func reg(g *gin.RouterGroup) { g.GET("/reg", h) }`)).toEqual(
      ["cond", "reg", "sub/deep"].flatMap((p) => [`GET /f/${p} inferred`, `GET /t/${p} inferred`]).sort(),
    );
  });

  it("straight-line reassignment, inner declarations and branches that return keep one exact value", async () => {
    expect(await main(`r := gin.New(); g := r.Group("/a"); g.GET("/1", h); g = r.Group("/b"); g.GET("/2", h); g = g.Group("/c"); g.GET("/3", h)`)).toEqual(["GET /a/1", "GET /b/2", "GET /b/c/3"]);
    expect(await main(`r := gin.New(); g := r.Group("/a"); if x { g := g.Group("/in"); g.GET("/1", h) }; g.GET("/2", h)`)).toEqual(["GET /a/2", "GET /a/in/1"]);
    expect(await main(`r := gin.New(); g := r.Group("/a"); if x { g = r.Group("/b"); g.GET("/1", h); return }; g.GET("/2", h)`)).toEqual(["GET /a/2", "GET /b/1"]);
    expect(await main(`r := gin.New(); for _, p := range ps { g := r.Group("/a"); g.GET("/1", h) }`)).toEqual(["GET /a/1"]);
  });

  it("an unknown value, a loop, a closure and two results are inferred", async () => {
    expect(await main(`r := gin.New(); g := r.Group("/a"); if x { g = pick(r) }; g.GET("/1", h)`)).toEqual(["GET /1 inferred", "GET /a/1 inferred"]);
    expect(await main(`r := gin.New(); g := r.Group("/a"); g = pick(r); g.GET("/1", h)`)).toEqual(["GET /1 inferred"]);
    expect(await main(`r := gin.New(); g := r.Group("/a"); for i := 0; i < 2; i++ { g = g.Group("/l") }; g.GET("/1", h)`)).toEqual(["GET /a/1 inferred", "GET /a/l/1 inferred"]);
    expect(await main(`r := gin.New(); var g *gin.RouterGroup; func() { g = r.Group("/c") }(); g.GET("/1", h)`)).toEqual(["GET /c/1"]);
    expect(await main(`b := build(true); b.GET("/x", h)`, `func build(dev bool) *gin.RouterGroup { r := gin.New(); if dev { return r.Group("/dev") }; return r.Group("/prod") }`)).toEqual(["GET /dev/x inferred", "GET /prod/x inferred"]);
  });

  it("a closure sees the value at its calls; when those are unknown, every value that can reach it", async () => {
    const A = `r := gin.New(); g := r.Group("/a")`;
    const both = ["GET /a/late inferred", "GET /b/late inferred"];
    expect(await main(`${A}; f := func() { g.GET("/late", h) }; g = r.Group("/b"); f()`)).toEqual(["GET /b/late"]);
    expect(await main(`${A}; f := func() { g.GET("/late", h) }; f(); g = r.Group("/b"); f()`)).toEqual(both);
    expect(await main(`${A}; f := func() { g.GET("/late", h) }; f(); g = r.Group("/b"); g.GET("/x", h)`)).toEqual(["GET /a/late", "GET /b/x"]);
    expect(await main(`${A}; f := func() { g.GET("/late", h) }; hooks.Add(f); g = r.Group("/b")`)).toEqual(both);
    expect(await main(`${A}; hooks.Add(func() { g.GET("/late", h) }); g = r.Group("/b")`)).toEqual(both);
    expect(await main(`${A}; defer func() { g.GET("/late", h) }(); g = r.Group("/b")`)).toEqual(both);
    expect(await main(`${A}; func() { g.GET("/late", h) }(); g = r.Group("/b")`)).toEqual(["GET /a/late"]);
    expect(await main(`${A}; f := func() { k := func() { g.GET("/late", h) }; k() }; g = r.Group("/b"); f()`)).toEqual(["GET /b/late"]);
    // written before the closure, or in the closure itself
    expect(await main(`${A}; g = r.Group("/b"); hooks.Add(func() { g.GET("/late", h) })`)).toEqual(["GET /b/late"]);
    expect(await main(`${A}; hooks.Add(func() { g = r.Group("/b"); g.GET("/late", h) }); g = r.Group("/c")`)).toEqual(["GET /b/late"]);
    // no path leads from the closure to the write
    expect(await main(`${A}; if x { hooks.Add(func() { g.GET("/late", h) }); return }; g = r.Group("/b")`)).toEqual(["GET /a/late"]);
  });

  it("a closure that writes the variable takes effect where it is called", async () => {
    const A = `r := gin.New(); g := r.Group("/a"); set := func() { g = r.Group("/b") }`;
    expect(await main(`${A}; g.GET("/1", h); set(); g.GET("/2", h)`)).toEqual(["GET /a/1", "GET /b/2"]);
    expect(await main(`${A}; g = r.Group("/c"); set(); g.GET("/2", h)`)).toEqual(["GET /b/2"]);
    expect(await main(`${A}; hooks.Add(set); g = r.Group("/c"); g.GET("/2", h)`)).toContain("GET /b/2 inferred");
    // a group derived in the closure; a group that grows at every call: one more level
    expect(await main(`r := gin.New(); g := r.Group("/a"); f := func() { k := g.Group("/k"); k.GET("/x", h) }; g = r.Group("/b"); f()`)).toEqual(["GET /b/k/x"]);
    expect(await main(`r := gin.New(); g := r.Group("/a"); f := func() { g = g.Group("/n"); g.GET("/x", h) }; f()`)).toEqual(["GET /a/n/x"]);
    expect(await main(`r := gin.New(); g := r.Group("/a"); f := func() { g = g.Group("/n"); g.GET("/x", h) }; f(); f()`)).toEqual(["GET /a/n/n/x inferred", "GET /a/n/x inferred"]);
    // recursion ends
    expect(await main(`r := gin.New(); g := r.Group("/a"); var f func(); f = func() { g.GET("/x", h); g = r.Group("/b"); f() }; f()`)).toEqual(["GET /a/x inferred", "GET /b/x inferred"]);
  });

  it("fallthrough carries the value of the previous case", async () => {
    const Z = `r := gin.New(); z := r.Group("/z")`;
    expect(await main(`${Z}; switch x { case 1: z = r.Group("/z1"); fallthrough; case 2: z.GET("/ft", h) }`)).toEqual(["GET /z/ft inferred", "GET /z1/ft inferred"]);
    expect(await main(`${Z}; switch x { case 1: z = r.Group("/z1"); case 2: z.GET("/ft", h) }`)).toEqual(["GET /z/ft"]);
    expect(await main(`${Z}; switch x { case 1: z = r.Group("/z1"); fallthrough; default: z = r.Group("/z2") }; z.GET("/ft", h)`)).toEqual(["GET /z2/ft"]);
  });

  it("chi: a router derived inside a Route callback", async () => {
    expect(await main(`r := chi.NewRouter(); r.Route("/x", func(r chi.Router) { a := r.With(m); a.Get("/y", h) })`, "", "chi")).toEqual(["GET /x/y"]);
  });
});

describe("go routes: handler structs, unused constructors, collections", () => {
  it("a struct that serves its router field takes the mount prefix", async () => {
    const api = `type API struct { r chi.Router }
func New() *API { a := &API{r: chi.NewRouter()}; a.r.Get("/fld", h); return a }
func (a *API) ServeHTTP(w http.ResponseWriter, r *http.Request) { a.r.ServeHTTP(w, r) }`;
    expect(await routes({ "main.go": go("main", "chi http", `func main() { root := chi.NewRouter(); root.Mount("/api", New()) }\n${api}`) })).toEqual(["GET /api/fld"]);
    expect(await routes({ "main.go": go("main", "chi http", `func main() { api := New(); http.Handle("/v1/", http.StripPrefix("/v1", api)) }\n${api.replace("*API {", "http.Handler {")}`) })).toEqual(["GET /v1/fld"]);
  });

  it("a middleware struct does not hide the mounted router", async () => {
    expect(
      await routes({
        "main.go": go("main", "chi http", `
type logger struct { next http.Handler }
func (l *logger) ServeHTTP(w http.ResponseWriter, r *http.Request) { l.next.ServeHTTP(w, r) }
func logging(h http.Handler) http.Handler { return &logger{next: h} }
func sub() http.Handler { r := chi.NewRouter(); r.Get("/s", h); return r }
func main() { root := chi.NewRouter(); root.Mount("/api", logging(sub())) }`),
      }),
    ).toEqual(["GET /api/s"]);
  });

  it("a router returned by a function nobody calls is inferred; a served or referenced one is exact", async () => {
    const fn = (name: string) => `// ${name} returns the handler.\nfunc ${name}() http.Handler { r := chi.NewRouter(); r.Get("/${name}", h); return r }`;
    expect(await routes({ "main.go": go("main", "chi http", `func main() { http.ListenAndServe(":1", served()); fx.Provide(provided) }\n${["served", "provided", "unused"].map(fn).join("\n")}`) })).toEqual(["GET /provided", "GET /served", "GET /unused inferred"]);
    expect(
      await routes({
        "server/s.go": go("server", "chi http", `type S struct{}\nfunc (s *S) Router() http.Handler { r := chi.NewRouter(); r.Get("/m", h); return r }`),
        "main.go": go("main", "server", `func main() { var s iface = pick(); run(s.Router()) }`),
      }),
    ).toEqual(["GET /m"]);
  });

  it("routers held in maps and slices", async () => {
    expect(
      await routes({
        "main.go": go("main", "gin", `
type S struct { byName map[string]*gin.RouterGroup }
var shared = map[string]*gin.RouterGroup{}
func main() {
	r := gin.New()
	m := map[string]*gin.RouterGroup{"lit": r.Group("/lit")}
	m["a"] = r.Group("/a"); m["b"] = r.Group("/b")
	m["a"].GET("/1", h)
	m["lit"].GET("/2", h)
	m[key].GET("/3", h)
	n := make(map[string]*gin.RouterGroup)
	n["x"].GET("/4", h)
	list := []*gin.RouterGroup{}
	list = append(list, r.Group("/l"))
	for _, g := range list { g.GET("/5", h) }
	shared["s"] = r.Group("/s")
	s := &S{}; s.byName["f"] = r.Group("/f"); s.byName["f"].GET("/6", h)
	g := m["b"]; g.GET("/7", h)
}
func other() { shared["s"].GET("/8", h) }`),
      }),
    ).toEqual(["GET /4 inferred", "GET /a/1 inferred", "GET /a/3 inferred", "GET /b/3 inferred", "GET /b/7 inferred", "GET /f/6 inferred", "GET /l/5 inferred", "GET /lit/2 inferred", "GET /lit/3 inferred", "GET /s/8 inferred"]);
  });
});

describe("go routes: nothing is dropped silently", () => {
  const all = async (body: string) => {
    const { ctx } = makeCtx({ "svc/go.mod": MOD, "svc/main.go": go("main", "gin", `func main() { r := gin.New()\n${body}\n}`) });
    return (await getLanguageFacts(ctx)).flatMap((f) => f.routes.map((r) => (r.path === null ? `${r.method} ? ${r.reason}` : `${r.method} ${r.path} ${r.confidence}`))).sort();
  };

  it("loops over strings that are not literal, or changed after the literal", async () => {
    for (const body of ["for _, p := range load() { r.GET(p, h) }", `ps := []string{"/a"}; ps = append(ps, more...); for _, p := range ps { r.GET(p, h) }`, `ps := []string{"/a"}; ps[0] = x; for _, p := range ps { r.GET(p, h) }`]) {
      const found = await all(body);
      expect(found).toHaveLength(1);
      expect(found[0]).toMatch(/^GET \? .+/);
    }
  });

  it("more branch combinations than are kept leave an unresolved entry", async () => {
    const found = await all(`g := r.Group("/r")\n${Array.from({ length: 8 }, (_, i) => `if c { g = g.Group("/b${i}") }`).join("\n")}\ng.GET("/x", h)`);
    expect(found.filter((r) => r.startsWith("GET /"))).toHaveLength(32);
    expect(found.filter((r) => /^GET \? more than 32 /.test(r))).toHaveLength(1);
  });
});

describe("go routes: HTTP methods that cannot be resolved", () => {
  it("are an inferred ANY, never exact and never dropped", async () => {
    const got = await routes({
      "main.go": go("main", "chi echo gin mux http", `
func main() {
	m := os.Getenv("M")
	c := chi.NewRouter()
	c.Method(m, "/chi", h)
	c.Method("GET", "/known", h)
	g := gin.Default()
	g.Handle(m, "/gin", h)
	e := echo.New()
	e.Match([]string{"GET", m}, "/echo", h)
	r := mux.NewRouter()
	r.HandleFunc("/mux", h).Methods("POST", m)
	r.HandleFunc("/all", h)
}`),
    });
    expect(got.sort()).toEqual(["ANY /all", "ANY /chi inferred", "ANY /echo inferred", "ANY /gin inferred", "ANY /mux inferred", "GET /echo", "GET /known", "POST /mux"]);
  });
});
