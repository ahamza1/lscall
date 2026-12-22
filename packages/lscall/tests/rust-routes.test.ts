import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runScan } from "../src/cli/scan.js";
import type { CallGraph } from "../src/core/types.js";
import { makeCtx } from "./helpers.js";

// Rust router prefixes across the modules of a crate: axum, actix-web and Rocket.

async function scan(files: Record<string, string>): Promise<CallGraph> {
  const { dir } = makeCtx({ "Cargo.toml": '[package]\nname = "svc"\n', ...files });
  return (await runScan([dir], join(dir, ".lscall/graph.json"), dir, { langs: ["rs"] })).graph;
}
const src = (...lines: string[]) => lines.join("\n") + "\n";
const RANK: Record<string, string> = { exact: "", inferred: " ~", dynamic: " ?" };
const routes = (g: CallGraph) =>
  Object.values(g.nodesById)
    .filter((n) => n.kind === "route")
    .map((n) => n.label + RANK[n.confidence])
    .sort();
const reasonOf = (g: CallGraph, part: string) => Object.values(g.edgesById).find((e) => e.id.includes(part))?.ambiguityReason;

const AXUM = "use axum::{routing::{get, post}, Router};";

describe("axum prefixes across modules", () => {
  it("same function name in several modules: file, mod.rs, inline mod, alias, re-export, associated fn", async () => {
    const g = await scan({
      "src/main.rs": src(
        "mod users; mod orders; mod items;",
        "use crate::items::router as item_router;",
        "use axum::Router;",
        "mod inline { use super::*; pub fn router() -> Router { Router::new().route(\"/in\", axum::routing::get(h)) } }",
        "#[tokio::main] async fn main() {",
        '  let api = Router::new().nest("/users", users::router()).nest("/orders", orders::router());',
        '  let app = Router::new().nest("/api", api).nest("/items", item_router()).nest("/inline", inline::router()).nest("/re", orders::exported()).nest("/ctl", users::Ctl::router());',
        "  axum::serve(l, app).await.unwrap();",
        "}",
      ),
      "src/users.rs": src(AXUM, "pub struct Ctl;", 'impl Ctl { pub fn router() -> Router { Router::new().route("/c", get(h)) } }', 'pub fn router() -> Router { Router::new().route("/", get(list)).route("/{id}", get(show)) }'),
      "src/orders/mod.rs": src(AXUM, "mod deep;", "pub use deep::exported;", 'pub fn router() -> Router { Router::new().route("/", post(create)) }'),
      "src/orders/deep.rs": src(AXUM, 'pub fn exported() -> Router { Router::new().route("/deep", get(h)) }'),
      "src/items.rs": src(AXUM, 'pub fn router() -> Router { Router::new().route("/{id}", get(h)) }'),
    });
    expect(routes(g)).toEqual(["GET /api/users", "GET /api/users/{id}", "GET /ctl/c", "GET /inline/in", "GET /items/{id}", "GET /re/deep", "POST /api/orders"]);
  });

  it("assignments, shadowing, conditional nests, Router parameters, Ok(..), loops", async () => {
    const g = await scan({
      "src/main.rs": src(
        AXUM,
        'fn debug() -> Router { Router::new().route("/dbg", get(h)) }',
        'fn fallible() -> anyhow::Result<Router> { let r = Router::new().route("/ok", get(h)); Ok(r) }',
        'fn with_admin(app: Router, admin: Router) -> Router { app.nest("/admin", admin) }',
        'fn a() -> Router { Router::new().route("/a", get(h)) }',
        'fn b() -> Router { Router::new().route("/b", get(h)) }',
        "fn main() {",
        '  let r = Router::new().route("/first", get(h));',
        '  let mut app = Router::new().nest("/one", r);',
        '  let r = Router::new().route("/second", get(h));',
        "  app = app.merge(r);",
        '  if cfg { app = app.nest("/debug", debug()); }',
        '  app = app.nest("/f", fallible().unwrap());',
        '  let app = with_admin(app, Router::new().route("/stats", get(h)));',
        "  for r in [a(), b()] { app = app.nest(\"/loop\", r); }",
        '  let root = Router::new().nest("/v1", app);',
        "  serve(root);",
        "}",
      ),
    });
    expect(routes(g)).toEqual(["GET /v1/admin/stats", "GET /v1/debug/dbg", "GET /v1/f/ok", "GET /v1/loop/a", "GET /v1/loop/b", "GET /v1/one/first", "GET /v1/second"]);
  });

  it("prefix from a const of another module is inferred; an unknown prefix is never exact", async () => {
    const g = await scan({
      "src/main.rs": src(
        "mod paths; mod users;",
        AXUM,
        'fn main() { let version = load(); let app = Router::new().nest(paths::USERS, users::router()).nest(&format!("/api/{}", version), Router::new().route("/x", get(h))).nest(&cfg.base, Router::new().route("/y", get(h))); }',
      ),
      "src/paths.rs": 'pub const USERS: &str = "/users";\n',
      "src/users.rs": src(AXUM, 'pub fn router() -> Router { Router::new().route("/me", get(h)) }', 'pub fn orphan() -> Router { Router::new().route("/orphan", get(h)) }'),
    });
    expect(routes(g)).toEqual(["GET /api/{param}/x ~", "GET /orphan ~", "GET /users/me ~", "GET /y ~"]);
    expect(reasonOf(g, "/orphan")).toMatch(/orphan.*never called.*prefix unknown/);
    expect(reasonOf(g, "{param}/x")).toMatch(/version|unsupported/);
  });

  it("a router used twice has two prefixes; uses in tests do not count", async () => {
    const g = await scan({
      "src/main.rs": src(AXUM, 'fn r() -> Router { Router::new().route("/x", get(h)) }', 'fn main() { let s = r(); let app = Router::new().nest("/v1", s.clone()).nest("/v2", s); axum::serve(l, app); }', "#[cfg(test)]", "mod tests { use super::*; #[test] fn t() { let app = r(); let z = Router::new().route(\"/only-test\", get(h)); } }"),
      "tests/api.rs": src("use svc::r;", "fn t() { let app = r(); }"),
    });
    expect(routes(g)).toEqual(["GET /v1/x", "GET /v2/x"]);
  });

  it("routers called through a value or a library crate of the workspace", async () => {
    const g = await scan({
      "Cargo.toml": '[workspace]\nmembers = ["app", "users-api"]\n',
      "app/Cargo.toml": '[package]\nname = "app"\n',
      "app/src/main.rs": src(AXUM, "struct Ctl;", 'impl Ctl { fn routes(&self) -> Router { Router::new().route("/m", get(h)) } }', 'fn main() { let c = Ctl {}; let app = Router::new().nest("/users", users_api::router()).nest("/ctl", c.routes()); axum::serve(l, app); }'),
      "users-api/Cargo.toml": '[package]\nname = "users-api"\n',
      "users-api/src/lib.rs": src(AXUM, 'pub fn router() -> Router { Router::new().route("/{id}", get(h)) }'),
    });
    expect(routes(g)).toEqual(["GET /ctl/m", "GET /users/{id}"]);
    expect(g.nodesById["http:GET:/users/{id}"].service).toBe("users-api");
  });

  it("recursion does not hang and unrelated nest / route / merge calls emit nothing", async () => {
    const g = await scan({ "src/main.rs": src(AXUM, 'fn r(n: u8) -> Router { if n == 0 { return Router::new().route("/leaf", get(h)); } Router::new().nest("/n", r(n - 1)) }', 'fn main() { r(3); tree.nest("/x", leaf()); map.merge(other); planner.route("/x", 3); }') });
    expect(routes(g).map((r) => r.replace(/ [~?]$/, ""))).toContain("GET /leaf");
    expect(routes(g).some((r) => r.includes("/x"))).toBe(false);
  });
});

