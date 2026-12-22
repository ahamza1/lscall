import { describe, expect, it } from "vitest";
import { getLanguageFacts } from "../src/extractors/languages/index.js";
import { loadRulePacks } from "../src/rules/loader.js";
import { matchRules } from "../src/rules/matcher.js";
import { makeCtx } from "./helpers.js";

/** Edges (`id confidence`) of the dotnet pack over one inline C# file. */
async function edges(src: string): Promise<string[]> {
  const { ctx } = makeCtx({ "svc.csproj": "<Project />", "A.cs": src });
  const all = await getLanguageFacts(ctx, ["cs"]);
  const { packs, errors } = loadRulePacks({ custom: [], includeBuiltin: true, languages: ["cs"] });
  expect(errors.filter((e) => e.source.includes("dotnet"))).toEqual([]);
  const res = matchRules(ctx, { files: all }, packs.filter((p) => p.pack === "dotnet"));
  return [...new Set(res.edges.map((e) => `${e.id} ${e.confidence}`))].sort();
}

describe("dotnet coverage: LLM SDKs", () => {
  it("Anthropic (official + Anthropic.SDK), OpenAI, Azure OpenAI, Bedrock", async () => {
    expect(
      await edges(`
using Anthropic;
class A {
  async Task Run() {
    AnthropicClient client = new();
    await client.Messages.Create(new MessageCreateParams { Model = "m" });
    await client.Beta.Messages.CountTokens(p);
    client.Models.List();
  }
}`),
    ).toEqual(["service:svc|http_call|saas:anthropic exact"]);

    expect(
      await edges(`
using Anthropic.SDK;
class A { async Task Run() { var client = new AnthropicClient(); await client.Messages.GetClaudeMessageAsync(p); } }`),
    ).toEqual(["service:svc|http_call|saas:anthropic exact"]);

    expect(
      await edges(`
using OpenAI;
using OpenAI.Chat;
class A {
  private readonly ChatClient _chat;
  public A(ChatClient chat) { _chat = chat; }
  async Task Run() {
    await _chat.CompleteChatAsync(messages);
    var c = new OpenAIClient(key).GetChatClient("gpt-4o");
    c.CompleteChat(messages);
  }
}`),
    ).toEqual(["service:svc|http_call|saas:openai exact"]);

    // Azure: same ChatClient type, but bound to Azure.AI.OpenAI -> never also saas:openai
    expect(
      await edges(`
using Azure;
using Azure.AI.OpenAI;
using OpenAI.Chat;
class A {
  async Task Run(ChatClient injected) {
    var azure = new AzureOpenAIClient(new Uri(endpoint), new AzureKeyCredential(key));
    ChatClient chat = azure.GetChatClient("my-deployment");
    await chat.CompleteChatAsync(messages);
    await injected.CompleteChatStreamingAsync(messages);
    var legacy = new OpenAIClient(new Uri(endpoint), new AzureKeyCredential(key));
    await legacy.GetChatCompletionsAsync(options);
  }
}`),
    ).toEqual(["service:svc|http_call|saas:azure-openai exact"]);

    expect(
      await edges(`
using Amazon.BedrockRuntime;
class A {
  private readonly IAmazonBedrockRuntime _br;
  async Task Run() {
    await _br.ConverseAsync(new ConverseRequest { ModelId = "m" });
    await new AmazonBedrockRuntimeClient().InvokeModelAsync(req);
    await _br.ListAsyncInvokesAsync(x);
  }
}`),
    ).toEqual(["service:svc|http_call|saas:bedrock exact"]);
  });
});

