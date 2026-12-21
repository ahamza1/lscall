import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runScan } from "../src/cli/scan.js";
import { getLanguageFacts, type LangFileFacts } from "../src/extractors/languages/index.js";
import { matchRules } from "../src/rules/matcher.js";
import { loadRulePacks } from "../src/rules/loader.js";
import { makeCtx } from "./helpers.js";

const FIXTURE = join(__dirname, "..", "fixtures", "polyglot-estate", "dotnet-ledger");

/** Facts for inline C# files (relative path -> source); csproj gives the service name. */
async function facts(files: Record<string, string>): Promise<{ all: LangFileFacts[]; ctx: ReturnType<typeof makeCtx>["ctx"] }> {
  const { ctx } = makeCtx({ "svc.csproj": "<Project />", ...files });
  return { all: await getLanguageFacts(ctx, ["cs"]), ctx };
}
const one = async (src: string, extra: Record<string, string> = {}) => (await facts({ "A.cs": src, ...extra })).all.find((f) => f.rel === "A.cs")!;
const routes = (f: LangFileFacts) => f.routes.map((r) => `${r.method} ${r.path} ${r.confidence}`);
const calls = (f: LangFileFacts) => f.httpCalls.map((r) => `${r.method} ${r.path} ${r.confidence}`);

async function ruleEdges(files: Record<string, string>): Promise<string[]> {
  const { all, ctx } = await facts(files);
  const { packs, errors } = loadRulePacks({ custom: [], includeBuiltin: true, languages: ["cs"] });
  expect(errors).toEqual([]);
  const res = matchRules(ctx, { files: all }, packs.filter((p) => p.pack === "dotnet"));
  return [...new Set(res.edges.map((e) => `${e.id} ${e.confidence}`))].sort();
}

describe("C# extractor: routes", () => {
  it("controllers: [Route] with [controller] token + verb templates, absolute and constrained templates", async () => {
    const f = await one(`
using Microsoft.AspNetCore.Mvc;
[ApiController]
[Route("api/[controller]")]
public class OrderItemsController : ControllerBase {
  [HttpGet] public IActionResult List() => Ok();
  [HttpGet("{id:int}")] public IActionResult Get(int id) => Ok();
  [HttpPost("{id}/[action]")] public IActionResult ShipAsync(int id) => Ok();
  [HttpPut("{id?}")] public IActionResult Put(int? id) => Ok();
  [HttpDelete("~/admin/items/{**rest}")] public IActionResult Purge(string rest) => Ok();
  [Route("by-sku/{sku:regex(^[[A-Z]]+$)}")] [HttpPatch] public IActionResult Patch(string sku) => Ok();
  public void NotAnAction() {}
}`);
    expect(routes(f)).toEqual([
      "GET /api/orderitems exact",
      "GET /api/orderitems/{id} exact",
      "POST /api/orderitems/{id}/ship exact",
      "PUT /api/orderitems/{id} exact",
      "DELETE /admin/items/{rest} exact",
      "PATCH /api/orderitems/by-sku/{sku} exact",
    ]);
    expect(f.routes[0].framework).toBe("aspnet-mvc");
  });

  it("minimal APIs: Map* verbs, MapGroup variables, inline and nested groups, MapMethods", async () => {
    const f = await one(`
var app = WebApplication.CreateBuilder(args).Build();
app.MapGet("/health", () => "ok");
var api = app.MapGroup("/api").WithTags("api");
var v1 = api.MapGroup("v1");
v1.MapPut("/items/{id:guid}", (Guid id) => Results.Ok());
app.MapGroup("/ledger").RequireAuthorization().MapPost("/entries", () => 1);
app.MapMethods("/opts", new[] { "OPTIONS", "HEAD" }, () => 1);
app.MapDelete(Routes.Item, (int id) => 1);
mapper.Map(source, dest);
static class Routes { public const string Item = "/items/{id}"; }
`);
    expect(routes(f)).toEqual([
      "GET /health exact",
      "PUT /api/v1/items/{id} exact",
      "POST /ledger/entries exact",
      "OPTIONS /opts exact",
      "HEAD /opts exact",
      "DELETE /items/{id} inferred",
    ]);
  });
});

