import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runScan } from "../src/cli/scan.js";
import { getLanguageFacts, type LangFileFacts } from "../src/extractors/languages/index.js";
import { snakeCase } from "../src/extractors/languages/rust.js";
import { makeCtx } from "./helpers.js";

const CARGO = '[package]\nname = "svc"\nversion = "0.1.0"\n';

/** Rust facts of one file in a temp crate (plus extra files). */
async function rsFacts(src: string, extra: Record<string, string> = {}, main = "svc/src/main.rs"): Promise<LangFileFacts> {
  const { ctx } = makeCtx({ "svc/Cargo.toml": CARGO, [main]: src, ...extra });
  const files = await getLanguageFacts(ctx);
  const f = files.find((x) => x.rel === main);
  if (!f) throw new Error("no facts for " + main);
  return f;
}

/** Full scan (built-in packs) of a temp estate; returns the graph. */
async function scan(files: Record<string, string>) {
  const { dir } = makeCtx(files);
  const { graph } = await runScan([dir], join(dir, ".lscall/graph.json"), dir, {});
  return graph;
}

const routes = (f: LangFileFacts) => f.routes.map((r) => `${r.method} ${r.path}`).sort();
const edgeIds = (g: Awaited<ReturnType<typeof scan>>) => Object.values(g.edgesById).map((e) => e.id).sort();

describe("rust: basics", () => {
  it("detects .rs files, names the service from Cargo.toml and records use imports", async () => {
    const f = await rsFacts("use std::env;\nuse aws_sdk_s3::{Client, types::ObjectCannedAcl as Acl};\nuse rdkafka::producer::*;\nfn main() {}\n");
    expect(f.language).toBe("rs");
    expect(f.service).toBe("svc");
    expect(f.imports.map((i) => [i.module, i.local ?? null, i.importedName])).toEqual([
      ["std", "env", "env"],
      ["aws_sdk_s3", "Client", "Client"],
      ["aws_sdk_s3", "Acl", "types::ObjectCannedAcl"],
      ["rdkafka", null, "*"],
    ]);
  });

  it("skips the target/ build folder (cargo and maven output)", async () => {
    const { ctx } = makeCtx({ "svc/Cargo.toml": CARGO, "svc/src/main.rs": "fn main() {}\n", "svc/target/debug/build/out/gen.rs": "fn g() {}\n", "api/target/generated-sources/A.java": "class A {}\n" });
    expect(ctx.files.some((f) => f.split(/[\\/]/).includes("target"))).toBe(false);
    expect((await getLanguageFacts(ctx)).map((f) => f.rel)).toEqual(["svc/src/main.rs"]);
  });

  it("snake_cases rpc names like tonic", () => {
    expect(snakeCase("GetOrder")).toBe("get_order");
    expect(snakeCase("GetHTTPStatus")).toBe("get_http_status");
  });
});

describe("rust: axum routes", () => {
  it("route/method routers, nest via fn call and let, merge, :id / {id} / wildcards", async () => {
    const f = await rsFacts(
      [
        "use axum::{routing::{get, post}, Router};",
        "fn api() -> Router {",
        '    Router::new().route("/orders/:id", get(show).post(update)).route("/items/{id}", axum::routing::delete(rm))',
        "}",
        "fn files() -> Router { Router::new().route(\"/static/*rest\", get(h)).route(\"/raw/{*path}\", get(h)) }",
        "#[tokio::main]",
        "async fn main() {",
        '    let admin = Router::new().route("/stats", get(h));',
        '    let app = Router::new().route("/health", get(h)).nest("/api", api()).nest("/admin", admin).merge(files());',
        "    axum::serve(listener, app).await.unwrap();",
        "}",
      ].join("\n"),
    );
    expect(routes(f)).toEqual([
      "DELETE /api/items/{id}",
      "GET /admin/stats",
      "GET /api/orders/{id}",
      "GET /health",
      "GET /raw/{path}",
      "GET /static/{rest}",
      "POST /api/orders/{id}",
    ]);
    expect(f.routes.every((r) => r.framework === "axum" && r.confidence === "exact")).toBe(true);
  });

  it("follows a router built in another file of the same service", async () => {
    const f = await rsFacts(
      'use axum::{routing::get, Router};\npub fn routes() -> Router {\n    Router::new().route("/users", get(list))\n}\n',
      { "svc/src/main.rs": 'mod users;\nfn main() { let app = axum::Router::new().nest("/v1", users::routes()); }\n' },
      "svc/src/users.rs",
    );
    expect(routes(f)).toEqual(["GET /v1/users"]);
  });

  it("does not treat unrelated .route calls as routes", async () => {
    const f = await rsFacts('fn main() { planner.route("/x", 3); }\n');
    expect(f.routes).toEqual([]);
  });
});

