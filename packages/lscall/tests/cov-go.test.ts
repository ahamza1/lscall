import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runScan } from "../src/cli/scan.js";
import { makeCtx } from "./helpers.js";

const GO_MOD = "module github.com/acme/svc\n\ngo 1.22\n";

/** Full scan of one Go file (`svc/main.go`); returns the service's edges (id -> edge). */
async function edgesOf(src: string[]) {
  const { dir } = makeCtx({ "svc/go.mod": GO_MOD, "svc/main.go": src.join("\n") });
  const { graph } = await runScan([dir], join(dir, ".lscall/graph.json"), dir, {});
  const out: Record<string, { rule?: string; confidence: string }> = {};
  for (const [id, e] of Object.entries(graph.edgesById)) if (id.includes("service:svc")) out[id] = e as { rule?: string; confidence: string };
  return out;
}
const ids = (e: Record<string, unknown>) => Object.keys(e).sort();

describe("go coverage: LLM SDKs", () => {
  it("anthropic, openai-go, go-openai, genai, bedrock; Azure OpenAI wins over openai", async () => {
    const e = await edgesOf([
      "package main",
      "import (",
      '  "github.com/anthropics/anthropic-sdk-go"',
      '  "github.com/openai/openai-go"',
      '  "github.com/aws/aws-sdk-go-v2/service/bedrockruntime"',
      '  "google.golang.org/genai"',
      ")",
      "func main() {",
      "  ac := anthropic.NewClient()",
      "  ac.Messages.New(ctx, anthropic.MessageNewParams{})",
      "  oc := openai.NewClient()",
      "  oc.Chat.Completions.New(ctx, openai.ChatCompletionNewParams{})",
      "  br := bedrockruntime.NewFromConfig(cfg)",
      "  br.Converse(ctx, &bedrockruntime.ConverseInput{})",
      "  gc, _ := genai.NewClient(ctx, &genai.ClientConfig{})",
      '  gc.Models.GenerateContent(ctx, "gemini-2.0-flash", genai.Text("hi"), nil)',
      "}",
    ]);
    expect(ids(e)).toEqual(
      [
        "service:svc|http_call|saas:anthropic",
        "service:svc|http_call|saas:openai",
        "service:svc|http_call|saas:bedrock",
        "service:svc|http_call|saas:gemini",
      ].sort(),
    );
    expect(e["service:svc|http_call|saas:gemini"].rule).toBe("go/genai-api");
  });

  it("package-level helpers alone do not count (genai.Text, anthropic.NewUserMessage)", async () => {
    const e = await edgesOf([
      "package main",
      'import ("github.com/anthropics/anthropic-sdk-go"; "google.golang.org/genai")',
      'func f() { anthropic.NewUserMessage(anthropic.NewTextBlock("x")); genai.Text("x") }',
    ]);
    expect(ids(e)).toEqual([]);
  });

  it("openai-go with azure options and go-openai DefaultAzureConfig -> saas:azure-openai only", async () => {
    const e = await edgesOf([
      "package main",
      "import (",
      '  "github.com/openai/openai-go"',
      '  "github.com/openai/openai-go/azure"',
      ")",
      "func main() {",
      '  c := openai.NewClient(azure.WithEndpoint(ep, "2024-06-01"), azure.WithAPIKey(k))',
      "  c.Chat.Completions.New(ctx, p)",
      "}",
    ]);
    expect(ids(e)).toEqual(["service:svc|http_call|saas:azure-openai"]);
    const e2 = await edgesOf([
      "package main",
      'import openai "github.com/sashabaranov/go-openai"',
      "func main() {",
      "  cfg := openai.DefaultAzureConfig(key, url)",
      "  az := openai.NewClientWithConfig(cfg)",
      "  az.CreateChatCompletion(ctx, req)",
      "}",
      "func plain() {",
      "  c := openai.NewClient(key)",
      "  c.CreateChatCompletion(ctx, req)",
      "}",
    ]);
    expect(ids(e2)).toEqual(["service:svc|http_call|saas:azure-openai", "service:svc|http_call|saas:openai"]);
  });
});

