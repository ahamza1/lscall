import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runScan } from "../src/cli/scan.js";
import type { CallGraph } from "../src/core/types.js";
import { makeCtx } from "./helpers.js";
import { hasRuby } from "./optional-grammars.js";

// Values that depend on a branch, clients from pools, SQL drivers and migrations, explicit schemas.

async function scan(lang: "rb" | "rs", files: Record<string, string> | string): Promise<CallGraph> {
  const base: Record<string, string> = lang === "rb" ? { Gemfile: "source 'https://rubygems.org'\n" } : { "Cargo.toml": '[package]\nname = "svc"\n' };
  const all = typeof files === "string" ? { [lang === "rb" ? "app.rb" : "src/main.rs"]: files } : files;
  const { dir } = makeCtx(Object.fromEntries(Object.entries({ ...base, ...all }).map(([k, v]) => [`svc/${k}`, v])));
  return (await runScan([dir], join(dir, ".lscall/graph.json"), dir, { langs: [lang] })).graph;
}
const src = (...lines: string[]) => lines.join("\n") + "\n";
const RANK: Record<string, string> = { exact: "", inferred: " ~", dynamic: " ?" };
const out = (g: CallGraph) =>
  Object.values(g.edgesById)
    .map((e) => (e.source === "service:svc" ? `${e.kind} ${e.target}` : `${e.kind} <- ${e.source}`) + RANK[e.confidence])
    .sort();

describe.skipIf(!hasRuby)("Ruby: values that depend on a branch", () => {
  const stomp = "nc = Stomp::Client.new\n";
  it("if/else, elsif, case, ternary, modifier, if as a value", async () => {
    expect(out(await scan("rb", stomp + src("def a(x)", "  @nc = Stomp::Client.new", "  if x == 1", "    s = 'one'", "  elsif x == 2", "    s = 'two'", "  else", "    s = 'three'", "  end", "  @nc.publish(s, '')", "end")))).toEqual(["publishes queue:jms:one ~", "publishes queue:jms:three ~", "publishes queue:jms:two ~"]);
    expect(out(await scan("rb", stomp + src("s = case k", "when 1 then 'a'", "when 2 then 'b'", "else raise 'x'", "end", "nc.publish(s, '')", "nc.publish(k ? 'c' : 'd', '')", "t = 'e'", "t = 'f' if k", "nc.publish(\"pre.#{t}\", '')")))).toEqual(["a", "b", "c", "d", "pre.e", "pre.f"].map((s) => `publishes queue:jms:${s} ~`));
  });
  it("overwritten values and values of other methods do not count; an unknown branch stays dynamic", async () => {
    expect(out(await scan("rb", stomp + src("s = 'old'", "s = 'new'", "nc.publish(s, '')")))).toEqual(["publishes queue:jms:new ~"]);
    expect(out(await scan("rb", src("class A", "  def initialize; @nc = Stomp::Client.new; end", "  def a; topic = 'x'; topic; end", "  def b(topic); @nc.publish(topic, ''); end", "  def c(o); @nc.publish(o.topic, ''); end", "end")))).toEqual(["publishes queue:jms:<dynamic> ?"]);
    expect(out(await scan("rb", stomp + src("def f(nc2, s); nc = Stomp::Client.new; s = 'known' if s.nil?; nc.publish(s, ''); end")))).toEqual(["publishes queue:jms:<dynamic> ?", "publishes queue:jms:known ~"]);
  });
  it("appended SQL, instance variables, URLs, STOMP, Kafka", async () => {
    const g = await scan(
      "rb",
      src(
        "class R",
        "  attr_reader :dest",
        "  def initialize(big); @db = TinyTds::Client.new; @st = Stomp::Client.new; @k = Kafka.new(['k']); if big then @dest = '/queue/big' else @dest = '/queue/small' end; end",
        "  def go(x)",
        "    sql = 'SELECT * FROM t1'",
        "    sql += ' WHERE a = 1' if x",
        "    @db.execute(sql)",
        "    @st.publish(dest, '')",
        "    @k.deliver_message('m', topic: x ? 'k1' : 'k2')",
        "    path = '/v1'",
        "    path = '/v2' if x",
        "    Net::HTTP.get(URI(\"http://h#{path}/items\"))",
        "  end",
        "end",
      ),
    );
    expect(out(g)).toEqual(["http_call http:GET:/v1/items ~", "http_call http:GET:/v2/items ~", "publishes kafka:k1 ~", "publishes kafka:k2 ~", "publishes queue:jms:big ~", "publishes queue:jms:small ~", "reads_from db:sql:t1 ~"]);
  });
  it("a client that is one of two libraries", async () => {
    expect(out(await scan("rb", src("if x", "  c = TinyTds::Client.new", "else", "  c = RubySnowflake::Client.new", "end", "[c].each { }", "c.execute('SELECT * FROM a')", "c.query('SELECT * FROM b')")))).toEqual(["reads_from db:sql:a"]);
  });
  it("route prefixes, mount targets", async () => {
    const g = await scan("rb", {
      "config/routes.rb": src("base = Rails.env.test? ? '/t' : '/p'", "Rails.application.routes.draw do", "  v = 'v1'", "  v = 'v2' if ENV['X']", "  scope(v) { get 'x', to: 'x#x' }", "end"),
      "config.ru": src("app = A", "app = B if ENV['B']", "map('/m') { run app }"),
      "a.rb": src("class A < Sinatra::Base; get('/a') { }; end", "class B < Sinatra::Base; get('/b') { }; end"),
    });
    expect(out(g)).toEqual(["/m/a", "/m/b", "/v1/x", "/v2/x"].map((p) => `http_call <- http:GET:${p} ~`));
  });
});