describe("rust: actix-web and rocket routes", () => {
  it("attribute macros, service/scope, resource and route builders, configure", async () => {
    const f = await rsFacts(
      [
        "use actix_web::{get, post, web, App, HttpServer};",
        '#[get("/orders/{id}")]',
        "async fn show() -> String { String::new() }",
        '#[post("/orders")]',
        "async fn create() -> String { String::new() }",
        '#[get("/ping")]',
        "async fn ping() -> String { String::new() }",
        "fn config(cfg: &mut web::ServiceConfig) {",
        '    cfg.service(web::resource("/carts/{id}").route(web::get().to(cart)).route(web::delete().to(cart)));',
        "}",
        "#[actix_web::main]",
        "async fn main() {",
        "    HttpServer::new(|| {",
        "        App::new()",
        "            .service(ping)",
        '            .service(web::scope("/api").service(show).service(create).configure(config))',
        '            .route("/health", web::get().to(health))',
        '            .service(web::resource("/any").to(any))',
        "    });",
        "}",
      ].join("\n"),
    );
    expect(routes(f)).toEqual(["ANY /any", "DELETE /api/carts/{id}", "GET /api/carts/{id}", "GET /api/orders/{id}", "GET /health", "GET /ping", "POST /api/orders"]);
    expect(new Set(f.routes.map((r) => r.framework))).toEqual(new Set(["actix-web"]));
  });

  it("rocket: attributes + mount + routes!", async () => {
    const f = await rsFacts(
      [
        "#[macro_use] extern crate rocket;",
        '#[get("/books/<id>")]',
        "fn book(id: u32) -> String { String::new() }",
        '#[post("/books")]',
        "fn add() -> String { String::new() }",
        "#[launch]",
        'fn rocket() -> _ { rocket::build().mount("/lib", routes![book, add]) }',
      ].join("\n"),
    );
    expect(routes(f)).toEqual(["GET /lib/books/{id}", "POST /lib/books"]);
    expect(f.routes[0].framework).toBe("rocket");
  });
});

describe("rust: reqwest clients", () => {
  it("reqwest::get, client verbs, request(Method), format! with const + env base", async () => {
    const f = await rsFacts(
      [
        "use std::env;",
        'const BASE: &str = "http://orders:8080";',
        "async fn run(id: u32) -> Result<(), reqwest::Error> {",
        '    reqwest::get("http://inventory/stock").await?;',
        "    let client = reqwest::Client::builder().build()?;",
        '    client.post(format!("{}/orders", BASE)).json(&body).send().await?;',
        '    let base = env::var("PAYMENTS_URL").unwrap_or("http://payments".to_string());',
        '    client.get(&format!("{base}/payments/{}", id)).send().await?;',
        '    client.request(reqwest::Method::PUT, "http://x/things/1").send().await?;',
        "    Ok(())",
        "}",
      ].join("\n"),
    );
    expect(f.httpCalls.map((h) => `${h.method} ${h.path} ${h.confidence}`)).toEqual([
      "GET /stock exact",
      "POST /orders inferred",
      "GET /payments/{id} inferred",
      "PUT /things/1 exact",
    ]);
  });

  it("client held in a struct field and in axum State", async () => {
    const f = await rsFacts(
      [
        "use reqwest::Client;",
        "use std::sync::Arc;",
        "struct Gateway { http: Client }",
        "impl Gateway {",
        '    async fn users(&self) { self.http.get("http://users/users").send().await; }',
        "}",
        'async fn handler(State(client): State<Arc<Client>>) { client.delete("http://users/users/1").send().await; }',
      ].join("\n"),
    );
    expect(f.httpCalls.map((h) => `${h.method} ${h.path}`)).toEqual(["GET /users", "DELETE /users/1"]);
  });
});

