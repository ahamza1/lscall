import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runScan } from "../src/cli/scan.js";
import type { CallGraph } from "../src/core/types.js";
import { makeCtx } from "./helpers.js";

// Rust data, messaging, cloud and SaaS crates.

async function scan(files: Record<string, string> | string): Promise<CallGraph> {
  const { dir } = makeCtx({ "Cargo.toml": '[package]\nname = "svc"\n', ...(typeof files === "string" ? { "src/main.rs": files } : files) });
  return (await runScan([dir], join(dir, ".lscall/graph.json"), dir, { langs: ["rs"] })).graph;
}
const src = (...lines: string[]) => lines.join("\n") + "\n";
const RANK: Record<string, string> = { exact: "", inferred: " ~", dynamic: " ?" };
const out = (g: CallGraph) =>
  Object.values(g.edgesById)
    .map((e) => (e.source === "service:svc" ? `${e.kind} ${e.target}` : `${e.kind} <- ${e.source}`) + RANK[e.confidence])
    .sort();
const reasonOf = (g: CallGraph, part: string) => Object.values(g.edgesById).find((e) => e.id.includes(part))?.ambiguityReason;

describe("SQL Server and ODBC", () => {
  it("tiberius: client, Query, bulk insert, procedures, struct field, const and unknown SQL", async () => {
    const g = await scan(
      src(
        "use tiberius::{Client, Config, Query};",
        'const LIST: &str = "SELECT id FROM dbo.Customers";',
        "struct Repo { db: Client<Compat<TcpStream>> }",
        "impl Repo { async fn x(&mut self) { self.db.execute(\"DELETE FROM [sales].[Orders] WHERE id = @P1\", &[&1]).await; } }",
        "async fn run(sql: String) -> anyhow::Result<()> {",
        "  let mut client = match Client::connect(config, tcp.compat_write()).await { Ok(c) => c, Err(e) => return Err(e) };",
        '  client.simple_query("SELECT * FROM Invoices").await?;',
        "  client.query(LIST, &[]).await?;",
        '  client.query("EXEC dbo.usp_GetOrders @P1", &[&1]).await?;',
        '  let mut q = Query::new("INSERT INTO audit (x) VALUES (@P1)"); q.bind(1); q.execute(&mut client).await?;',
        '  client.bulk_insert("Staging").await?;',
        "  client.query(sql, &[]).await?;",
        "  Ok(())",
        "}",
      ),
    );
    expect(out(g)).toEqual([
      "queries db:sql:<dynamic> ?",
      "queries db:sql:proc:usp_getorders",
      "reads_from db:sql:customers ~",
      "reads_from db:sql:invoices",
      "writes_to db:sql:audit",
      "writes_to db:sql:sales.orders",
      "writes_to db:sql:staging",
    ]);
  });

  it("odbc-api, sqlx procedures and QueryBuilder", async () => {
    const g = await scan(
      src(
        "use odbc_api::{Environment, ConnectionOptions};",
        "fn a() { let env = Environment::new()?; let conn = env.connect_with_connection_string(DSN, ConnectionOptions::default())?;",
        '  conn.execute("SELECT * FROM birthdays", (), None)?; conn.prepare("INSERT INTO cakes VALUES (?)")?; conn.execute("{call top_up(?)}", &p, None)?; }',
        "async fn b(pool: &sqlx::PgPool) {",
        '  sqlx::query("CALL refresh_totals($1)").execute(pool).await; sqlx::query!("EXEC dbo.sync").execute(pool).await;',
        '  let mut qb = sqlx::QueryBuilder::new("INSERT INTO events (a) "); sqlx::raw_sql("SELECT 1 FROM raw_t").fetch_all(pool).await;',
        "}",
      ),
    );
    expect(out(g)).toEqual([
      "queries db:sql:proc:refresh_totals",
      "queries db:sql:proc:sync",
      "queries db:sql:proc:top_up",
      "reads_from db:sql:birthdays",
      "reads_from db:sql:raw_t",
      "writes_to db:sql:cakes",
      "writes_to db:sql:events",
    ]);
  });
});