describe("Rust: values that depend on a branch", () => {
  const nats = 'async fn a(k: u8, p: String) { let c = async_nats::connect("n").await?;';
  it("chain arguments, appended SQL, lapin", async () => {
    const g = await scan(
      "rs",
      src(
        "async fn a(cfg: &C, k: bool, ch: lapin::Channel) {",
        '  let s3 = aws_sdk_s3::Client::new(cfg); let b = if k { "hot" } else { "cold" }; s3.put_object().bucket(b).key("k").send().await;',
        '  let mut db = tiberius::Client::connect(c, t).await?; let mut sql = String::from("SELECT * FROM t1"); if k { sql.push_str(" WHERE a = 1"); } db.query(sql, &[]).await;',
        '  let q = if k { "q1" } else { "q2" }; ch.basic_publish("", q, o, p, r).await;',
        "}",
      ),
    );
    expect(out(g)).toEqual(["publishes queue:rabbitmq:q1 ~", "publishes queue:rabbitmq:q2 ~", "reads_from db:sql:t1 ~", "writes_to cloud:s3:cold ~", "writes_to cloud:s3:hot ~"]);
  });
  it("router prefixes, scopes chosen by a branch, a router nobody mounts", async () => {
    const g = await scan(
      "rs",
      src(
        "use axum::{Router, routing::get};",
        "async fn main() {",
        '  let pre = if cfg!(debug_assertions) { "/dev" } else { "/prod" };',
        '  let app = Router::new().nest(pre, Router::new().route("/x", get(h)));',
        '  let unused = Router::new().route("/lost", get(h));',
        "  axum::serve(l, app).await;",
        "}",
      ),
    );
    expect(out(g)).toEqual(["/dev/x", "/lost", "/prod/x"].map((p) => `http_call <- http:GET:${p} ~`));
    const a = await scan("rs", src("use actix_web::web;", 'fn cfg(c: &mut web::ServiceConfig, k: bool) { let mut s = web::scope("/a"); if k { s = web::scope("/b"); } c.service(s.route("/x", web::get().to(h))); let t = if k { web::scope("/c") } else { web::scope("/d") }; c.service(t.route("/y", web::get().to(h))); }', "fn main() { App::new().configure(cfg); }"));
    expect(out(a)).toEqual(["/a/x", "/b/x", "/c/y", "/d/y"].map((p) => `http_call <- http:GET:${p} ~`));
  });
});