describe("dotnet coverage: AWS", () => {
  it("Lambda invoke: request object inline and as a same-file variable", async () => {
    expect(
      await edges(`
using Amazon.Lambda;
using Amazon.Lambda.Model;
class A {
  private readonly IAmazonLambda _lambda = new AmazonLambdaClient();
  async Task Run() {
    await _lambda.InvokeAsync(new InvokeRequest { FunctionName = "resize-image", Payload = "{}" });
    var req = new InvokeRequest { FunctionName = "arn:aws:lambda:us-east-1:1:function:billing" };
    await _lambda.InvokeAsync(req);
    await _lambda.ListFunctionsAsync();
  }
}`),
    ).toEqual(["service:svc|http_call|cloud:lambda:arn:aws:lambda:us-east-1:1:function:billing exact", "service:svc|http_call|cloud:lambda:resize-image exact"]);
  });

  it("SNS, Secrets Manager", async () => {
    expect(
      await edges(`
using Amazon.SimpleNotificationService;
using Amazon.SimpleNotificationService.Model;
using Amazon.SecretsManager;
using Amazon.SecretsManager.Model;
class A {
  async Task Run(IAmazonSimpleNotificationService sns, IAmazonSecretsManager sm) {
    await sns.PublishAsync(new PublishRequest { TopicArn = "arn:aws:sns:us-east-1:1:order-events", Message = "m" });
    await sns.PublishAsync("arn:aws:sns:us-east-1:1:audit", "m");
    await sm.GetSecretValueAsync(new GetSecretValueRequest { SecretId = "prod/db" });
    await sm.CreateSecretAsync(new CreateSecretRequest { Name = "prod/api" });
  }
}`),
    ).toEqual([
      "service:svc|publishes|queue:sns:audit exact",
      "service:svc|publishes|queue:sns:order-events exact",
      "service:svc|uses|cloud:secretsmanager:prod/api exact",
      "service:svc|uses|cloud:secretsmanager:prod/db exact",
    ]);
  });

  it("DynamoDB: low-level client, DynamoDBContext ([DynamoDBTable] / class name), Table.LoadTable", async () => {
    expect(
      await edges(`
using Amazon.DynamoDBv2;
using Amazon.DynamoDBv2.Model;
using Amazon.DynamoDBv2.DataModel;
using Amazon.DynamoDBv2.DocumentModel;
[DynamoDBTable("Orders")]
public class Order { public string Id { get; set; } }
public class Invoice { public string Id { get; set; } }
class Repo {
  private readonly IAmazonDynamoDB _db;
  private readonly IDynamoDBContext _ctx;
  async Task Run() {
    await _db.GetItemAsync(new GetItemRequest { TableName = "Carts", Key = key });
    await _db.PutItemAsync("Sessions", item);
    await _db.QueryAsync(new QueryRequest { TableName = "Carts" });
    await _ctx.LoadAsync<Order>("1");
    var inv = new Invoice();
    await _ctx.SaveAsync(inv);
    var table = Table.LoadTable(_db, "Events");
    await table.PutItemAsync(doc);
    await table.GetItemAsync("k");
  }
}`),
    ).toEqual([
      "service:svc|reads_from|db:dynamodb:carts exact",
      "service:svc|reads_from|db:dynamodb:events exact",
      "service:svc|reads_from|db:dynamodb:orders exact",
      "service:svc|writes_to|db:dynamodb:events exact",
      "service:svc|writes_to|db:dynamodb:invoice inferred",
      "service:svc|writes_to|db:dynamodb:sessions exact",
    ]);
  });

  it("EventBridge (bus from Entries, default bus), Kinesis, Firehose", async () => {
    expect(
      await edges(`
using Amazon.EventBridge;
using Amazon.EventBridge.Model;
using Amazon.Kinesis;
using Amazon.KinesisFirehose;
class A {
  async Task Run(IAmazonEventBridge eb, IAmazonKinesis kinesis, IAmazonKinesisFirehose firehose) {
    await eb.PutEventsAsync(new PutEventsRequest {
      Entries = new List<PutEventsRequestEntry> { new PutEventsRequestEntry { EventBusName = "arn:aws:events:us-east-1:1:event-bus/orders", Detail = "{}" } }
    });
    await eb.PutEventsAsync(new PutEventsRequest { Entries = new List<PutEventsRequestEntry> { new PutEventsRequestEntry { Source = "s" } } });
    await kinesis.PutRecordAsync(new Amazon.Kinesis.Model.PutRecordRequest { StreamName = "clicks", Data = ms });
    await kinesis.PutRecordsAsync(new PutRecordsRequest { StreamARN = "arn:aws:kinesis:us-east-1:1:stream/views" });
    await kinesis.GetShardIteratorAsync(new GetShardIteratorRequest { StreamName = "clicks" });
    await firehose.PutRecordBatchAsync(new PutRecordBatchRequest { DeliveryStreamName = "audit-lake" });
  }
}`),
    ).toEqual([
      "queue:kinesis:clicks|consumes|service:svc exact",
      "service:svc|publishes|queue:eventbridge:default exact",
      "service:svc|publishes|queue:eventbridge:orders exact",
      "service:svc|publishes|queue:firehose:audit-lake exact",
      "service:svc|publishes|queue:kinesis:clicks exact",
      "service:svc|publishes|queue:kinesis:views exact",
    ]);
  });
});