describe("C# extractor: HttpClient", () => {
  it("verbs, JSON helpers, SendAsync(HttpRequestMessage), BaseAddress joining", async () => {
    const f = await one(`
using System.Net.Http.Json;
public class C {
  private readonly HttpClient _http;
  private readonly IHttpClientFactory _factory;
  public C(HttpClient http, IHttpClientFactory factory) { _http = http; _factory = factory; }
  public async Task Run(int id) {
    await _http.GetAsync("/orders");
    await _http.PostAsJsonAsync("/orders", new { A = 1 });
    await this._http.DeleteAsync($"/orders/{id}");
    await _http.GetFromJsonAsync<Order>(new Uri("http://orders:8080/orders/7"));
    await _http.SendAsync(new HttpRequestMessage(HttpMethod.Put, "/orders/1"));
    var req = new HttpRequestMessage(HttpMethod.Patch, "/orders/2");
    await _http.SendAsync(req);
    var api = new HttpClient { BaseAddress = new Uri("http://billing:9000/billing/") };
    await api.PostAsync("charges", null);
    var c2 = _factory.CreateClient();
    await c2.GetStringAsync(path);
    await repo.GetAsync("/not-http");
  }
}`);
    expect(calls(f)).toEqual([
      "GET /orders exact",
      "POST /orders exact",
      "DELETE /orders/{id} inferred",
      "GET /orders/7 exact",
      "PUT /orders/1 exact",
      "PATCH /orders/2 exact",
      "POST /billing/charges exact",
      "GET null dynamic",
    ]);
  });

  it("typed client BaseAddress from env (AddHttpClient<T> in another file) and IConfiguration via appsettings.json", async () => {
    const { all } = await facts({
      "Program.cs": `
builder.Services.AddHttpClient<NotifyClient>(c => c.BaseAddress = new Uri(Environment.GetEnvironmentVariable("NOTIFY_URL")));
builder.Services.AddHttpClient("billing", c => { c.BaseAddress = new Uri(builder.Configuration["Billing:Url"]); });`,
      "NotifyClient.cs": `
public class NotifyClient {
  private readonly HttpClient _http;
  private readonly IHttpClientFactory _f;
  public NotifyClient(HttpClient http, IHttpClientFactory f) { _http = http; _f = f; }
  public Task A() => _http.PostAsync("notifications", null);
  public Task B() => _f.CreateClient("billing").PostAsync("charges", null);
}`,
      "appsettings.json": `{ "Billing": { "Url": "http://billing:9000/billing/" } }`,
    });
    const nc = all.find((f) => f.rel === "NotifyClient.cs")!;
    expect(calls(nc)).toEqual(["POST /notifications inferred", "POST /billing/charges inferred"]);
    expect(nc.httpCalls[0].reason).toMatch(/unresolved env var: NOTIFY_URL/);
    expect(nc.httpCalls[1].evidence).toEqual(["appsettings.json:1"]);
  });
});

describe("C# extractor: messaging", () => {
  it("Confluent.Kafka Subscribe / Produce(Async) and MassTransit consumers / publishers", async () => {
    const f = await one(`
using Confluent.Kafka;
using MassTransit;
public class W {
  const string Topic = "orders.created";
  private readonly IProducer<string, string> _producer;
  private readonly IPublishEndpoint _publish;
  public async Task Run(ConsumerConfig cfg, string dyn) {
    using var consumer = new ConsumerBuilder<string, string>(cfg).Build();
    consumer.Subscribe("payments.settled");
    consumer.Subscribe(new[] { "a.one", "a.two" });
    consumer.Subscribe(new List<string> { Topic });
    await _producer.ProduceAsync("ledger.posted", new Message<string, string>());
    _producer.Produce(new TopicPartition("ledger.audit", new Partition(0)), msg);
    await _producer.ProduceAsync(dyn, msg);
    await _publish.Publish<OrderCreated>(new { Id = 1 });
    await _publish.Publish(new OrderShipped { Id = 1 });
  }
}
public class OrderCreatedConsumer : IConsumer<OrderCreated> {
  public Task Consume(ConsumeContext<OrderCreated> context) => context.Publish(new OrderBilled());
}`);
    expect(f.consumers.map((c) => `${c.system}:${c.topic} ${c.confidence}`)).toEqual([
      "kafka:payments.settled exact",
      "kafka:a.one exact",
      "kafka:a.two exact",
      "kafka:orders.created inferred",
      "masstransit:OrderCreated exact",
    ]);
    expect(f.producers.map((c) => `${c.system}:${c.topic} ${c.confidence}`)).toEqual([
      "kafka:ledger.posted exact",
      "kafka:ledger.audit exact",
      "kafka:null dynamic",
      "masstransit:OrderCreated exact",
      "masstransit:OrderShipped exact",
      "masstransit:OrderBilled exact",
    ]);
  });
});

