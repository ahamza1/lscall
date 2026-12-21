import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runScan } from "../src/cli/scan.js";
import { getLanguageFacts, type LangFileFacts } from "../src/extractors/languages/index.js";
import { goPackageName } from "../src/extractors/languages/go.js";
import { makeCtx } from "./helpers.js";

const GO_MOD = "module github.com/acme/svc\n\ngo 1.22\n";

/** Go facts of `main.go` in a temp module (plus extra files). */
async function goFacts(src: string, extra: Record<string, string> = {}): Promise<LangFileFacts> {
  const { ctx } = makeCtx({ "svc/go.mod": GO_MOD, "svc/main.go": src, ...extra });
  const files = await getLanguageFacts(ctx);
  const f = files.find((x) => x.rel === "svc/main.go");
  if (!f) throw new Error("no facts for main.go");
  return f;
}

/** Full scan (built-in packs) of a temp estate; returns the graph. */
async function scan(files: Record<string, string>) {
  const { dir } = makeCtx(files);
  const { graph } = await runScan([dir], join(dir, ".lscall/graph.json"), dir, {});
  return graph;
}

const routes = (f: LangFileFacts) => f.routes.map((r) => `${r.method} ${r.path}`);

describe("go: imports & package names", () => {
  it("derives local names from import paths", () => {
    expect(goPackageName("github.com/gin-gonic/gin")).toBe("gin");
    expect(goPackageName("github.com/go-chi/chi/v5")).toBe("chi");
    expect(goPackageName("github.com/labstack/echo/v4")).toBe("echo");
    expect(goPackageName("github.com/segmentio/kafka-go")).toBe("kafka");
    expect(goPackageName("github.com/redis/go-redis/v9")).toBe("redis");
    expect(goPackageName("gopkg.in/yaml.v3")).toBe("yaml");
    expect(goPackageName("github.com/aws/aws-sdk-go-v2/service/s3")).toBe("s3");
    expect(goPackageName("database/sql")).toBe("sql");
    expect(goPackageName("github.com/anthropics/anthropic-sdk-go")).toBe("anthropic");
    expect(goPackageName("github.com/openai/openai-go/v2")).toBe("openai");
  });

  it("records imports with aliases and blank imports", async () => {
    const f = await goFacts(['package main', 'import (', '  "net/http"', '  k "github.com/segmentio/kafka-go"', '  _ "github.com/lib/pq"', ')', ""].join("\n"));
    expect(f.imports.map((i) => [i.module, i.local ?? null, i.kind])).toEqual([
      ["net/http", "http", "namespace"],
      ["github.com/segmentio/kafka-go", "k", "namespace"],
      ["github.com/lib/pq", null, "side-effect"],
    ]);
    expect(f.language).toBe("go");
    expect(f.service).toBe("svc");
  });
});