describe.skipIf(!hasRuby)("Ruby: pg, mysql2, migrations, schemas", () => {
  it("pg and mysql2", async () => {
    const g = await scan(
      "rb",
      src(
        "conn = PG.connect(dbname: 'x')",
        "conn.exec('SELECT * FROM a')",
        "conn.exec_params('INSERT INTO b VALUES ($1)', [1])",
        "conn.prepare('st1', 'SELECT * FROM c')",
        "conn.exec_prepared('st1', [])",
        "conn.transaction { |t| t.exec('CALL p1()') }",
        "PG::Connection.new(h: 1).async_exec('SELECT 1 FROM d')",
        "PG.connect(x) { |c| c.exec('DELETE FROM e') }",
        "my = Mysql2::Client.new(host: 'h')",
        "my.query('UPDATE f SET a = 1'); my.prepare('SELECT * FROM g').execute(1); my.query(sql_for(1))",
        "Other.connect.exec('SELECT * FROM no')",
      ),
    );
    expect(out(g)).toEqual(["queries db:sql:<dynamic> ?", "queries db:sql:proc:p1", "reads_from db:sql:a", "reads_from db:sql:c", "reads_from db:sql:d", "reads_from db:sql:g", "writes_to db:sql:b", "writes_to db:sql:e", "writes_to db:sql:f"]);
  });
  it("literal SQL in migrations only", async () => {
    const g = await scan("rb", {
      "db/migrate/1_x.rb": src("class X < ActiveRecord::Migration[7.1]", "  def up", "    execute <<~SQL", "      UPDATE sales.orders SET a = 1", "    SQL", "    execute(build_sql)", "    execute 'CREATE INDEX i ON t (a)'", "  end", "end"),
      "lib/y.rb": src("class Y < Command", "  def up; execute 'DELETE FROM nope'; end", "end"),
    });
    expect(out(g)).toEqual(["writes_to db:sql:sales.orders"]);
  });
  it("table_name keeps its schema; one that is not a literal is resolved or dynamic", async () => {
    const g = await scan("rb", {
      "m.rb": src("module Names; INV = 'fin.invoices'; end", "class Order < ApplicationRecord; self.table_name = 'sales.orders'; end", "class Item < ApplicationRecord", "  self.table_name = '[dbo].[Items]'", "end", "class Bill < ApplicationRecord", "  self.table_name = Names::INV", "end", "class Odd < ApplicationRecord", "  self.table_name = compute(:x)", "end", "class Sym < ApplicationRecord", "  self.table_name = :syms", "end"),
      "u.rb": src("Order.where(a: 1).to_a", "Bill.create(a: 1)", "Odd.all"),
    });
    expect(out(g)).toEqual(["queries db:sql:<dynamic> ?", "queries db:sql:fin.invoices ~", "queries db:sql:items", "queries db:sql:sales.orders", "queries db:sql:syms", "reads_from db:sql:<dynamic> ?", "reads_from db:sql:sales.orders", "writes_to db:sql:fin.invoices ~"]);
  });
});