describe("dotnet coverage: messaging", () => {
  it("RabbitMQ.Client v6: named exchange, default exchange (named args, string.Empty), consume", async () => {
    expect(
      await edges(`
using RabbitMQ.Client;
class A {
  void Run() {
    var factory = new ConnectionFactory { HostName = "localhost" };
    using var connection = factory.CreateConnection();
    using var channel = connection.CreateModel();
    channel.BasicPublish("orders", "created", null, body);
    channel.BasicPublish(exchange: string.Empty, routingKey: "emails", basicProperties: null, body: body);
    channel.BasicPublish("", "sms", null, body);
    channel.BasicConsume(queue: "payments", autoAck: true, consumer: consumer);
    channel.QueueDeclare("payments", false, false, false, null);
  }
}`),
    ).toEqual([
      "queue:rabbitmq:payments|consumes|service:svc exact",
      "service:svc|publishes|queue:rabbitmq:emails exact",
      "service:svc|publishes|queue:rabbitmq:orders exact",
      "service:svc|publishes|queue:rabbitmq:sms exact",
    ]);
  });

  it("RabbitMQ.Client v7: async channel API, IChannel parameter", async () => {
    expect(
      await edges(`
using RabbitMQ.Client;
class A {
  async Task Run(IChannel ch) {
    var factory = new ConnectionFactory();
    await using var conn = await factory.CreateConnectionAsync();
    await using var channel = await conn.CreateChannelAsync();
    await channel.BasicPublishAsync(exchange: "billing", routingKey: "x", body: body);
    await ch.BasicConsumeAsync("invoices", autoAck: false, consumer: c);
  }
}`),
    ).toEqual(["queue:rabbitmq:invoices|consumes|service:svc exact", "service:svc|publishes|queue:rabbitmq:billing exact"]);
  });

  it("GCP Pub/Sub: PublisherClient / SubscriberClient factories, API clients, resource-name helpers", async () => {
    expect(
      await edges(`
using Google.Cloud.PubSub.V1;
class A {
  async Task Run(string projectId) {
    var topic = TopicName.FromProjectTopic(projectId, "orders");
    PublisherClient publisher = await PublisherClient.CreateAsync(topic);
    await publisher.PublishAsync("hello");
    var subscriber = await SubscriberClient.CreateAsync(SubscriptionName.FromProjectSubscription(projectId, "orders-worker"));
    await subscriber.StartAsync((msg, ct) => Task.FromResult(SubscriberClient.Reply.Ack));
    var api = PublisherServiceApiClient.Create();
    api.Publish(new TopicName(projectId, "audit"), messages);
    var subApi = SubscriberServiceApiClient.Create();
    subApi.Pull("projects/p/subscriptions/audit-sub", 10);
  }
}`),
    ).toEqual([
      "queue:pubsub:audit-sub|consumes|service:svc exact",
      "queue:pubsub:orders-worker|consumes|service:svc exact",
      "service:svc|publishes|queue:pubsub:audit exact",
      "service:svc|publishes|queue:pubsub:orders exact",
    ]);
  });

  it("StackExchange.Redis pub/sub + streams -> queue:redis:<name>, without the generic db:redis edge", async () => {
    expect(
      await edges(`
using StackExchange.Redis;
class A {
  async Task Run(IConnectionMultiplexer redis) {
    var sub = redis.GetSubscriber();
    await sub.PublishAsync(RedisChannel.Literal("orders"), "m");
    sub.Subscribe("payments", (ch, msg) => { });
    await sub.SubscribeAsync(RedisChannel.Pattern("audit.*"), (ch, msg) => { });
  }
}`),
    ).toEqual([
      "queue:redis:audit.*|consumes|service:svc exact",
      "queue:redis:payments|consumes|service:svc exact",
      "service:svc|publishes|queue:redis:orders exact",
    ]);

    expect(
      await edges(`
using StackExchange.Redis;
class A {
  async Task Run(IDatabase db) {
    await db.StreamAddAsync("events", "k", "v");
    var entries = await db.StreamReadGroupAsync("events", "grp", "c1", ">");
    await db.StringSetAsync("k", "v");
  }
}`),
    ).toEqual(["queue:redis:events|consumes|service:svc exact", "service:svc|publishes|queue:redis:events exact", "service:svc|queries|db:redis exact"]);
  });
});

describe("dotnet coverage: data + secrets", () => {
  it("MongoDB.Driver: collection in a constructor-assigned field, a local and inline", async () => {
    expect(
      await edges(`
using MongoDB.Driver;
public class UserRepo {
  private readonly IMongoCollection<User> _users;
  private readonly IMongoCollection<Audit> _unnamed;
  public UserRepo(IMongoDatabase db) {
    _users = db.GetCollection<User>("Users");
  }
  async Task Run(IMongoDatabase db) {
    await _users.Find(u => u.Active).ToListAsync();
    await _users.InsertOneAsync(new User());
    var orders = db.GetCollection<Order>("orders");
    await orders.CountDocumentsAsync(FilterDefinition<Order>.Empty);
    await orders.DeleteManyAsync(f);
    await db.GetCollection<Order>("carts").ReplaceOneAsync(f, o);
    await _unnamed.InsertOneAsync(new Audit());
  }
}`),
    ).toEqual([
      "service:svc|reads_from|db:mongo:orders exact",
      "service:svc|reads_from|db:mongo:users exact",
      "service:svc|writes_to|db:mongo:carts exact",
      "service:svc|writes_to|db:mongo:orders exact",
      "service:svc|writes_to|db:mongo:users exact",
    ]);
  });

  it("Azure Key Vault SecretClient", async () => {
    expect(
      await edges(`
using Azure.Identity;
using Azure.Security.KeyVault.Secrets;
class A {
  async Task Run() {
    var client = new SecretClient(new Uri(vaultUri), new DefaultAzureCredential());
    KeyVaultSecret s = await client.GetSecretAsync("db-password");
    client.GetPropertiesOfSecrets();
  }
}`),
    ).toEqual(["service:svc|http_call|saas:entra exact", "service:svc|uses|cloud:keyvault:db-password exact"]);
  });

  it("negative: SecretClient / Table / IConnection without their namespace bind to nothing", async () => {
    expect(
      await edges(`
using MyApp.Infra;
class A {
  async Task Run(SecretClient c, Table t) {
    await c.GetSecretAsync("x");
    await t.PutItemAsync(doc);
  }
}`),
    ).toEqual([]);
  });
});