describe("rust: kafka and rabbitmq", () => {
  it("rdkafka FutureRecord::to + subscribe; lapin publish/consume", async () => {
    const f = await rsFacts(
      [
        "use rdkafka::producer::{FutureProducer, FutureRecord};",
        "use rdkafka::consumer::{Consumer, StreamConsumer};",
        "use lapin::{Connection, ConnectionProperties};",
        'const TOPIC: &str = "orders";',
        "async fn run(producer: &FutureProducer, consumer: StreamConsumer) {",
        '    producer.send(FutureRecord::to(TOPIC).payload("x").key("k"), timeout).await;',
        '    consumer.subscribe(&["payments", "refunds"]).unwrap();',
        '    let conn = Connection::connect("amqp://x", ConnectionProperties::default()).await.unwrap();',
        "    let ch = conn.create_channel().await.unwrap();",
        '    ch.basic_publish("events", "order.created", opts, payload, props).await;',
        '    ch.basic_publish("", "emails", opts, payload, props).await;',
        '    ch.basic_consume("billing", "tag", opts, table).await;',
        "}",
      ].join("\n"),
    );
    expect(f.producers.map((p) => `${p.system}:${p.topic}:${p.confidence}`)).toEqual(["kafka:orders:inferred", "rabbitmq:events:exact", "rabbitmq:emails:exact"]);
    expect(f.consumers.map((p) => `${p.system}:${p.topic}`)).toEqual(["kafka:payments", "kafka:refunds", "rabbitmq:billing"]);
  });
});

describe("rust: rule pack (rules/rust.yaml)", () => {
  it("sqlx, redis, mongodb, aws-sdk, async-openai", async () => {
    const g = await scan({
      "svc/Cargo.toml": CARGO,
      "svc/src/main.rs": [
        "use aws_sdk_s3::Client as S3;",
        "use mongodb::Client as Mongo;",
        "async fn run(pool: &sqlx::PgPool, id: i64) -> anyhow::Result<()> {",
        '    let u = sqlx::query!("SELECT id FROM users WHERE id = $1", id).fetch_one(pool).await?;',
        '    sqlx::query("INSERT INTO audit_log (x) VALUES ($1)").bind(1).execute(pool).await?;',
        '    let o = sqlx::query_as!(Order, "SELECT * FROM orders").fetch_all(pool).await?;',
        '    let client = redis::Client::open("redis://cache")?;',
        "    let mut con = client.get_multiplexed_async_connection().await?;",
        '    con.set::<_, _, ()>("k", 1).await?;',
        '    con.publish::<_, _, ()>("order-events", "x").await?;',
        "    let cfg = aws_config::load_from_env().await;",
        "    let s3 = S3::new(&cfg);",
        '    s3.put_object().bucket("invoices").key("a").send().await?;',
        "    s3.get_object().key(k).send().await?;",
        "    let sqs = aws_sdk_sqs::Client::new(&cfg);",
        '    sqs.send_message().queue_url("https://sqs.eu-west-1.amazonaws.com/1/jobs").message_body("x").send().await?;',
        "    let ddb = aws_sdk_dynamodb::Client::new(&cfg);",
        '    ddb.get_item().table_name("Users").send().await?;',
        "    let sns = aws_sdk_sns::Client::new(&cfg);",
        '    sns.publish().topic_arn("arn:aws:sns:eu-west-1:1:alerts").message("m").send().await?;',
        '    let m = Mongo::with_uri_str("mongodb://m").await?;',
        '    let users = m.database("shop").collection::<Doc>("Users");',
        "    let ai = async_openai::Client::new();",
        "    ai.chat().create(req).await?;",
        "    Ok(())",
        "}",
      ].join("\n"),
    });
    const ids = edgeIds(g);
    for (const id of [
      "service:svc|reads_from|db:sql:users",
      "service:svc|writes_to|db:sql:audit_log",
      "service:svc|reads_from|db:sql:orders",
      "service:svc|queries|db:redis",
      "service:svc|publishes|queue:redis:order-events",
      "service:svc|writes_to|cloud:s3:invoices",
      "service:svc|reads_from|cloud:s3",
      "service:svc|publishes|queue:sqs:jobs",
      "service:svc|reads_from|db:dynamodb:users",
      "service:svc|publishes|queue:sns:alerts",
      "service:svc|queries|db:mongo:users",
      "service:svc|http_call|saas:openai",
    ]) expect(ids).toContain(id);
    // the redis publish is not also counted as a generic command
    const redisEdge = g.edgesById["service:svc|queries|db:redis"];
    expect(redisEdge.locations.length).toBe(2); // get_multiplexed_async_connection + set
    // no write edge for the SELECTs, no S3 read edge with a bucket
    expect(ids).not.toContain("service:svc|writes_to|db:sql:users");
  });
});