describe("go: HTTP routes", () => {
  it("net/http HandleFunc + ServeMux with Go 1.22 method patterns", async () => {
    const f = await goFacts(
      [
        "package main",
        'import "net/http"',
        "func main() {",
        '  http.HandleFunc("/health", h)',
        "  mux := http.NewServeMux()",
        '  mux.HandleFunc("POST /orders/{id}/items", h)',
        '  mux.Handle("GET example.com/static/{path...}", h)',
        "}",
      ].join("\n"),
    );
    expect(routes(f)).toEqual(["ANY /health", "POST /orders/{id}/items", "GET /static/{path}"]);
    const g = await scan({ "svc/go.mod": GO_MOD, "svc/main.go": ["package main", 'import "net/http"', "func main() {", '  mux := http.NewServeMux()', '  mux.HandleFunc("GET /files/{path...}", h)', "}"].join("\n") });
    expect(g.nodesById["http:GET:/files/{path}"]).toMatchObject({ kind: "route", service: "svc", confidence: "exact" });
  });

  it("gin: verbs, Group prefixes (nested, chained), Handle, :params", async () => {
    const f = await goFacts(
      [
        "package main",
        'import "github.com/gin-gonic/gin"',
        "func main() {",
        "  r := gin.Default()",
        '  r.GET("/ping", h)',
        '  api := r.Group("/api")',
        '  v1 := api.Group("/v1")',
        "  {",
        '    v1.POST("/charges", h)',
        '    v1.DELETE("/charges/:id", h)',
        "  }",
        '  r.Group("/admin").PUT("/users/:id", h)',
        '  r.Handle("PATCH", "/x", h)',
        '  r.Any("/any", h)',
        "}",
      ].join("\n"),
    );
    expect(routes(f)).toEqual(["GET /ping", "POST /api/v1/charges", "DELETE /api/v1/charges/{id}", "PUT /admin/users/{id}", "PATCH /x", "ANY /any"]);
    expect(f.routes.every((r) => r.confidence === "exact" && r.framework === "gin")).toBe(true);
    expect(f.bindings.find((b) => b.name === "v1")).toMatchObject({ module: "github.com/gin-gonic/gin", ctorName: "Default", origin: "derived" });
  });

  it("gin: router group parameter -> inferred (prefix not tracked across functions)", async () => {
    const f = await goFacts(['package main', 'import "github.com/gin-gonic/gin"', "func register(g *gin.RouterGroup) {", '  g.POST("/x", h)', "}", "func eng(e *gin.Engine) { e.GET(\"/y\", h) }"].join("\n"));
    expect(f.routes.map((r) => [r.method, r.path, r.confidence])).toEqual([
      ["POST", "/x", "inferred"],
      ["GET", "/y", "exact"],
    ]);
    expect(f.routes[0].reason).toMatch(/prefix not tracked/);
  });

  it("chi: verbs, Route closures, Group, With, Method", async () => {
    const f = await goFacts(
      [
        "package main",
        'import "github.com/go-chi/chi/v5"',
        "func main() {",
        "  r := chi.NewRouter()",
        '  r.Get("/", h)',
        '  r.Route("/orders", func(r chi.Router) {',
        '    r.Post("/", h)',
        '    r.Route("/{orderID}", func(r chi.Router) {',
        '      r.Get("/", h)',
        "    })",
        "  })",
        "  r.Group(func(r chi.Router) {",
        '    r.With(mw).Delete("/x/{id}", h)',
        "  })",
        '  r.Method("PUT", "/m", h)',
        '  r.Handle("/h", h)',
        "}",
      ].join("\n"),
    );
    expect(routes(f)).toEqual(["GET /", "POST /orders", "GET /orders/{orderID}", "DELETE /x/{id}", "PUT /m", "ANY /h"]);
    expect(f.routes.every((r) => r.confidence === "exact")).toBe(true);
  });

  it("echo: verbs, Group, Add", async () => {
    const f = await goFacts(
      [
        "package main",
        'import "github.com/labstack/echo/v4"',
        "func main() {",
        "  e := echo.New()",
        '  e.GET("/users/:id", h)',
        '  g := e.Group("/admin")',
        '  g.POST("/users", h)',
        '  e.Add("PATCH", "/p", h)',
        "}",
      ].join("\n"),
    );
    expect(routes(f)).toEqual(["GET /users/{id}", "POST /admin/users", "PATCH /p"]);
  });

  it("const prefix -> inferred; unresolvable path -> null", async () => {
    const f = await goFacts(['package main', 'import "github.com/gin-gonic/gin"', 'const base = "/v2"', "func main() {", "  r := gin.New()", '  r.GET(base+"/a", h)', "  r.GET(p, h)", "}"].join("\n"));
    expect(f.routes[0]).toMatchObject({ method: "GET", path: "/v2/a", confidence: "inferred" });
    expect(f.routes[1].path).toBeNull();
  });
});