describe("C# extractor: bindings, imports, rule pack", () => {
  it("usings, aliases, typed bindings and inline creations feed the matcher", async () => {
    const f = await one(`
using Amazon.S3;
using Amazon.S3.Model;
using K = Confluent.Kafka;
public class S { private readonly IAmazonS3 _s3; public S(IAmazonS3 s3) { _s3 = s3; } }`);
    expect(f.imports.map((i) => `${i.module}${i.local ? " as " + i.local : ""}`)).toEqual(["Amazon.S3", "Amazon.S3.Model", "Confluent.Kafka as K"]);
    expect(f.bindings.map((b) => `${b.name}:${b.module}:${b.ctorName ?? ""}:${b.origin}`)).toEqual([
      "K:Confluent.Kafka::import",
      "_s3:Amazon.S3:IAmazonS3:inject",
      "s3:Amazon.S3:IAmazonS3:inject",
    ]);
  });

  it("rules/dotnet.yaml: S3, SQS, Service Bus, Blob, Stripe, Redis, Dapper, EF Core", async () => {
    const edges = await ruleEdges({
      "Models.cs": `
[Table("ledger_entries")] public class LedgerEntry { public int Id { get; set; } }
public class Payment { public int Id { get; set; } }
public class Audit { public int Id { get; set; } }
public class AppDb : DbContext {
  public DbSet<LedgerEntry> LedgerEntries { get; set; }
  public DbSet<Payment> Payments { get; set; }
  public DbSet<Audit> AuditLog { get; set; }
  protected override void OnModelCreating(ModelBuilder modelBuilder) { modelBuilder.Entity<Payment>().ToTable("payments_v2"); }
}`,
      "A.cs": `
using Amazon.S3;
using Amazon.S3.Model;
using Amazon.SQS;
using Amazon.SQS.Model;
using Azure.Messaging.ServiceBus;
using Azure.Storage.Blobs;
using Dapper;
using Npgsql;
using StackExchange.Redis;
using Stripe;
public class Svc {
  private readonly IAmazonS3 _s3;
  private readonly AppDb _db;
  public async Task Run(NpgsqlConnection conn, IAmazonSQS sqs) {
    await _s3.PutObjectAsync(new PutObjectRequest { BucketName = "receipts", Key = "k" });
    await _s3.GetObjectAsync("archive", "k");
    await sqs.SendMessageAsync(new SendMessageRequest { QueueUrl = "https://sqs.eu-west-1.amazonaws.com/1/ledger-events" });
    var sb = new ServiceBusClient("cs");
    var sender = sb.CreateSender("invoices");
    var blobs = new BlobServiceClient("cs");
    blobs.GetBlobContainerClient("statements");
    await new PaymentIntentService().CreateAsync(new PaymentIntentCreateOptions { Amount = 1 });
    var redis = ConnectionMultiplexer.Connect("redis:6379");
    await redis.GetDatabase().StringSetAsync("k", "v");
    await conn.QueryAsync<Order>("SELECT * FROM orders WHERE id = @id");
    await conn.ExecuteAsync("INSERT INTO order_lines (id) VALUES (@id)");
    _db.LedgerEntries.Add(new LedgerEntry());
    await _db.Payments.Where(p => p.Id > 1).ToListAsync();
    await _db.AuditLog.FindAsync(1);
    await _db.Database.ExecuteSqlRawAsync("DELETE FROM outbox");
    await _db.SaveChangesAsync();
  }
}`,
    });
    expect(edges).toEqual([
      "service:svc|http_call|saas:stripe exact",
      "service:svc|publishes|queue:servicebus:invoices exact",
      "service:svc|publishes|queue:sqs:ledger-events exact",
      "service:svc|queries|db:postgres exact",
      "service:svc|queries|db:redis exact",
      "service:svc|queries|db:sql:orders exact",
      "service:svc|queries|db:sql:outbox exact",
      "service:svc|reads_from|cloud:s3:archive exact",
      "service:svc|reads_from|db:sql:auditlog inferred",
      "service:svc|reads_from|db:sql:payments_v2 exact",
      "service:svc|uses|cloud:azureblob:statements exact",
      "service:svc|writes_to|cloud:s3:receipts exact",
      "service:svc|writes_to|db:sql:ledger_entries exact",
      "service:svc|writes_to|db:sql:order_lines exact",
    ]);
  });
});