describe("rust: rule pack, remaining rules", () => {
  it("lambda, kinesis, firehose, sqs receive, s3 read, dynamodb write, redis subscribe + cmd, sqlx write-as", async () => {
    const g = await scan({
      "svc/Cargo.toml": CARGO,
      "svc/src/main.rs": [
        "async fn run(cfg: &aws_config::SdkConfig, pool: &sqlx::PgPool) -> anyhow::Result<()> {",
        "    let lambda = aws_sdk_lambda::Client::new(cfg);",
        '    lambda.invoke().function_name("resize-image").send().await?;',
        "    let kin = aws_sdk_kinesis::Client::new(cfg);",
        '    kin.put_record().stream_name("clicks").data(b).send().await?;',
        "    let fh = aws_sdk_firehose::Client::new(cfg);",
        '    fh.put_record().delivery_stream_name("logs").record(r).send().await?;',
        "    let sqs = aws_sdk_sqs::Client::new(cfg);",
        '    sqs.receive_message().queue_url(std::env::var("JOBS_URL")?).send().await?;',
        "    let s3 = aws_sdk_s3::Client::new(cfg);",
        '    s3.get_object().bucket("reports").key("k").send().await?;',
        "    let ddb = aws_sdk_dynamodb::Client::new(cfg);",
        '    ddb.put_item().table_name("Sessions").send().await?;',
        '    let client = redis::Client::open("redis://r")?;',
        "    let mut con = client.get_connection()?;",
        "    let mut ps = con.as_pubsub();",
        '    ps.subscribe("price-updates")?;',
        '    redis::cmd("HSET").arg("h").query::<()>(&mut con)?;',
        '    sqlx::query_as!(User, "UPDATE accounts SET x = 1 RETURNING *").fetch_one(pool).await?;',
        "    Ok(())",
        "}",
      ].join("\n"),
    });
    const ids = edgeIds(g);
    for (const id of [
      "service:svc|http_call|cloud:lambda:resize-image",
      "service:svc|publishes|queue:kinesis:clicks",
      "service:svc|publishes|queue:firehose:logs",
      "queue:sqs:<dynamic>|consumes|service:svc",
      "service:svc|reads_from|cloud:s3:reports",
      "service:svc|writes_to|db:dynamodb:sessions",
      "queue:redis:price-updates|consumes|service:svc",
      "service:svc|queries|db:redis",
      "service:svc|writes_to|db:sql:accounts",
    ]) expect(ids).toContain(id);
    expect(ids).not.toContain("service:svc|reads_from|db:sql:accounts");
  });
});