describe("go: HTTP client calls", () => {
  it("http.Get/Post, NewRequest(WithContext), env base URL, DefaultClient, bound clients", async () => {
    const src = [
      "package main",
      'import ("net/http"; "os")',
      "func main() {",
      '  http.Get("http://orders/orders/1")',
      '  http.Post(os.Getenv("BILLING_URL")+"/billing/charges", "application/json", nil)',
      '  req, _ := http.NewRequest("PUT", "http://x/items", nil)',
      '  req2, _ := http.NewRequestWithContext(ctx, http.MethodDelete, base+"/items/"+id, nil)',
      '  http.DefaultClient.Head("http://x/h")',
      "  c := &http.Client{}",
      '  c.Get("http://x/c")',
      "  http.Get(u)",
      "}",
    ].join("\n");
    const f = await goFacts(src, { "svc/.env": "BILLING_URL=http://billing:8080\n" });
    expect(f.httpCalls.map((c) => [c.method, c.path, c.confidence])).toEqual([
      ["GET", "/orders/1", "exact"],
      ["POST", "/billing/charges", "inferred"],
      ["PUT", "/items", "exact"],
      ["DELETE", "/items/{id}", "inferred"],
      ["HEAD", "/h", "exact"],
      ["GET", "/c", "exact"],
      ["GET", null, "dynamic"],
    ]);
    expect(f.httpCalls[1].evidence).toEqual(["svc/.env:1"]);
  });
});

describe("go: kafka", () => {
  it("kafka-go reader/writer/message", async () => {
    const f = await goFacts(
      [
        "package main",
        'import "github.com/segmentio/kafka-go"',
        'const T = "orders.created"',
        "func main() {",
        "  r := kafka.NewReader(kafka.ReaderConfig{Brokers: b, Topic: T})",
        '  g := kafka.NewReader(kafka.ReaderConfig{GroupID: "x", GroupTopics: []string{"a", "b"}})',
        '  w := &kafka.Writer{Addr: kafka.TCP("k"), Topic: "payments.settled"}',
        '  w2 := kafka.NewWriter(kafka.WriterConfig{Topic: "legacy"})',
        "  w3 := &kafka.Writer{}",
        '  w3.WriteMessages(ctx, kafka.Message{Topic: "per.message", Value: v})',
        "  kafka.NewReader(kafka.ReaderConfig{Topic: topicFromFlag})",
        "}",
      ].join("\n"),
    );
    expect(f.consumers.map((c) => [c.topic, c.confidence])).toEqual([
      ["orders.created", "inferred"],
      ["a", "exact"],
      ["b", "exact"],
      [null, "dynamic"],
    ]);
    expect(f.producers.map((c) => c.topic)).toEqual(["payments.settled", "legacy", "per.message"]);
  });

  it("sarama producer messages, ConsumePartition, consumer group Consume", async () => {
    const f = await goFacts(
      [
        "package main",
        'import "github.com/IBM/sarama"',
        "var topics = []string{\"g1\", \"g2\"}",
        "func main() {",
        "  p, _ := sarama.NewSyncProducer(brokers, cfg)",
        '  p.SendMessage(&sarama.ProducerMessage{Topic: "payments.settled", Value: v})',
        "  c, _ := sarama.NewConsumer(brokers, cfg)",
        '  pc, _ := c.ConsumePartition("orders.created", 0, sarama.OffsetNewest)',
        "  grp, _ := sarama.NewConsumerGroup(brokers, \"gid\", cfg)",
        "  grp.Consume(ctx, topics, handler)",
        '  grp.Consume(ctx, []string{"g3"}, handler)',
        "}",
      ].join("\n"),
    );
    expect(f.producers.map((c) => c.topic)).toEqual(["payments.settled"]);
    expect(f.consumers.map((c) => [c.topic, c.framework])).toEqual([
      ["orders.created", "sarama"],
      ["g1", "sarama"],
      ["g2", "sarama"],
      ["g3", "sarama"],
    ]);
  });

  it("confluent-kafka-go Subscribe / SubscribeTopics / Message", async () => {
    const f = await goFacts(
      [
        "package main",
        'import "github.com/confluentinc/confluent-kafka-go/v2/kafka"',
        'var topic = "out.t"',
        "func main() {",
        "  c, _ := kafka.NewConsumer(cfg)",
        '  c.SubscribeTopics([]string{"in.a", "in.b"}, nil)',
        '  c.Subscribe("in.c", nil)',
        "  p.Produce(&kafka.Message{TopicPartition: kafka.TopicPartition{Topic: &topic}}, nil)",
        "}",
      ].join("\n"),
    );
    expect(f.consumers.map((c) => c.topic)).toEqual(["in.a", "in.b", "in.c"]);
    expect(f.producers.map((c) => [c.topic, c.confidence])).toEqual([["out.t", "inferred"]]);
  });
});