describe("go coverage: AWS", () => {
  it("lambda, secrets manager, eventbridge, kinesis, firehose", async () => {
    const e = await edgesOf([
      "package main",
      "import (",
      '  "github.com/aws/aws-sdk-go-v2/aws"',
      '  "github.com/aws/aws-sdk-go-v2/service/lambda"',
      '  "github.com/aws/aws-sdk-go-v2/service/secretsmanager"',
      '  "github.com/aws/aws-sdk-go-v2/service/eventbridge"',
      '  "github.com/aws/aws-sdk-go-v2/service/kinesis"',
      '  "github.com/aws/aws-sdk-go-v2/service/firehose"',
      ")",
      "func main() {",
      "  l := lambda.NewFromConfig(cfg)",
      '  l.Invoke(ctx, &lambda.InvokeInput{FunctionName: aws.String("resize-image")})',
      "  sm := secretsmanager.NewFromConfig(cfg)",
      '  sm.GetSecretValue(ctx, &secretsmanager.GetSecretValueInput{SecretId: aws.String("db-pass")})',
      "  eb := eventbridge.NewFromConfig(cfg)",
      "  eb.PutEvents(ctx, &eventbridge.PutEventsInput{Entries: entries})",
      "  k := kinesis.NewFromConfig(cfg)",
      '  k.PutRecord(ctx, &kinesis.PutRecordInput{StreamName: aws.String("clicks")})',
      '  k.PutRecords(ctx, &kinesis.PutRecordsInput{StreamARN: aws.String("arn:aws:kinesis:eu-west-1:1:stream/views")})',
      "  fh := firehose.NewFromConfig(cfg)",
      '  fh.PutRecordBatch(ctx, &firehose.PutRecordBatchInput{DeliveryStreamName: aws.String("audit")})',
      "}",
    ]);
    expect(ids(e)).toEqual(
      [
        "service:svc|http_call|cloud:lambda:resize-image",
        "service:svc|uses|cloud:secretsmanager:db-pass",
        "service:svc|publishes|queue:eventbridge:default",
        "service:svc|publishes|queue:kinesis:clicks",
        "service:svc|publishes|queue:kinesis:views",
        "service:svc|publishes|queue:firehose:audit",
      ].sort(),
    );
    expect(e["service:svc|publishes|queue:eventbridge:default"].confidence).toBe("inferred");
  });
});

describe("go coverage: RabbitMQ", () => {
  it("amqp091-go named / default exchange, consume; streadway Publish", async () => {
    const e = await edgesOf([
      "package main",
      "import (",
      '  amqp "github.com/rabbitmq/amqp091-go"',
      ")",
      "type bus struct { ch *amqp.Channel }",
      'func (b *bus) emit() { b.ch.PublishWithContext(ctx, "", "emails", false, false, amqp.Publishing{}) }',
      "func main() {",
      "  conn, _ := amqp.Dial(url)",
      "  ch, _ := conn.Channel()",
      '  ch.PublishWithContext(ctx, "orders-x", "created", false, false, amqp.Publishing{})',
      '  ch.Consume("invoices", "", true, false, false, false, nil)',
      "}",
    ]);
    expect(ids(e)).toEqual(
      [
        "service:svc|publishes|queue:rabbitmq:orders-x",
        "service:svc|publishes|queue:rabbitmq:emails",
        "queue:rabbitmq:invoices|consumes|service:svc",
      ].sort(),
    );
    const e2 = await edgesOf([
      "package main",
      'import "github.com/streadway/amqp"',
      "func main() {",
      "  conn, _ := amqp.Dial(url)",
      "  ch, _ := conn.Channel()",
      '  ch.Publish("", "jobs", false, false, amqp.Publishing{})',
      '  ch.Publish("events", "k", false, false, amqp.Publishing{})',
      "}",
    ]);
    expect(ids(e2)).toEqual(["service:svc|publishes|queue:rabbitmq:events", "service:svc|publishes|queue:rabbitmq:jobs"]);
  });
});

describe("go coverage: MongoDB", () => {
  it("inline chain, local collection variable, struct field handle; read vs write", async () => {
    const e = await edgesOf([
      "package main",
      "import (",
      '  "go.mongodb.org/mongo-driver/v2/mongo"',
      ")",
      "type repo struct { coll *mongo.Collection }",
      'func newRepo(db *mongo.Database) *repo { return &repo{coll: db.Collection("Orders")} }',
      "func (r *repo) add() { r.coll.InsertOne(ctx, doc) }",
      "func main() {",
      "  client, _ := mongo.Connect(opts)",
      '  client.Database("shop").Collection("users").FindOne(ctx, filter)',
      '  coll := client.Database("shop").Collection("audit")',
      "  coll.DeleteMany(ctx, filter)",
      "  coll.Aggregate(ctx, pipeline)",
      '  client.Database("shop").Collection("x")',
      "}",
    ]);
    expect(ids(e)).toEqual(
      [
        "service:svc|reads_from|db:mongo:users",
        "service:svc|writes_to|db:mongo:audit",
        "service:svc|reads_from|db:mongo:audit",
        "service:svc|writes_to|db:mongo:orders",
      ].sort(),
    );
    expect(e["service:svc|writes_to|db:mongo:audit"].rule).toBe("go/mongo-write");
  });
});