describe("rust: cross-language stitching", () => {
  it("TS client -> axum route, Go client -> actix route", async () => {
    const g = await scan({
      "orders/Cargo.toml": '[package]\nname = "orders"\n',
      "orders/src/main.rs": [
        "use axum::{routing::get, Router};",
        'fn main() { let app = Router::new().nest("/api", Router::new().route("/orders/:id", get(show))); }',
      ].join("\n"),
      "billing/Cargo.toml": '[package]\nname = "billing"\n',
      "billing/src/main.rs": ['use actix_web::{post, App};', '#[post("/invoices")]', "async fn create() {}", "fn main() { App::new().service(create); }"].join("\n"),
      "web/package.json": '{"name":"web"}',
      "web/src/api.ts": 'export const get = (id: string) => fetch(`http://orders/api/orders/${id}`);\n',
      "worker/go.mod": "module example.com/worker\n\ngo 1.22\n",
      "worker/main.go": 'package main\nimport "net/http"\nfunc main() { http.Post("http://billing/invoices", "application/json", nil) }\n',
    });
    expect(g.nodesById["http:GET:/api/orders/{id}"]).toMatchObject({ kind: "route", service: "orders" });
    expect(g.nodesById["http:POST:/invoices"]).toMatchObject({ kind: "route", service: "billing" });
    const ids = edgeIds(g);
    expect(ids).toContain("service:web|http_call|http:GET:/api/orders/{id}");
    expect(ids).toContain("service:worker|http_call|http:POST:/invoices");
  });

  it("tonic client and server stitch through a .proto", async () => {
    const proto = 'syntax = "proto3";\npackage shop.v1;\nservice OrderService {\n  rpc GetOrder (Req) returns (Res);\n  rpc ListOrders (Req) returns (Res);\n}\nmessage Req {}\nmessage Res {}\n';
    const g = await scan({
      "proto/shop.proto": proto,
      "orders/Cargo.toml": '[package]\nname = "orders"\n',
      "orders/src/main.rs": [
        "pub mod pb { tonic::include_proto!(\"shop.v1\"); }",
        "use pb::order_service_server::{OrderService, OrderServiceServer};",
        "struct Svc;",
        "#[tonic::async_trait]",
        "impl OrderService for Svc {",
        "    async fn get_order(&self, r: Request<Req>) -> Result<Response<Res>, Status> { todo!() }",
        "    async fn list_orders(&self, r: Request<Req>) -> Result<Response<Res>, Status> { todo!() }",
        "}",
        "#[tokio::main]",
        "async fn main() { Server::builder().add_service(OrderServiceServer::new(Svc)).serve(addr).await; }",
      ].join("\n"),
      "checkout/Cargo.toml": '[package]\nname = "checkout"\n',
      "checkout/src/main.rs": [
        "use shop::order_service_client::OrderServiceClient;",
        "async fn run() {",
        '    let mut client = OrderServiceClient::connect("http://orders:50051").await.unwrap();',
        "    let r = client.get_order(tonic::Request::new(req)).await;",
        "}",
      ].join("\n"),
    });
    expect(g.nodesById["grpc:shop.v1.OrderService/GetOrder"]).toMatchObject({ kind: "rpc", service: "orders" });
    expect(g.nodesById["grpc:shop.v1.OrderService/ListOrders"]).toMatchObject({ kind: "rpc", service: "orders" });
    expect(edgeIds(g)).toContain("service:checkout|rpc_call|grpc:shop.v1.OrderService/GetOrder");
  });

  it("tonic without a proto uses include_proto! for the package and PascalCases methods", async () => {
    const f = await rsFacts(
      [
        'pub mod hello { tonic::include_proto!("helloworld"); }',
        "use hello::greeter_client::GreeterClient;",
        "async fn run() {",
        '    let mut c = GreeterClient::connect("http://g").await.unwrap();',
        "    c.say_hello(req).await;",
        "}",
      ].join("\n"),
    );
    expect(f.rpcCalls.map((r) => `${r.service}/${r.method} ${r.confidence}`)).toEqual(["helloworld.Greeter/SayHello inferred"]);
  });
});