describe("ORMs", () => {
  it("diesel: table! modules, dsl globs, joins, writes, sql_name, schema, missing schema.rs", async () => {
    const g = await scan({
      "src/schema.rs": src("diesel::table! { users (id) { id -> Int4, name -> Text, } }", 'diesel::table! {\n    /// doc\n    #[sql_name = "Posts"]\n    posts (id) { id -> Int4, }\n}', "table! { billing.invoices (id) { id -> Int4, } }", "table! { unused (id) { id -> Int4, } }", "diesel::joinable!(posts -> users (user_id));"),
      "src/main.rs": src(
        "mod schema; use diesel::prelude::*; use schema::{posts, invoices};",
        "fn a(conn: &mut PgConnection) { use crate::schema::users::dsl::*; users.filter(name.eq(\"x\")).load::<User>(conn); }",
        "fn b(conn: &mut PgConnection) { posts::table.inner_join(schema::users::table).select(posts::id).load(conn); diesel::insert_into(invoices::table).values(&n).execute(conn);",
        '  diesel::delete(posts::table.find(1)).execute(conn); diesel::sql_query("SELECT * FROM legacy").load(conn); diesel::sql_query("CALL nightly()").execute(conn); }',
        "fn c(conn: &mut PgConnection) { diesel::update(gone::table).set(x).execute(conn); }",
      ),
    });
    expect(out(g)).toEqual([
      "queries db:sql:proc:nightly",
      "reads_from db:sql:legacy",
      "reads_from db:sql:posts",
      "reads_from db:sql:users",
      "writes_to db:sql:billing.invoices",
      "writes_to db:sql:gone ~",
      "writes_to db:sql:posts",
    ]);
  });

  it("sea-orm: entities through modules, prelude re-exports, related finds, active models", async () => {
    const g = await scan({
      "src/entity/mod.rs": "pub mod prelude; pub mod cake; pub mod fruit; pub mod log;\n",
      "src/entity/prelude.rs": "pub use super::cake::Entity as Cake;\n",
      "src/entity/cake.rs": src("use sea_orm::entity::prelude::*;", "#[derive(Clone, DeriveEntityModel)]", '#[sea_orm(table_name = "cakes")]', "pub struct Model { #[sea_orm(primary_key)] pub id: i32 }"),
      "src/entity/fruit.rs": src("use sea_orm::entity::prelude::*;", '#[derive(DeriveEntityModel)]\n#[sea_orm(schema_name = "shop", table_name = "fruit")]', "pub struct Model { pub id: i32 }"),
      "src/entity/log.rs": src("use sea_orm::entity::prelude::*;", '#[derive(DeriveEntityModel)]\n#[sea_orm(table_name = "log")]', "pub struct Model { pub id: i32 }"),
      "src/main.rs": src(
        "mod entity; use entity::{prelude::*, fruit, log}; use sea_orm::*;",
        "async fn a(db: &DatabaseConnection) { Cake::find().find_also_related(fruit::Entity).all(db).await; Cake::delete_by_id(1).exec(db).await;",
        '  let l = log::ActiveModel { id: Set(1) }; l.insert(db).await; let mut f: fruit::ActiveModel = m.into(); f.update(db).await; }',
      ),
    });
    expect(out(g)).toEqual(["reads_from db:sql:cakes", "reads_from db:sql:shop.fruit", "writes_to db:sql:cakes", "writes_to db:sql:log", "writes_to db:sql:shop.fruit"]);
  });
});

describe("messaging", () => {
  it("lapin with ShortString arguments, glob imports and basic_get; rdkafka record literals", async () => {
    const g = await scan(
      src(
        "use lapin::*; use rdkafka::producer::FutureRecord;",
        "async fn a(ch: Channel, name: String) { ch.basic_publish(\"\".into(), \"mails\".into(), o, p, q).await; ch.basic_publish(\"events\".into(), \"k\".into(), o, p, q).await; ch.basic_get(\"poll\".into(), o).await; ch.basic_consume(name.into(), \"t\".into(), o, f).await; }",
        'async fn k(p: &rdkafka::producer::FutureProducer) { p.send(FutureRecord { topic: "lit", key: None, payload: Some(x) }, t).await; }',
      ),
    );
    expect(out(g)).toEqual(["consumes <- queue:rabbitmq:<dynamic> ?", "consumes <- queue:rabbitmq:poll", "publishes kafka:lit", "publishes queue:rabbitmq:events", "publishes queue:rabbitmq:mails"]);
  });

  it("EventBridge buses", async () => {
    const g = await scan(
      src(
        "use aws_sdk_eventbridge::{Client, types::PutEventsRequestEntry};",
        "async fn a(c: &Client) { c.put_events().entries(PutEventsRequestEntry::builder().source(\"s\").event_bus_name(\"orders-bus\").build()).send().await; }",
        "async fn b(c: &Client) { let entry = PutEventsRequestEntry::builder().source(\"s\").build(); c.put_events().entries(entry).send().await; }",
        "async fn d(c: &Client, es: Vec<PutEventsRequestEntry>) { c.put_events().set_entries(Some(es)).send().await; }",
      ),
    );
    expect(out(g)).toEqual(["publishes queue:eventbridge:<dynamic> ?", "publishes queue:eventbridge:default", "publishes queue:eventbridge:orders-bus"]);
  });

});