describe("go coverage: GCP Pub/Sub + Azure", () => {
  it("pubsub v1 Topic/Subscription and v2 Publisher/Subscriber", async () => {
    const e = await edgesOf([
      "package main",
      'import "cloud.google.com/go/pubsub"',
      "func main() {",
      '  client, _ := pubsub.NewClient(ctx, "proj")',
      '  t := client.Topic("orders")',
      "  t.Publish(ctx, &pubsub.Message{Data: b})",
      '  client.Subscription("orders-sub").Receive(ctx, handle)',
      '  client.Publisher("projects/p/topics/refunds").Publish(ctx, m)',
      '  sub := client.Subscriber("refunds-sub")',
      "  sub.Receive(ctx, handle)",
      "}",
    ]);
    expect(ids(e)).toEqual(
      [
        "service:svc|publishes|queue:pubsub:orders",
        "queue:pubsub:orders-sub|consumes|service:svc",
        "service:svc|publishes|queue:pubsub:refunds",
        "queue:pubsub:refunds-sub|consumes|service:svc",
      ].sort(),
    );
  });

  it("service bus sender/receiver, blob upload/download/container, key vault", async () => {
    const e = await edgesOf([
      "package main",
      "import (",
      '  "github.com/Azure/azure-sdk-for-go/sdk/messaging/azservicebus"',
      '  "github.com/Azure/azure-sdk-for-go/sdk/storage/azblob"',
      '  "github.com/Azure/azure-sdk-for-go/sdk/security/keyvault/azsecrets"',
      ")",
      "func main() {",
      "  sb, _ := azservicebus.NewClientFromConnectionString(cs, nil)",
      '  sender, _ := sb.NewSender("orders", nil)',
      "  sender.SendMessage(ctx, msg, nil)",
      '  sb.NewReceiverForQueue("invoices", nil)',
      "  bc, _ := azblob.NewClientFromConnectionString(cs, nil)",
      '  bc.UploadBuffer(ctx, "receipts", "a.pdf", data, nil)',
      '  bc.DownloadFile(ctx, "exports", "b.csv", f, nil)',
      '  bc.ServiceClient().NewContainerClient("logs")',
      "  kv, _ := azsecrets.NewClient(url, cred, nil)",
      '  kv.GetSecret(ctx, "api-key", "", nil)',
      "}",
    ]);
    expect(ids(e)).toEqual(
      [
        "service:svc|publishes|queue:servicebus:orders",
        "queue:servicebus:invoices|consumes|service:svc",
        "service:svc|writes_to|cloud:azureblob:receipts",
        "service:svc|reads_from|cloud:azureblob:exports",
        "service:svc|uses|cloud:azureblob:logs",
        "service:svc|uses|cloud:keyvault:api-key",
      ].sort(),
    );
  });
});

describe("go coverage: go-redis pub/sub + streams", () => {
  it("queue:redis:<name> edges, and no generic db:redis for those calls", async () => {
    const e = await edgesOf([
      "package main",
      'import "github.com/redis/go-redis/v9"',
      "func main() {",
      "  rdb := redis.NewClient(&redis.Options{})",
      '  rdb.Publish(ctx, "notifications", payload)',
      '  rdb.Subscribe(ctx, "chat", "presence")',
      '  rdb.PSubscribe(ctx, "user.*")',
      '  rdb.XAdd(ctx, &redis.XAddArgs{Stream: "events", Values: v})',
      '  rdb.XReadGroup(ctx, &redis.XReadGroupArgs{Group: "g", Streams: []string{"events", "audit", ">", ">"}})',
      "}",
    ]);
    expect(ids(e)).toEqual(
      [
        "service:svc|publishes|queue:redis:notifications",
        "queue:redis:chat|consumes|service:svc",
        "queue:redis:presence|consumes|service:svc",
        "queue:redis:user.*|consumes|service:svc",
        "service:svc|publishes|queue:redis:events",
        "queue:redis:events|consumes|service:svc",
        "queue:redis:audit|consumes|service:svc",
      ].sort(),
    );
  });

  it("other commands stay db:redis", async () => {
    const e = await edgesOf(["package main", 'import "github.com/redis/go-redis/v9"', "func f(rdb *redis.Client) { rdb.Get(ctx, \"k\") }"]);
    expect(ids(e)).toEqual(["service:svc|queries|db:redis"]);
  });
});