describe("axum variants", () => {
  it("state structs, match arms, builder structs, into(), layers and a shuttle entry point", async () => {
    const g = await scan({
      "src/main.rs": src(
        "mod routes;",
        AXUM,
        "#[shuttle_runtime::main] async fn axum() -> shuttle_axum::ShuttleAxum { let state = AppState::new(); let router = routes::create(state.clone()).await?; Ok(router.into()) }",
      ),
      "src/routes/mod.rs": src(
        "mod v1; pub mod health;",
        "use axum::Router; use self::health::health_routes; use super::AppState;",
        "pub async fn create(state: AppState) -> Result<Router, Error> {",
        "  let api = match state.mode { Mode::A => v1::routes(), _ => Router::new() };",
        "  let extra = if state.x { v1::extra() } else { Router::new() };",
        '  Ok(Router::new().nest("/api", Router::new().nest("/v1", api.merge(extra)).layer(cors())).merge(health_routes()).with_state(state))',
        "}",
      ),
      "src/routes/v1.rs": src(
        "use axum::{Router, routing};",
        'pub(super) fn routes() -> Router { Router::new().route("/a", routing::get(h).layer(x)).route("/multi", routing::get(h).post(h2)).layer(auth()).with_state(s) }',
        'pub(super) fn extra<S: Clone + Send>() -> Router<S> { return Router::<S>::new().route("/e", routing::any(h)); }',
      ),
      "src/routes/health.rs": src(AXUM, "pub fn health_routes() -> Router {", '  let router = Router::new();', '  let router = router.route("/healthz", get(|| async { "ok" }));', "  router", "}"),
    });
    expect(routes(g)).toEqual(["ANY /api/v1/e", "GET /api/v1/a", "GET /api/v1/multi", "GET /healthz", "POST /api/v1/multi"]);
  });
});