describe("stores, cloud and SaaS", () => {
  it("elasticsearch, clickhouse, qdrant", async () => {
    const g = await scan(
      src(
        "use elasticsearch::{Elasticsearch, SearchParts, IndexParts, BulkParts}; use clickhouse::Client as Ch; use qdrant_client::{Qdrant, qdrant::*};",
        "async fn a(es: &Elasticsearch, idx: &str) { es.search(SearchParts::Index(&[\"Tweets\"])).send().await; es.index(IndexParts::IndexId(\"users\", \"1\")).body(b).send().await; es.bulk(BulkParts::Index(idx)).send().await; es.search(SearchParts::None).send().await; }",
        'async fn b() { let c = Ch::default().with_url("u"); c.query("SELECT ?fields FROM visits WHERE id = ?").bind(1).fetch_all::<V>().await; let i = c.insert::<V>("hits").await; c.query("INSERT INTO raw SELECT 1").execute().await; }',
        'async fn d() { let q = Qdrant::from_url("u").build()?; q.upsert_points(UpsertPointsBuilder::new("Docs", pts).wait(true)).await; q.query(QueryPointsBuilder::new("docs").limit(1)).await; q.search_points(&SearchPoints { collection_name: "faq".to_string(), limit: 3 }).await; q.delete_collection("old").await; }',
      ),
    );
    expect(out(g)).toEqual([
      "reads_from db:elastic",
      "reads_from db:elastic:tweets",
      "writes_to db:elastic:<dynamic> ?",
      "writes_to db:elastic:users",
    ]);
  });

  it("Bedrock, Secrets Manager, Stripe, Slack, GitHub", async () => {
    const g = await scan(
      src(
        "use slack_morphism::prelude::*; use octocrab::Octocrab; use stripe::Customer; use stripe_core::customer::CreateCustomer;",
        "async fn a(cfg: &SdkConfig) { let b = aws_sdk_bedrockruntime::Client::new(cfg); b.converse().model_id(\"m\").send().await; let s = aws_sdk_secretsmanager::Client::new(cfg); s.get_secret_value().secret_id(\"db-pass\").send().await; }",
        "async fn b(c: &stripe::Client) { CreateCustomer::new().name(\"x\").send(c).await; Customer::create(c, p).await; }",
        "async fn d() { let client = SlackClient::new(conn()?); let session = client.open_session(&token); session.chat_post_message(&req).await; }",
        "async fn e() { let crab = Octocrab::builder().personal_token(t).build()?; crab.issues(\"o\", \"r\").create(\"t\").send().await; octocrab::instance().pulls(\"o\", \"r\").list().send().await; }",
      ),
    );
    expect(out(g)).toEqual(["http_call saas:bedrock", "http_call saas:github", "http_call saas:slack", "http_call saas:stripe", "uses cloud:secretsmanager:db-pass"]);
  });

  it("the same method names on other libraries, and clients that are only built, emit nothing", async () => {
    const g = await scan(
      src(
        "use mylib::{Client, Entity, Query, SearchParts, UpsertPointsBuilder}; use stripe::Client as S;",
        "async fn a(c: Client) { c.query(\"SELECT * FROM t\", &[]).await; c.execute(\"DELETE FROM t\", &[]).await; c.publish(\"s\", b).await; c.search(SearchParts::Index(&[\"x\"])).await; c.put_events().send().await; c.start_workflow(Foo::run, 1).await; c.chat_post_message(&r).await; Entity::find().all(db).await; Query::new(\"SELECT 1 FROM t\"); UpsertPointsBuilder::new(\"x\", p); c.basic_publish(\"a\", \"b\"); users::table.load(conn); }",
        "fn b() { let s = S::new(key); let o = octocrab::Octocrab::builder().build(); let q = qdrant_client::Qdrant::from_url(\"u\").build(); }",
      ),
    );
    expect(out(g)).toEqual([]);
  });

});