describe("go: gRPC", () => {
  const PROTO = 'syntax = "proto3";\npackage acme.billing.v1;\nservice Billing {\n  rpc Charge (A) returns (B);\n  rpc Refund (A) returns (B);\n}\n';

  it("server registration expands proto rpcs; client calls resolve to proto service", async () => {
    const f = await goFacts(
      [
        "package main",
        'import ("google.golang.org/grpc"; pb "github.com/acme/svc/gen/billingv1")',
        "type client struct { billing pb.BillingClient }",
        "func main() {",
        "  s := grpc.NewServer()",
        "  pb.RegisterBillingServer(s, &srv{})",
        "  conn, _ := grpc.Dial(addr)",
        "  c := pb.NewBillingClient(conn)",
        "  c.Charge(ctx, req)",
        "  c.NotAnRpc(ctx)",
        "  pb.NewBillingClient(conn).Refund(ctx, req)",
        "}",
        "func (x *client) do() { x.billing.Refund(ctx, req) }",
      ].join("\n"),
      { "svc/proto/billing.proto": PROTO },
    );
    expect(f.rpcServers.map((s) => `${s.service}/${s.method}`)).toEqual(["acme.billing.v1.Billing/Charge", "acme.billing.v1.Billing/Refund"]);
    expect(f.rpcCalls.map((c) => [`${c.service}/${c.method}`, c.confidence])).toEqual([
      ["acme.billing.v1.Billing/Charge", "exact"],
      ["acme.billing.v1.Billing/Refund", "exact"],
      ["acme.billing.v1.Billing/Refund", "exact"],
    ]);
  });

  it("without a proto: impl methods + package from import path (inferred client)", async () => {
    const f = await goFacts(
      [
        "package main",
        'import ("google.golang.org/grpc"; pb "github.com/acme/svc/gen/billingpb")',
        "type srv struct{ pb.UnimplementedBillingServer }",
        "func (s *srv) Charge(ctx context.Context, r *pb.Req) (*pb.Res, error) { return nil, nil }",
        "func (s *srv) helper() {}",
        "func main() {",
        "  pb.RegisterBillingServer(grpc.NewServer(), &srv{})",
        "  pb.NewBillingClient(conn).Charge(ctx, r)",
        "}",
      ].join("\n"),
    );
    expect(f.rpcServers.map((s) => `${s.service}/${s.method}`)).toEqual(["billing.Billing/Charge"]);
    expect(f.rpcCalls[0]).toMatchObject({ service: "billing.Billing", method: "Charge", confidence: "inferred" });
  });

  it("SDK NewXClient functions are not gRPC stubs", async () => {
    const f = await goFacts(['package main', 'import ("google.golang.org/grpc"; "github.com/redis/go-redis/v9")', "func main() {", "  r := redis.NewClusterClient(opts)", "  r.Get(ctx, \"k\")", "}"].join("\n"));
    expect(f.rpcCalls).toEqual([]);
  });
});