describe("Rust: pools and schemas", () => {
  it("bb8, r2d2 and deadpool hand out the driver's client", async () => {
    const g = await scan("rs", {
      "src/db.rs": src("pub type DbPool = bb8::Pool<bb8_tiberius::ConnectionManager>;"),
      "src/main.rs": src(
        "mod db; use db::DbPool; use std::sync::Arc; struct AppState { db: DbPool }",
        "async fn a(pool: &DbPool) { let mut c = pool.get().await?; c.simple_query(\"SELECT * FROM a\").await; }",
        "async fn b(state: Arc<AppState>) { state.db.get().await?.execute(\"DELETE FROM b\", &[]).await; }",
        "async fn c() { let mgr = bb8_tiberius::ConnectionManager::build(s)?; let pool = bb8::Pool::builder().max_size(2).build(mgr).await?; let mut c = pool.get().await?; c.query(\"SELECT * FROM c\", &[]).await; }",
        "async fn d(p: deadpool_tiberius::Pool) { let mut c = p.get().await?; c.query(\"EXEC dbo.go\", &[]).await; }",
        "fn e(pool: r2d2::Pool<redis::Client>) { let mut c = pool.get()?; c.publish(\"ch\", 1)?; }",
        "async fn f(pool: deadpool_redis::Pool) { let mut c = pool.get().await?; c.publish(\"ch2\", 1).await?; }",
        "async fn no(pool: bb8::Pool<mylib::Manager>) { let mut c = pool.get().await?; c.query(\"SELECT * FROM no\", &[]).await; }",
      ),
    });
    expect(out(g)).toEqual(["publishes queue:redis:ch", "publishes queue:redis:ch2", "queries db:sql:proc:go", "reads_from db:sql:a", "reads_from db:sql:c", "writes_to db:sql:b"]);
  });
  it("axum state: the client is a field of the parameter's struct", async () => {
    const g = await scan("rs", src("use axum::extract::State;", "struct AppState { db: bb8::Pool<bb8_tiberius::ConnectionManager>, nc: async_nats::Client }", "struct Other { nc: Mine }", 'async fn a(State(state): State<AppState>) { state.nc.publish("s", b).await; state.db.get().await?.query("SELECT * FROM t", &[]).await; }', 'async fn no(State(state): State<Other>) { state.nc.publish("no", b).await; }'));
    expect(out(g)).toEqual(["reads_from db:sql:t"]);
  });
  it("diesel and sea-orm schemas, a hand-written EntityName", async () => {
    const g = await scan("rs", {
      "src/schema.rs": "diesel::table! { public.users (id) { id -> Int4, } }\ndiesel::table! { sales.orders (id) { id -> Int4, } }\n",
      "src/cake.rs": src("use sea_orm::entity::prelude::*;", "#[derive(DeriveEntity)] pub struct Entity;", 'impl EntityName for Entity { fn schema_name(&self) -> Option<&str> { Some("shop") } fn table_name(&self) -> &\'static str { "cake" } }'),
      "src/main.rs": src("mod schema; mod cake; use schema::{users, orders}; use sea_orm::*;", "async fn a(c: &mut X) { users::table.load(c); orders::table.load(c); cake::Entity::find().all(c).await; }"),
    });
    expect(out(g)).toEqual(["reads_from db:sql:public.users", "reads_from db:sql:sales.orders", "reads_from db:sql:shop.cake"]);
  });
});

describe.skipIf(!hasRuby)("Ruby: semantics confirmed in the package sources", () => {
  it("Grape: a version applies to what follows it, a subclass keeps its base's settings, scope adds no path", async () => {
    const g = await scan("rb", {
      "config.ru": "run API\n",
      "api.rb": src("class Base < Grape::API; prefix :base; end", "class API < Grape::API", "  version 'v1', using: :path", "  get(:a) { }", "  version 'v2', using: :path", "  scope(:x) { get(:b) { } }", "  mount Sub", "end", "class Sub < Base; get(:c) { }; end"),
    });
    expect(out(g)).toEqual(["/base/v2/c", "/v1/a", "/v2/b"].map((p) => `http_call <- http:GET:${p}`));
  });
  it("Rails: path: on a verb, shallow: false; Bunny helpers; client settings are no calls", async () => {
    const g = await scan("rb", {
      "config/routes.rb": src("Rails.application.routes.draw do", "  get :about, path: 'info', to: 'x#x'", "  shallow do", "    resources :a, only: [], shallow: false do", "      resources :b, only: :show", "    end", "  end", "end"),
      "x.rb": src("ch = Bunny.new.create_channel", "ch.quorum_queue('qq').subscribe { }", "ch.default_exchange.publish('m', key: 'kk')", "ch.basic_get('gg')", "s = Slack::Web::Client.new; s.default_page_size", "o = Octokit::Client.new; o.agent"),
    });
    expect(out(g)).toEqual(["consumes <- queue:rabbitmq:gg", "consumes <- queue:rabbitmq:qq", "http_call <- http:GET:/a/{a_id}/b/{id}", "http_call <- http:GET:/info", "publishes queue:rabbitmq:kk"]);
  });
});

describe("Rust: octocrab and async-stripe", () => {
  it("raw requests are calls, scoping a client is not", async () => {
    expect(out(await scan("rs", src("async fn a(crab: octocrab::Octocrab) { crab.graphql(&q).await; }")))).toEqual(["http_call saas:github"]);
    expect(out(await scan("rs", src("async fn a(crab: octocrab::Octocrab) { let c = crab.installation(id); let d = crab.user_access_token(t); }")))).toEqual([]);
    expect(out(await scan("rs", src("async fn a(c: &stripe::Client) { let s = stripe_core::customer::ListCustomer::new().paginate().stream(c); }")))).toEqual(["http_call saas:stripe"]);
  });
});