describe("dotnet-ledger fixture (polyglot estate)", () => {
  it("scan produces the estate ids and is deterministic", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "lscall-dotnet-"));
    const out1 = join(tmp, "graph1.json");
    const out2 = join(tmp, "graph2.json");
    const { graph } = await runScan([FIXTURE], out1, FIXTURE, {});
    const edges = Object.keys(graph.edgesById);
    expect(edges).toEqual(
      expect.arrayContaining([
        "http:POST:/ledger/entries|http_call|service:dotnet-ledger",
        "http:GET:/api/ledger/{id}|http_call|service:dotnet-ledger",
        "kafka:payments.settled|consumes|service:dotnet-ledger",
        "service:dotnet-ledger|http_call|http:POST:/notifications",
        "service:dotnet-ledger|writes_to|db:sql:ledger_entries",
        "service:dotnet-ledger|reads_from|db:sql:ledger_entries",
      ]),
    );
    expect(graph.nodesById["service:dotnet-ledger"]).toBeDefined();
    expect(graph.nodesById["db:sql:ledger_entries"]).toBeDefined();
    const notify = graph.edgesById["service:dotnet-ledger|http_call|http:POST:/notifications"];
    expect(notify.confidence).toBe("exact");
    expect(notify.resolvedFrom).toEqual([".env.example:1"]);
    expect(graph.edgesById["kafka:payments.settled|consumes|service:dotnet-ledger"].confidence).toBe("exact");
    expect(graph.meta.languages).toEqual(["cs"]);

    const again = await runScan([FIXTURE], out2, FIXTURE, {});
    expect(readFileSync(out2, "utf8")).toBe(readFileSync(out1, "utf8"));
    expect(again.graph.meta.contentDigest).toBe(graph.meta.contentDigest);
  });
});

describe("dotnet: gRPC servers", () => {
  it("class X : Pkg.X.XBase overrides -> rpcServers (only rpcs of the proto)", async () => {
    const { all } = await facts({
      "protos/cart.proto": 'syntax = "proto3";\npackage shop;\nservice CartService { rpc AddItem (A) returns (B) {} rpc GetCart (A) returns (B) {} }\n',
      "CartService.cs": [
        "using Grpc.Core;",
        "namespace cartservice.services {",
        "  public class CartService : Shop.CartService.CartServiceBase {",
        "    public override async Task<Empty> AddItem(AddItemRequest request, ServerCallContext context) { return new Empty(); }",
        "    public override Task<Cart> GetCart(GetCartRequest request, ServerCallContext context) { return null; }",
        "    public override string ToString() { return \"\"; }",
        "  }",
        "}",
      ].join("\n"),
    });
    const servers = all.flatMap((f) => f.rpcServers).map((s) => `${s.service}/${s.method}@${s.loc.line}`);
    expect(servers).toEqual(["shop.CartService/AddItem@4", "shop.CartService/GetCart@5"]);
  });
});

describe("dotnet: Redis cache registration", () => {
  it("services.AddStackExchangeRedisCache(...) -> service --queries--> db:redis", async () => {
    const edges = await ruleEdges({
      "Startup.cs": [
        "using Microsoft.Extensions.DependencyInjection;",
        "public class Startup {",
        "  public void ConfigureServices(IServiceCollection services) {",
        '    services.AddStackExchangeRedisCache(o => { o.Configuration = "redis:6379"; });',
        "  }",
        "}",
      ].join("\n"),
    });
    expect(edges).toContain("service:svc|queries|db:redis exact");
  });
});