describe("go: rule pack (rules/go.yaml)", () => {
  it("database/sql read/write by verb, typed struct fields, pgx, s3 with aws.String, sqs, dynamodb, redis, stripe", async () => {
    const g = await scan({
      "svc/go.mod": GO_MOD,
      "svc/main.go": [
        "package main",
        "import (",
        '  "database/sql"',
        '  "github.com/aws/aws-sdk-go-v2/aws"',
        '  "github.com/aws/aws-sdk-go-v2/service/s3"',
        '  "github.com/aws/aws-sdk-go-v2/service/sqs"',
        '  "github.com/aws/aws-sdk-go-v2/service/dynamodb"',
        '  "github.com/jackc/pgx/v5/pgxpool"',
        '  "github.com/redis/go-redis/v9"',
        '  "github.com/stripe/stripe-go/v76"',
        '  "github.com/stripe/stripe-go/v76/paymentintent"',
        ")",
        "type repo struct { db *sql.DB }",
        "func (r *repo) list() { r.db.Query(\"SELECT * FROM Invoices WHERE x = $1\", 1) }",
        "func main() {",
        '  db, _ := sql.Open("postgres", dsn)',
        '  db.Exec("UPDATE accounts SET x = 1")',
        "  tx, _ := db.Begin()",
        '  tx.ExecContext(ctx, "DELETE FROM sessions")',
        "  db.Query(q)",
        "  pool, _ := pgxpool.New(ctx, dsn)",
        '  pool.QueryRow(ctx, "SELECT id FROM refunds")',
        "  client := s3.NewFromConfig(cfg)",
        '  client.PutObject(ctx, &s3.PutObjectInput{Bucket: aws.String("receipts"), Key: aws.String(k)})',
        '  client.GetObject(ctx, &s3.GetObjectInput{Bucket: aws.String("receipts")})',
        "  q := sqs.NewFromConfig(cfg)",
        '  q.SendMessage(ctx, &sqs.SendMessageInput{QueueUrl: aws.String("https://sqs.us-east-1.amazonaws.com/1/jobs")})',
        "  d := dynamodb.NewFromConfig(cfg)",
        '  d.PutItem(ctx, &dynamodb.PutItemInput{TableName: aws.String("Ledger")})',
        "  rdb := redis.NewClient(&redis.Options{})",
        '  rdb.Get(ctx, "k")',
        '  stripe.Key = "sk"',
        '  stripe.String("x")',
        "  paymentintent.New(params)",
        "}",
      ].join("\n"),
    });
    const edges = Object.keys(g.edgesById).filter((e) => e.startsWith("service:svc|"));
    expect(edges.sort()).toEqual(
      [
        "service:svc|reads_from|db:sql:invoices",
        "service:svc|writes_to|db:sql:accounts",
        "service:svc|writes_to|db:sql:sessions",
        "service:svc|reads_from|db:sql:refunds",
        "service:svc|writes_to|cloud:s3:receipts",
        "service:svc|reads_from|cloud:s3:receipts",
        "service:svc|publishes|queue:sqs:jobs",
        "service:svc|writes_to|db:dynamodb:ledger",
        "service:svc|queries|db:redis",
        "service:svc|http_call|saas:stripe",
      ].sort(),
    );
    expect(g.edgesById["service:svc|writes_to|cloud:s3:receipts"]).toMatchObject({ rule: "go/aws-s3-write", confidence: "exact", layer: "cloud" });
    expect(g.edgesById["service:svc|reads_from|db:sql:invoices"].rule).toBe("go/sql-read");
  });
});

// ---------------------------------------------------------------- estate fixture

const FIXTURE = join(__dirname, "../fixtures/polyglot-estate/go-billing");
const OUT = mkdtempSync(join(tmpdir(), "lscall-go-"));