describe("actix-web prefixes across modules", () => {
  it("scope().configure(fn) with one fn name per module, nested configure, closures, scope functions, tuples", async () => {
    const g = await scan({
      "src/main.rs": src(
        "mod users; mod orders;",
        "use actix_web::{web, App, HttpServer};",
        "fn api(cfg: &mut web::ServiceConfig) {",
        '  cfg.service(web::scope("/users").configure(users::config)).service(web::scope("/orders").configure(orders::config));',
        "  users::extra(cfg);",
        "}",
        "async fn main() { HttpServer::new(move || { App::new()",
        '  .service(web::scope("/api").configure(api))',
        '  .configure(|c| { c.route("/closure", web::get().to(h)); })',
        "  .service(orders::admin_scope())",
        '  .service(web::scope("/t").service((users::list, orders::list)))',
        "}); }",
      ),
      "src/users.rs": src(
        "use actix_web::{get, web};",
        '#[get("/all")] pub async fn list() {}',
        'pub fn config(cfg: &mut web::ServiceConfig) { cfg.service(web::resource("/{id}").route(web::get().to(h)).route(web::delete().to(h))); }',
        'pub fn extra(cfg: &mut web::ServiceConfig) { cfg.route("/extra", web::post().to(h)); }',
      ),
      "src/orders.rs": src(
        "use actix_web::{get, web, Scope};",
        '#[get("/latest")] pub async fn list() {}',
        'pub fn config(cfg: &mut web::ServiceConfig) { let scope = web::scope("/v2"); let scope = scope.route("/late", web::get().to(h)); cfg.service(scope); cfg.service(web::resource("").get(h).post(h)); }',
        'pub fn admin_scope() -> Scope { web::scope("/admin").route("/stats", web::get().to(h)) }',
      ),
    });
    expect(routes(g)).toEqual([
      "DELETE /api/users/{id}",
      "GET /admin/stats",
      "GET /api/orders",
      "GET /api/orders/v2/late",
      "GET /api/users/{id}",
      "GET /closure",
      "GET /t/all",
      "GET /t/latest",
      "POST /api/extra",
      "POST /api/orders",
    ]);
  });

  it("a configure function nobody registers is inferred", async () => {
    const g = await scan({ "src/lib.rs": src("use actix_web::web;", 'pub fn config(cfg: &mut web::ServiceConfig) { cfg.route("/lost", web::get().to(h)); }') });
    expect(routes(g)).toEqual(["GET /lost ~"]);
    expect(reasonOf(g, "/lost")).toMatch(/prefix unknown/);
  });
});