describe("go coverage: GORM", () => {
  it("default naming: snake_case + plural", async () => {
    const { gormDefaultTable } = await import("../src/extractors/languages/go.js");
    expect(["User", "OrderItem", "Category", "Address", "Person", "Status", "UserID", "HTTPLog", "Day", "Wolf"].map(gormDefaultTable)).toEqual([
      "users", "order_items", "categories", "addresses", "people", "statuses", "user_ids", "http_logs", "days", "wolves",
    ]);
  });

  it("Table(), Model(), finisher destinations, TableName(), Raw/Exec; read vs write", async () => {
    const { dir } = makeCtx({
      "svc/go.mod": GO_MOD,
      "svc/models.go": ["package main", "type Invoice struct{ ID uint }", 'func (Invoice) TableName() string { return "billing_invoices" }'].join("\n"),
      "svc/main.go": [
        "package main",
        'import "gorm.io/gorm"',
        "type User struct{ ID uint }",
        "type OrderItem struct{ ID uint }",
        "type Category struct{ ID uint }",
        "type Audit struct{ ID uint }",
        'func (a *Audit) TableName() string { return "audit_log" }',
        "type store struct{ db *gorm.DB }",
        "func (s *store) items() { var items []OrderItem; s.db.Where(\"qty > ?\", 1).Find(&items) }",
        "func run(db *gorm.DB, ctx context.Context) {",
        '  db.Table("Accounts").Where("id = ?", 1).First(&row)',
        '  db.Table("ledger").Updates(map[string]any{"x": 1})',
        "  db.WithContext(ctx).Model(&User{}).Where(\"a = ?\", 1).Count(&n)",
        "  var cats []Category",
        "  db.Find(&cats)",
        "  db.Create(&OrderItem{ID: 1})",
        "  u := &User{}",
        "  db.Delete(u)",
        "  db.Save(&Audit{})",
        "  db.First(&Invoice{})",
        "  q := db.Model(&Category{})",
        '  q.Update("name", "x")',
        '  db.Raw("SELECT * FROM reports WHERE id = ?", 1).Scan(&out)',
        '  db.Exec("DELETE FROM sessions")',
        "  db.Find(&unknown)",
        "}",
      ].join("\n"),
    });
    const { graph } = await runScan([dir], join(dir, ".lscall/graph.json"), dir, {});
    const e = Object.keys(graph.edgesById).filter((x) => x.startsWith("service:svc|")).sort();
    expect(e).toEqual(
      [
        "service:svc|reads_from|db:sql:order_items",
        "service:svc|reads_from|db:sql:accounts",
        "service:svc|writes_to|db:sql:ledger",
        "service:svc|reads_from|db:sql:users",
        "service:svc|reads_from|db:sql:categories",
        "service:svc|writes_to|db:sql:order_items",
        "service:svc|writes_to|db:sql:users",
        "service:svc|writes_to|db:sql:audit_log",
        "service:svc|reads_from|db:sql:billing_invoices",
        "service:svc|writes_to|db:sql:categories",
        "service:svc|reads_from|db:sql:reports",
        "service:svc|writes_to|db:sql:sessions",
      ].sort(),
    );
    // convention-derived names are inferred; Table("x"), TableName() and raw SQL stay exact
    expect(graph.edgesById["service:svc|reads_from|db:sql:users"]).toMatchObject({ rule: "go/gorm-read", confidence: "inferred" });
    expect(graph.edgesById["service:svc|reads_from|db:sql:categories"].confidence).toBe("inferred");
    expect(graph.edgesById["service:svc|reads_from|db:sql:accounts"].confidence).toBe("exact");
    expect(graph.edgesById["service:svc|writes_to|db:sql:audit_log"].confidence).toBe("exact");
    expect(graph.edgesById["service:svc|reads_from|db:sql:billing_invoices"].confidence).toBe("exact");
    expect(graph.edgesById["service:svc|reads_from|db:sql:reports"].rule).toBe("go/gorm-raw-read");
  });
});