describe("go-billing fixture (runScan)", () => {
  it("produces the estate ids", async () => {
    const out = join(OUT, "go-billing-a.json");
    const { graph } = await runScan([FIXTURE], out, FIXTURE, {});
    const edges = Object.keys(graph.edgesById);
    expect(edges).toEqual(
      expect.arrayContaining([
        "http:POST:/billing/charges|http_call|service:go-billing",
        "http:GET:/billing/charges/{id}|http_call|service:go-billing",
        "kafka:orders.created|consumes|service:go-billing",
        "service:go-billing|publishes|kafka:payments.settled",
        "grpc:billing.Billing/Charge|rpc_call|service:go-billing",
        "service:go-billing|writes_to|db:sql:payments",
        "service:go-billing|reads_from|db:sql:payments",
      ]),
    );
    expect(graph.nodesById["service:go-billing"]).toBeDefined();
    expect(graph.nodesById["http:POST:/billing/charges"]).toMatchObject({ kind: "route", service: "go-billing", confidence: "exact", meta: { method: "POST" } });
    expect(graph.nodesById["grpc:billing.Billing/Charge"]).toMatchObject({ kind: "rpc", service: "go-billing" });
    expect(graph.edgesById["kafka:orders.created|consumes|service:go-billing"].confidence).toBe("exact");
    expect(graph.meta.languages).toEqual(["go"]);
  });

  it("is deterministic (byte-identical double scan)", async () => {
    const a = join(OUT, "go-billing-1.json");
    const b = join(OUT, "go-billing-2.json");
    await runScan([FIXTURE], a, FIXTURE, {});
    await runScan([FIXTURE], b, FIXTURE, {});
    expect(readFileSync(b, "utf8")).toBe(readFileSync(a, "utf8"));
  });
});

describe("go: SQL with a dynamic table name", () => {
  it("pgx Query(\"SELECT ... FROM \" + envVar) -> db:sql:<dynamic> with a reason, not dropped", async () => {
    const { dir } = makeCtx({
      "svc/go.mod": "module example.com/svc\n\ngo 1.22\n",
      "svc/main.go": [
        "package main",
        'import ("context"; "os"; "github.com/jackc/pgx/v5/pgxpool")',
        "func load(pool *pgxpool.Pool) {",
        '  table := os.Getenv("TABLE_NAME")',
        '  query := "SELECT id, name FROM " + table',
        "  pool.Query(context.Background(), query)",
        "}",
      ].join("\n"),
    });
    const { graph } = await runScan([dir], join(dir, ".lscall/graph.json"), dir, { langs: ["go"] });
    const e = graph.edgesById["service:svc|reads_from|db:sql:<dynamic>"];
    expect(e).toBeDefined();
    expect(e.confidence).toBe("dynamic");
    expect(e.ambiguityReason).toMatch(/TABLE_NAME/);
  });
});

describe("go: gorilla/mux routes", () => {
  it("HandleFunc/Handle + .Methods(...), PathPrefix().Subrouter() prefixes, no .Methods -> ANY", async () => {
    const { dir } = makeCtx({
      "svc/go.mod": "module example.com/svc\n\ngo 1.22\n",
      "svc/main.go": [
        "package main",
        'import ("net/http"; "github.com/gorilla/mux")',
        "func main() {",
        "  r := mux.NewRouter()",
        '  r.HandleFunc("/cart", h).Methods(http.MethodGet, http.MethodHead)',
        '  r.HandleFunc("/cart", h).Methods("POST")',
        '  r.Handle("/product/{id}", hh).Methods(http.MethodGet)',
        '  r.HandleFunc("/_healthz", h)',
        '  api := r.PathPrefix("/api").Subrouter()',
        '  api.HandleFunc("/items/{id:[0-9]+}", h).Methods("DELETE")',
        "}",
      ].join("\n"),
    });
    const { graph } = await runScan([dir], join(dir, ".lscall/graph.json"), dir, { langs: ["go"] });
    expect(Object.keys(graph.edgesById).filter((e) => e.startsWith("http:")).sort()).toEqual([
      "http:ANY:/_healthz|http_call|service:svc",
      "http:DELETE:/api/items/{id}|http_call|service:svc",
      "http:GET:/cart|http_call|service:svc",
      "http:GET:/product/{id}|http_call|service:svc",
      "http:HEAD:/cart|http_call|service:svc",
      "http:POST:/cart|http_call|service:svc",
    ]);
    expect(graph.nodesById["http:GET:/cart"]).toMatchObject({ confidence: "exact" });
    expect(graph.nodesById["http:GET:/cart"].locations[0]).toMatchObject({ file: "svc/main.go", line: 5 });
  });
});