describe("Rocket mounts across modules", () => {
  it("routes![mod::handler], functions returning Vec<Route>, stages, concat, several mounts", async () => {
    const g = await scan({
      "src/main.rs": src(
        "#[macro_use] extern crate rocket;",
        "mod users; mod orders;",
        "#[launch] fn rocket() -> _ {",
        '  rocket::build().mount("/users", routes![users::list, users::show]).mount("/orders", orders::routes()).mount("/both", [routes![users::list], routes![ping]].concat()).attach(orders::stage())',
        "}",
        '#[get("/ping")] fn ping() {}',
      ),
      "src/users.rs": src("use rocket::get;", '#[get("/?<page>")] pub fn list() {}', '#[get("/<id>")] pub fn show() {}'),
      "src/orders.rs": src(
        "use rocket::{get, post, routes, fairing::AdHoc, Route};",
        '#[get("/list")] fn list() {}',
        '#[post("/staged")] fn staged() {}',
        "pub fn routes() -> Vec<Route> { routes![list] }",
        'pub fn stage() -> AdHoc { AdHoc::on_ignite("s", |rocket| async { rocket.mount("/stage", routes![staged]) }) }',
      ),
    });
    expect(routes(g)).toEqual(["GET /both", "GET /both/ping", "GET /orders/list", "GET /users", "GET /users/{id}", "POST /stage/staged"]);
  });
});

describe("a router nested in branches", () => {
  const app = (...body: string[]) => ({ "src/main.rs": src(AXUM, "#[tokio::main] async fn main() {", '  let app = Router::new().route("/a", get(h));', ...body, "  axum::serve(l, app).await.unwrap();", "}") });
  it("if / else with different prefixes: both inferred, with the reason", async () => {
    const g = await scan(app('  let app = if y { Router::new().nest("/y1", app) } else { Router::new().nest("/y2", app) };'));
    expect(routes(g)).toEqual(["GET /y1/a ~", "GET /y2/a ~"]);
    expect(reasonOf(g, "/y1/a")).toMatch(/branch/);
  });
  it("match arms, else without a prefix, early return, router function", async () => {
    expect(routes(await scan(app('  let app = match y { 1 => Router::new().nest("/m1", app), _ => Router::new().nest("/m2", app) };')))).toEqual(["GET /m1/a ~", "GET /m2/a ~"]);
    expect(routes(await scan(app('  let app = if y { Router::new().nest("/y1", app) } else { app };')))).toEqual(["GET /a ~", "GET /y1/a ~"]);
    expect(
      routes(await scan({ "src/main.rs": src(AXUM, "fn build(y: bool) -> Router {", '  if y { return Router::new().nest("/r1", api()); }', '  Router::new().nest("/r2", api())', "}", 'fn api() -> Router { Router::new().route("/a", get(h)) }', "#[tokio::main] async fn main() { axum::serve(l, build(true)).await.unwrap(); }") })),
    ).toEqual(["GET /r1/a ~", "GET /r2/a ~"]);
  });
  it("the same prefix in each branch, and two mounts without a branch, stay exact", async () => {
    expect(routes(await scan(app('  let app = if y { Router::new().nest("/s", app) } else { Router::new().nest("/s", app).layer(x) };')))).toEqual(["GET /s/a"]);
    expect(routes(await scan(app('  let app = Router::new().nest("/v1", app.clone()).nest("/v2", app);')))).toEqual(["GET /v1/a", "GET /v2/a"]);
  });
});
