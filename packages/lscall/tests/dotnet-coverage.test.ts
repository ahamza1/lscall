import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runScan } from "../src/cli/scan.js";
import { getLanguageFacts } from "../src/extractors/languages/index.js";
import { makeCtx } from "./helpers.js";
import { hasCSharp } from "./optional-grammars.js";

type Edge = { confidence: string; ambiguityReason?: string };

/** `edge id [confidence when not exact]` of a C# service `svc`, sorted. A string is `A.cs`. */
async function scan(files: string | Record<string, string>): Promise<string[]> {
  const all = typeof files === "string" ? { "A.cs": files } : files;
  const { dir } = makeCtx({ "svc/svc.csproj": "<Project />", ...Object.fromEntries(Object.entries(all).map(([k, v]) => [`svc/${k}`, v])) });
  const { graph } = await runScan([dir], join(dir, ".lscall/graph.json"), dir, {});
  return Object.entries(graph.edgesById as Record<string, Edge>)
    .map(([id, e]) => {
      if (e.confidence === "dynamic") expect(e.ambiguityReason).toBeTruthy();
      return id.replace("service:svc", "svc") + (e.confidence === "exact" ? "" : ` ${e.confidence}`);
    })
    .sort();
}
const routes = async (files: Record<string, string>) => (await scan(files)).map((e) => e.replace(/^http:(\w+):/, "$1 ").replace(/\|http_call\|svc/, "")).sort();
const cls = (usings: string[], body: string, members = "") => `${usings.map((u) => `using ${u};`).join("\n")}\npublic class A {\n${members}\n  public async Task Run(string arg) {\n${body}\n  }\n}\n`;

describe.skipIf(!hasCSharp)("dotnet: minimal API prefixes across methods", () => {
  it("extension, static and chained mapping methods called on groups; two callers give two routes", async () => {
    expect(
      await routes({
        "Program.cs": `
var app = builder.Build();
var api = app.MapGroup("/api").WithTags("x");
api.MapOrders().MapUsers();
app.MapGroup("/v2").MapOrders();
HealthEndpoints.Map(api.MapGroup("health"));
app.MapGet("/", () => "ok");
app.Run();`,
        "Orders.cs": `
public static class OrderEndpoints {
  public static IEndpointRouteBuilder MapOrders(this IEndpointRouteBuilder app) {
    var group = app.MapGroup("/orders").RequireAuthorization();
    group.MapGet("/{id:int}", Get);
    group.MapItems();
    return app;
  }
  private static void MapItems(this RouteGroupBuilder g) => g.MapPost("/{id}/items", Add);
}`,
        "Users.cs": `
public static class UserEndpoints {
  public static void MapUsers(this IEndpointRouteBuilder routes) { var r = routes.WithTags("u"); r.MapGet("/users", List); }
}
public static class HealthEndpoints { public static void Map(RouteGroupBuilder g) { g.MapGet("live", Live); } }
public static class Unused { public static void MapUnused(this IEndpointRouteBuilder g) { g.MapGet("/unused", Live); } }`,
      }),
    ).toEqual(["GET /", "GET /api/health/live", "GET /api/orders/{id}", "GET /api/users", "GET /unused", "GET /v2/orders/{id}", "POST /api/orders/{id}/items", "POST /v2/orders/{id}/items"]);
  });

  it("generic MapEndpoint<T>() and interface-dispatched endpoints", async () => {
    expect(
      await routes({
        "Endpoints.cs": `
public static class Endpoints {
  public static void MapEndpoints(this WebApplication app) {
    var root = app.MapGroup("/api");
    root.MapGroup("/posts").MapEndpoint<GetPosts>().MapEndpoint<CreatePost>();
    root.MapGroup("/users").MapEndpoint<GetUser>();
  }
  private static IEndpointRouteBuilder MapEndpoint<TEndpoint>(this IEndpointRouteBuilder app) where TEndpoint : IEndpoint { TEndpoint.Map(app); return app; }
}
public class GetPosts : IEndpoint { public static void Map(IEndpointRouteBuilder app) => app.MapGet("/", H); }
public class CreatePost : IEndpoint { public static void Map(IEndpointRouteBuilder app) => app.MapPost("/", H); }
public class GetUser : IEndpoint { public static void Map(IEndpointRouteBuilder app) => app.MapGet("/{id}", H); }`,
      }),
    ).toEqual(["GET /api/posts", "GET /api/users/{id}", "POST /api/posts"]);
    expect(
      await routes({
        "Ext.cs": `
public static class Ext {
  public static void MapAll(this WebApplication app, RouteGroupBuilder? group = null) {
    IEndpointRouteBuilder builder = group is null ? app : group;
    foreach (IEndpoint e in endpoints) { e.MapEndpoint(builder); }
  }
}`,
        "Program.cs": `var app = builder.Build();\nRouteGroupBuilder g = app.MapGroup("api/v1");\napp.MapAll(g);`,
        "Get.cs": `internal sealed class Get : IEndpoint { public void MapEndpoint(IEndpointRouteBuilder app) { app.MapGet("todos/{id:guid}", H); } }`,
      }),
    ).toEqual(["GET /api/v1/todos/{id} inferred"]);
  });

  it("instance methods go by the constructed type; local functions; builder passed by name", async () => {
    expect(
      await routes({
        "Program.cs": `
var app = builder.Build();
new Basket().Register(app.MapGroup("/basket"));
var o = new Orders(); o.Register(app.MapGroup("/orders"));
Local(app.MapGroup("/local"));
Reports.MapReports(x: 1, routes: app.MapGroup("/r"));
static void Local(RouteGroupBuilder g) { g.MapDelete("/{id}", H); }`,
        "M.cs": `
public class Basket { public void Register(IEndpointRouteBuilder app) { app.MapPut("", H); } }
public class Orders { public void Register(IEndpointRouteBuilder app) { app.MapPut("/z", H); } }
public static class Reports { public static void MapReports(this IEndpointRouteBuilder routes, int x) { routes.MapGet("/daily", H); } }`,
      }),
    ).toEqual(["DELETE /local/{id}", "GET /r/daily", "PUT /basket", "PUT /orders/z"]);
  });

  it("string prefix parameters: one route per call, defaults, named arguments, unknown values", async () => {
    expect(
      await routes({
        "Program.cs": `
var app = builder.Build();
var api = app.MapGroup("/api");
api.MapOrders("/orders");
app.MapGroup("/v2").MapOrders(prefix: "purchases");
app.MapWithDefault();
app.MapWithDefault("/other");
app.MapUnknown(builder.Configuration["Nope"]);
Crud("/local1"); Crud("/local2");
void Crud(string path) { app.MapDelete(path + "/{id}", H); }`,
        "M.cs": `
public static class M {
  public static void MapOrders(this IEndpointRouteBuilder g, string prefix) { var o = g.MapGroup(prefix); o.MapGet("/{id}", H); o.MapItems($"{prefix}/items"); }
  static void MapItems(this RouteGroupBuilder g, string path) => g.MapPost(path, H);
  public static void MapWithDefault(this IEndpointRouteBuilder g, string prefix = "/default") { g.MapGet(prefix, H); }
  public static void MapUnknown(this IEndpointRouteBuilder g, string prefix) { g.MapGet($"/u/{prefix}/x", H); }
  public static void MapNever(this IEndpointRouteBuilder g, string prefix) { g.MapGet($"{prefix}/never", H); }
}`,
      }),
    ).toEqual(
      [
        "DELETE /local1/{id}", "DELETE /local2/{id}", "GET /api/orders/{id}", "GET /default", "GET /never inferred", "GET /other", "GET /u/{Nope}/x inferred",
        "GET /v2/purchases/{id}", "POST /api/orders/orders/items", "POST /v2/purchases/purchases/items",
      ].sort(),
    );
  });

  it("string prefixes from UseEndpoints, constants, reassignment, and generic registration", async () => {
    expect(
      await routes({
        "Startup.cs": `public class Startup { void C(IApplicationBuilder a) { a.UseEndpoints(e => { e.MapOrders("/x"); e.MapOrders(Paths.Orders); e.MapCut("/c/"); }); } }`,
        "P.cs": `public static class Paths { public const string Orders = "/const"; }`,
        "Program.cs": `var app = builder.Build(); app.MapGroup("/g").Add<GetOrder>("/one"); app.Add<GetOrder>("/two");`,
        "M.cs": `
public static class M {
  public static void MapOrders(this IEndpointRouteBuilder g, string prefix) { g.MapGet(prefix + "/{id}", H); }
  public static void MapCut(this IEndpointRouteBuilder g, string prefix) { prefix = prefix.TrimEnd('/'); g.MapGet(prefix + "/cut", H); }
  public static void Add<T>(this IEndpointRouteBuilder g, string path) where T : IEndpoint { T.Map(g, path); }
}
public class GetOrder : IEndpoint { public static void Map(IEndpointRouteBuilder app, string path) => app.MapGet(path, H); }`,
      }),
    ).toEqual(["GET /const/{id} inferred", "GET /cut inferred", "GET /g/one", "GET /two", "GET /x/{id}"]);
  });

  it("recursion terminates; prefix constants of another file are inferred", async () => {
    expect(
      await routes({
        "P.cs": `
var app = builder.Build();
app.MapGroup(ApiRoutes.Base).MapTree(3);`,
        "T.cs": `
public static class T { public static void MapTree(this IEndpointRouteBuilder g, int n) { g.MapGet("/leaf", H); if (n > 0) g.MapTree(n - 1); } }
public static class ApiRoutes { public const string Base = "/base"; }`,
      }),
    ).toEqual(["GET /base/leaf inferred"]);
  });

  it("[controller] / [action] tokens, also inherited from a base controller", async () => {
    expect(
      await routes({
        "Base.cs": `[ApiController]\n[Route("api/v{version:apiVersion}/[controller]")]\npublic abstract class ApiControllerBase : ControllerBase { }`,
        "Orders.cs": `
public class OrdersController : ApiControllerBase {
  [HttpGet] public IActionResult List() => Ok();
  [HttpPost("[action]")] public async Task<IActionResult> SubmitAsync() => Ok();
}
[Route("own/[controller]/[action]")] public class UsersController : ApiControllerBase { [HttpGet("{id:int}")] public IActionResult Find(int id) => Ok(); }`,
      }),
    ).toEqual(["GET /api/v{version}/orders", "GET /own/users/find/{id}", "POST /api/v{version}/orders/submit"]);
  });
});

describe.skipIf(!hasCSharp)("dotnet: DB2 and stored procedures", () => {
  it("DB2Command, CreateCommand().CommandText, same variable name in two methods", async () => {
    expect(
      await scan(`
using IBM.Data.Db2;
public class R {
  private readonly DB2Connection _conn;
  void A() { using var cmd = new DB2Command("SELECT * FROM PAYROLL.EMPLOYEE", _conn); }
  void B() { using (var cmd = _conn.CreateCommand()) { cmd.CommandText = "UPDATE accounts SET a = 1"; } }
  void C() { var sql = "SELECT x FROM ledger"; var cmd = _conn.CreateCommand(); cmd.CommandText = sql; }
  void D() { var sql = "SELECT x FROM audit"; using DB2Command cmd = _conn.CreateCommand(); cmd.CommandText = sql; }
  void E(string sql) { var cmd = _conn.CreateCommand(); cmd.CommandText = Build(); }
}`),
    ).toEqual([
      "svc|queries|db:sql:<dynamic> dynamic",
      "svc|queries|db:sql:accounts",
      "svc|queries|db:sql:audit inferred",
      "svc|queries|db:sql:ledger inferred",
      "svc|queries|db:sql:payroll.employee",
    ]);
  });

  it("CommandType.StoredProcedure on commands: initializer, property, before or after the text", async () => {
    expect(
      await scan(
        cls(["System.Data", "Microsoft.Data.SqlClient", "IBM.Data.Db2"], `
    using var a = new SqlCommand("dbo.usp_Init", conn) { CommandType = CommandType.StoredProcedure };
    var b = new SqlCommand("usp_Prop", conn);
    b.CommandType = CommandType.StoredProcedure;
    using (DB2Command c = conn2.CreateCommand()) { c.CommandType = CommandType.StoredProcedure; c.CommandText = "PAY.CLOSE_MONTH"; }
    var d = new SqlCommand { Connection = conn, CommandText = "usp_Object", CommandType = System.Data.CommandType.StoredProcedure };
    var e = new SqlCommand(arg, conn) { CommandType = CommandType.StoredProcedure };
    var g = new SqlCommand("EXEC usp_Text @id", conn);
    var h = new SqlCommand("SELECT * FROM orders", conn);
    h.CommandType = CommandType.Text;
    var ad = new SqlDataAdapter("usp_Adapter", conn);
    ad.SelectCommand.CommandType = CommandType.StoredProcedure;
    var k = new SqlCommand(Procs.Named, conn) { CommandType = CommandType.StoredProcedure };`, `  private SqlConnection conn; private DB2Connection conn2;`) + `public static class Procs { public const string Named = "usp_Named"; }`,
      ),
    ).toEqual([
      "svc|queries|db:sql:orders",
      "svc|queries|db:sql:proc:<dynamic> dynamic",
      "svc|queries|db:sql:proc:pay.close_month",
      "svc|queries|db:sql:proc:usp_adapter",
      "svc|queries|db:sql:proc:usp_init",
      "svc|queries|db:sql:proc:usp_named inferred",
      "svc|queries|db:sql:proc:usp_object",
      "svc|queries|db:sql:proc:usp_prop",
      "svc|queries|db:sql:proc:usp_text",
    ]);
  });

  it("Dapper commandType and CommandDefinition", async () => {
    expect(
      await scan(
        cls(["Dapper", "System.Data"], `
    await _db.QueryAsync<Order>("usp_ListOrders", new { arg }, commandType: CommandType.StoredProcedure);
    await _db.ExecuteAsync("usp_Close", p, null, null, CommandType.StoredProcedure);
    await _db.ExecuteAsync(new CommandDefinition("usp_Def", p, commandType: CommandType.StoredProcedure));
    await _db.QueryAsync<Order>(new CommandDefinition("SELECT * FROM orders", cancellationToken: ct));
    await _db.ExecuteAsync(arg, commandType: CommandType.StoredProcedure);`, "  private readonly IDbConnection _db;"),
      ),
    ).toEqual([
      "svc|queries|db:sql:orders",
      "svc|queries|db:sql:proc:<dynamic> dynamic",
      "svc|queries|db:sql:proc:usp_close",
      "svc|queries|db:sql:proc:usp_def",
      "svc|queries|db:sql:proc:usp_listorders",
    ]);
  });

  it("EF Core FromSqlRaw / ExecuteSqlRaw / GetDbConnection", async () => {
    expect(
      await scan(`
using Microsoft.EntityFrameworkCore;
public class Shop : DbContext { public DbSet<Order> Orders { get; set; } public DbSet<Item> Items { get; set; }
  Task X() => Items.FromSqlInterpolated($"EXEC usp_Items {id}").ToListAsync(); }
public class S {
  private readonly Shop _db;
  async Task Run(int id) {
    await _db.Orders.FromSqlRaw("EXEC usp_Orders @id", id).ToListAsync();
    await _db.Database.ExecuteSqlRawAsync("EXEC dbo.usp_Purge");
    await _db.Database.ExecuteSqlInterpolatedAsync($"CALL archive({id})");
    await _db.Database.ExecuteSqlRawAsync("DELETE FROM logs");
    var c = _db.Database.GetDbConnection();
    using var cmd = c.CreateCommand();
    cmd.CommandText = "SELECT * FROM raw_t";
    await _db.Database.GetDbConnection().QueryAsync("SELECT * FROM dapper_t");
  }
}`),
    ).toEqual([
      "svc|queries|db:sql:dapper_t",
      "svc|queries|db:sql:logs",
      "svc|queries|db:sql:proc:archive",
      "svc|queries|db:sql:proc:usp_items",
      "svc|queries|db:sql:proc:usp_orders",
      "svc|queries|db:sql:proc:usp_purge",
      "svc|queries|db:sql:raw_t",
    ]);
  });

  it("implicit new, field commands, bracketed and named arguments, a command reused for plain SQL", async () => {
    expect(
      await scan(`
using System.Data;
using System.Data.SqlClient;
public class R {
  private SqlCommand _cmd;
  void A() { SqlCommand cmd = new("usp_Implicit", con); cmd.CommandType = CommandType.StoredProcedure; }
  void B() { _cmd = new SqlCommand("usp_Field", con); _cmd.CommandType = CommandType.StoredProcedure; }
  void C() { using SqlConnection con = new(cs); var cmd = con.CreateCommand(); cmd.CommandType = CommandType.StoredProcedure; cmd.CommandText = "[dbo].[usp_Brackets]"; }
  void D() { var cmd = new SqlCommand(); cmd.CommandText = "usp_First"; cmd.CommandType = CommandType.StoredProcedure; cmd.CommandText = "SELECT * FROM later"; cmd.CommandType = CommandType.Text; }
  void E(IDbConnection db) { db.Query<Order>(sql: "usp_Named", param: p, commandType: CommandType.StoredProcedure); }
}`),
    ).toEqual(["later", "proc:usp_brackets", "proc:usp_field", "proc:usp_first", "proc:usp_implicit", "proc:usp_named"].map((x) => `svc|queries|db:sql:${x}`));
  });

  it("connections returned by project classes", async () => {
    expect(
      await scan({
        "Factory.cs": `
public interface IConnFactory { IDbConnection Create(); Task<DbConnection> OpenAsync(); }
public class ConnFactory : IConnFactory { public IDbConnection Create() => new SqlConnection(cs); public async Task<DbConnection> OpenAsync() { return new SqlConnection(cs); } }
public class FlakeFactory { public IDbConnection Open() { return new SnowflakeDbConnection(cs); } }
public class Db2Context { public DB2Connection Connection { get; } }
public abstract class RepoBase { protected IDbConnection Conn => _f.Create(); protected SqlConnection NewConn() { return new SqlConnection(cs); } }`,
        "Repo.cs": `
using Dapper; using Acme.Data; using System.Data;
public class Repo : RepoBase {
  private readonly IConnFactory _factory; private readonly FlakeFactory _flake; private readonly Db2Context _ctx;
  async Task A() { using var conn = _factory.Create(); await conn.QueryAsync<X>("SELECT * FROM t_create"); }
  async Task B() { await using var conn = await _factory.OpenAsync(); using var cmd = conn.CreateCommand(); cmd.CommandText = "usp_Open"; cmd.CommandType = CommandType.StoredProcedure; }
  async Task C() { await _factory.Create().ExecuteAsync("INSERT INTO t_inline VALUES (1)"); }
  async Task D() { using var c = _flake.Open(); await c.QueryAsync("SELECT * FROM t_flake"); }
  void E() { var cmd = _ctx.Connection.CreateCommand(); cmd.CommandText = "SELECT * FROM t_db2"; }
  void F() { Conn.Query("SELECT * FROM t_base"); using var c = NewConn(); c.Execute("DELETE FROM t_basem"); }
}`,
      }),
    ).toEqual([
      "svc|queries|db:sql:proc:usp_open",
      "svc|queries|db:sql:t_base",
      "svc|queries|db:sql:t_create",
      "svc|queries|db:sql:t_db2",
      "svc|queries|db:sql:t_flake",
      "svc|writes_to|db:sql:t_basem",
      "svc|writes_to|db:sql:t_inline",
    ]);
  });

  it("negative: a project factory that returns something else", async () => {
    expect(
      await scan(`public class F { public RobotLink Create() => null; }\npublic class R { F _f; void A() { var c = _f.Create(); c.Query("SELECT * FROM x"); _f.Create().Execute("DELETE FROM y"); } }`),
    ).toEqual([]);
  });

  it("negative: CommandText / CommandType on an unrelated type", async () => {
    expect(await scan(cls(["Acme.Robots"], `var c = new RobotCommand("SELECT * FROM x");\nc.CommandText = "SELECT * FROM y";\nc.CommandType = CommandType.StoredProcedure;`))).toEqual([]);
  });

});

describe.skipIf(!hasCSharp)("dotnet: messaging", () => {
  it("Apache.NMS destinations", async () => {
    expect(
      await scan(
        cls(["Apache.NMS", "Apache.NMS.Util", "Apache.NMS.ActiveMQ", "Apache.NMS.ActiveMQ.Commands"], `
    IConnectionFactory factory = new ConnectionFactory(uri);
    using IConnection connection = await factory.CreateConnectionAsync();
    using ISession session = connection.CreateSession();
    IDestination dest = SessionUtil.GetDestination(session, "queue://ORDERS.IN");
    using var consumer = session.CreateConsumer(dest);
    using var producer = session.CreateProducer(session.GetTopic("PRICES"));
    var p2 = session.CreateProducer(new ActiveMQQueue("AUDIT?consumer.prefetchSize=1"));
    var p3 = session.CreateProducer();
    p3.Send(session.GetQueue(Names.Late), msg);
    p3.Send(msg);
    var p4 = session.CreateProducer(Pick());
    _session.CreateConsumer(_queue);`, `  private readonly ISession _session; private IQueue _queue;\n  public A(ISession s) { _session = s; _queue = s.GetQueue("FIELD.Q"); }`) + `static class Names { public const string Late = "topic://LATE"; }`,
      ),
    ).toEqual([
      "queue:jms:FIELD.Q|consumes|svc",
      "queue:jms:ORDERS.IN|consumes|svc",
      "svc|publishes|queue:jms:<dynamic> dynamic",
      "svc|publishes|queue:jms:AUDIT",
      "svc|publishes|queue:jms:LATE inferred",
      "svc|publishes|queue:jms:PRICES",
    ]);
  });

  it("fully qualified NMS and Redis types without a using", async () => {
    expect(
      await scan(
        cls([], `
    await using var c = new NATS.Net.NatsClient("u");
    await c.PublishAsync("q.one", 1);
    Apache.NMS.ISession s = Open();
    s.CreateProducer(Apache.NMS.Util.SessionUtil.GetDestination(s, "queue://Q.TWO"));
    var redis = StackExchange.Redis.ConnectionMultiplexer.Connect("h");
    redis.GetDatabase().StringSet("a", "b");`),
      ),
    ).toEqual(["svc|publishes|queue:jms:Q.TWO", "svc|queries|db:redis"]);
  });

  it("negative: the same method names on unrelated types", async () => {
    expect(
      await scan(
        cls(["Acme.Bus"], `
    var c = new BusClient(); c.Publish("orders", x); c.SubscribeAsync("orders");
    ISession s = Open(); s.CreateProducer(s.GetQueue("Q"));
    engine.StartWorkflowAsync((OrderFlow w) => w.RunAsync());
    Workflow.ExecuteActivityAsync("x"); handle.SignalAsync("x");`) + `[Workflow] public class OrderFlow { [Activity] public void Do() { } }`,
      ),
    ).toEqual([]);
  });
});

describe.skipIf(!hasCSharp)("dotnet: search, vector stores and SaaS", () => {
  it("Elasticsearch and NEST", async () => {
    expect(
      await scan(
        cls(["Elastic.Clients.Elasticsearch"], `
    var es = new ElasticsearchClient(settings);
    await es.SearchAsync<P>(s => s.Index("Products").Query(q => q.MatchAll()));
    await es.IndexAsync(doc, "orders");
    await es.IndexAsync(doc, i => i.Index("orders2"));
    await es.GetAsync<P>("carts", 1);
    await es.SearchAsync<P>(new SearchRequest<P>("logs") { Size = 1 });
    await es.BulkAsync(b => b.Index(arg).IndexMany(docs));`),
      ),
    ).toEqual([
      "svc|reads_from|db:elastic:carts",
      "svc|reads_from|db:elastic:logs",
      "svc|reads_from|db:elastic:products",
      "svc|writes_to|db:elastic:<dynamic> dynamic",
      "svc|writes_to|db:elastic:orders",
      "svc|writes_to|db:elastic:orders2",
    ]);
    expect(await scan(cls(["Nest"], `await _es.SearchAsync<P>(s => s.Query(q => q.MatchAll()));\nawait _es.GetAsync<P>("id-1", g => g.Index("things"));\nawait _es.SourceAsync<P>("id-1", g => g.Index("src"));\nawait _es.CreateDocumentAsync(doc);`, "  private readonly IElasticClient _es;"))).toEqual(["svc|reads_from|db:elastic", "svc|reads_from|db:elastic:src", "svc|reads_from|db:elastic:things", "svc|writes_to|db:elastic"]);
  });

  const SAAS: [string, string[], string, string?][] = [
    ["twilio", ["Twilio", "Twilio.Rest.Api.V2010.Account"], `TwilioClient.Init(sid, token);\nawait MessageResource.CreateAsync(body: "x", to: n);`],
    ["twilio", [], `Twilio.Rest.Api.V2010.Account.MessageResource.Create(body: "x", to: n);`],
    ["twilio", ["Sms = Twilio.Rest.Api.V2010.Account.MessageResource"], `await Sms.CreateAsync(body: "x");`],
    ["github", [], `var gh = new Octokit.GitHubClient(new Octokit.ProductHeaderValue("x"));\nawait gh.Issue.Create("o", "r", i);`],
    ["slack", [], `await _slack.WithAccessToken(t).Chat.PostMessage(m);`, "  private readonly SlackNet.ISlackApiClient _slack;"],
    ["sendgrid", ["SendGrid", "SendGrid.Helpers.Mail"], `var msg = new SendGridMessage(); msg.AddTo(x); await _mail.SendEmailAsync(msg);`, "  private readonly ISendGridClient _mail;"],
    ["slack", ["SlackNet", "SlackNet.WebApi"], `await _slack.Chat.PostMessage(new Message { Text = "x" });`, "  private readonly ISlackApiClient _slack;"],
    ["github", ["Octokit"], `var gh = new GitHubClient(new ProductHeaderValue("x"));\nawait gh.Issue.Create("o", "r", i);`],
    ["entra", ["Azure.Identity"], `var cred = new DefaultAzureCredential();`],
  ];
  it.each(SAAS)("saas:%s", async (vendor, usings, body, members) => {
    expect(await scan(cls(usings, body, members))).toEqual([`svc|http_call|saas:${vendor}`]);
  });

  it("negative: look-alike names without the SDK", async () => {
    expect(await scan(cls(["Acme.Things"], `await MessageResource.CreateAsync("x");\nvar index = store.Index("docs"); index.Upsert(r);\nflags.BoolVariation("f", ctx, false);\nmail.SendEmailAsync(msg);`))).toEqual([]);
  });
});

describe.skipIf(!hasCSharp)("dotnet: groups with several possible values, pipeline branches", () => {
  const app = (body: string, extra = "") => routes({ "A.cs": `using Microsoft.AspNetCore.Builder;\nclass M { RouteGroupBuilder _f; void A(WebApplication app) { ${body} }\n${extra} }` });

  it("reassignment uses the latest value; branches give one inferred route each", async () => {
    expect(await app(`var h = app.MapGroup("/w"); h.MapGet("/0", H); h = app.MapGroup("/z"); h.MapGet("/re", H); h = h.MapGroup("/n"); h.MapGet("/deep", H);`)).toEqual(["GET /w/0", "GET /z/n/deep", "GET /z/re"]);
    expect(await app(`RouteGroupBuilder g; if (x) { g = app.MapGroup("/c1"); } else { g = app.MapGroup("/c2"); } g.MapGet("/cond", H); var s = g.MapGroup("/s"); s.MapGet("/d", H); Reg(g);`, `static void Reg(RouteGroupBuilder q) { q.MapGet("/reg", H); }`)).toEqual(
      ["cond", "reg", "s/d"].flatMap((p) => [`GET /c1/${p} inferred`, `GET /c2/${p} inferred`]).sort(),
    );
    expect(await app(`var k = app.MapGroup("/k"); if (y) k = app.MapGroup("/z"); k.MapGet("/w", H);`)).toEqual(["GET /k/w inferred", "GET /z/w inferred"]);
    expect(await app(`var k = app.MapGroup("/s"); switch (x) { case 1: k = k.MapGroup("/one"); break; case 2: k = k.MapGroup("/two"); break; } k.MapGet("/w", H);`)).toEqual(["GET /s/one/w inferred", "GET /s/two/w inferred", "GET /s/w inferred"]);
    expect(await app(`var k = x ? app.MapGroup("/t") : app.MapGroup("/f"); k.MapGet("/w", H);`)).toEqual(["GET /f/w inferred", "GET /t/w inferred"]);
    expect(await app(`var k = app.MapGroup("/a"); if (x) { k = app.MapGroup("/b"); k.MapGet("/1", H); return; } k.MapGet("/2", H);`)).toEqual(["GET /a/2", "GET /b/1"]);
    expect(await app(`RouteGroupBuilder k = app.MapGroup("/a"); k = Pick(app); k.MapGet("/u", H);`)).toEqual(["GET /u inferred"]);
    expect(await app(`_f = app.MapGroup("/fld");`, `void B() { _f.MapGet("/x", H); }`)).toEqual(["GET /fld/x"]);
  });

  it("top-level statements", async () => {
    expect(await routes({ "Program.cs": `var app = WebApplication.Create(); RouteGroupBuilder rg; if (c) rg = app.MapGroup("/c1"); else rg = app.MapGroup("/c2"); rg.MapGet("/cond", H);` })).toEqual(["GET /c1/cond inferred", "GET /c2/cond inferred"]);
  });

  it("a RouteGroupBuilder extension nobody calls is inferred", async () => {
    expect(await routes({ "E.cs": `static class E { public static void MapNobody(this RouteGroupBuilder a) { a.MapGet("/nobody", H); } public static void MapRoot(this IEndpointRouteBuilder a) { a.MapGet("/root", H); } }` })).toEqual(["GET /nobody inferred", "GET /root"]);
  });

  it("Map(path, branch) prefixes the routes of the branch and is no route itself", async () => {
    expect(
      await app(`app.Map("/br", b => b.UseEndpoints(e => e.MapGet("/inbr", H)));
app.Map("/two", b => { b.UseRouting(); b.Map("/in", c => c.UseEndpoints(e => { e.MapGet("/x", H); e.MapOrders(); })); });
app.Map("/typed", (IApplicationBuilder b) => { b.UseEndpoints(e => { e.MapGet("/y", H); }); });
app.Map("/grp", Handle);
app.MapWhen(c => true, b => b.UseEndpoints(e => e.MapGet("/when", H)));
app.Map("/ep", (HttpContext c) => c.Response.WriteAsync("x"));
app.Map("/ep2", () => 1);`, `static void Handle(IApplicationBuilder a) { a.UseEndpoints(e => e.MapGet("/z", H)); }
} static class X { public static void MapOrders(this IEndpointRouteBuilder g) { g.MapGet("/orders", H); }`),
    ).toEqual(["ANY /ep", "ANY /ep2", "GET /br/inbr", "GET /grp/z", "GET /two/in/orders", "GET /two/in/x", "GET /typed/y", "GET /when"]);
  });
});

describe.skipIf(!hasCSharp)("dotnet: inherited actions, AcceptVerbs, actions without a verb", () => {
  it("abstract and generic bases emit nothing; derived controllers serve the actions under their own route and tokens", async () => {
    expect(
      await routes({
        "BaseC.cs": `[Route("based/[controller]")] public abstract class BaseC : ControllerBase { [HttpDelete("inh")] public int D() => 1; [HttpGet("ov")] public virtual int Ov() => 1; [HttpGet("kept")] public virtual int Kept() => 1; }`,
        "Crud.cs": `public class CrudController<T> : ControllerBase { [HttpGet("{id}")] public int One(int id) => 1; }`,
        "C.cs": `
[Route("api/v{version:apiVersion}/[controller]")] public class XController : BaseC { [HttpGet] public int Get() => 1; }
public class YController : BaseC { [HttpGet("y")] public int Get() => 1; [HttpGet("mine")] public override int Ov() => 1; public override int Kept() => 1; }
[Route("[controller]")] public class ItemsController : CrudController<Item> { }
[Route("root")] public class RootController : ControllerBase { [HttpGet("a")] public int A() => 1; }
public class SubController : RootController { }`,
      }),
    ).toEqual(
      [
        "DELETE /api/v{version}/x/inh", "GET /api/v{version}/x", "GET /api/v{version}/x/ov", "GET /api/v{version}/x/kept",
        "DELETE /based/y/inh", "GET /based/y/y", "GET /based/y/mine", "GET /based/y/kept", "GET /items/{id}", "GET /root/a",
      ].sort(),
    );
  });

  it("AcceptVerbs and [Route] without a verb", async () => {
    expect(
      await routes({
        "C.cs": `
[Route("api/[controller]")] public class DupController : ControllerBase {
  [AcceptVerbs("GET","PUT", Route="av")] public int B() => 1;
  [AcceptVerbs("POST")] [Route("sep")] public int C() => 1;
  [Route("r")] public int R() => 1;
  [Route("skip")] [NonAction] public int N() => 1;
  public int Plain() => 1;
}
public class Helper { [Route("no")] public int R() => 1; }`,
      }),
    ).toEqual(["ANY /api/dup/r", "GET /api/dup/av", "POST /api/dup/sep", "PUT /api/dup/av"]);
  });
});

describe.skipIf(!hasCSharp)("dotnet: EF Core table schemas", () => {
  it("[Table(Schema)], ToTable(name, schema) and HasDefaultSchema give schema.table", async () => {
    expect(
      await scan({
        "E.cs": `
public static class Schemas { public const string Hr = "hr"; }
[Table("Inv", Schema="sales")] public class Inv {}
[Table("Plain", Schema="dbo")] public class Plain {}
[Table("Emp", Schema=Schemas.Hr)] public class Emp {}
public class A {} public class B {} public class C {} public class F {} public class G {}`,
        "Db.cs": `
public class OneDb : DbContext {
  public DbSet<Inv> Invs {get;set;} public DbSet<Plain> Plains {get;set;} public DbSet<A> As {get;set;} public DbSet<B> Bs {get;set;} public DbSet<C> Cs {get;set;} public DbSet<Emp> Emps {get;set;}
  protected override void OnModelCreating(ModelBuilder m) { m.Entity<A>().ToTable("a_tbl", "sales"); m.Entity<B>(e => { e.ToTable("b_tbl", schema: "ops"); }); m.Entity<C>().ToTable("c_tbl", t => t.HasTrigger("x")); }
}
public class TwoDb : DbContext {
  public DbSet<F> Fs {get;set;} public DbSet<G> Gs {get;set;} public DbSet<Plain> Plains {get;set;}
  protected override void OnModelCreating(ModelBuilder m) { m.HasDefaultSchema("two"); m.Entity<G>().ToTable("g_tbl"); }
}
public class S { OneDb one; TwoDb two; void X() { one.Invs.Add(null); one.Plains.Add(null); one.As.Add(null); one.Bs.Add(null); one.Cs.Add(null); one.Emps.Add(null); two.Fs.Add(null); two.Gs.Add(null); two.Plains.Add(null); } }`,
        "D.cs": `using Dapper; using Microsoft.Data.SqlClient; public class D { void Q(SqlConnection c) { c.Execute("DELETE FROM sales.Inv"); } }`,
      }),
    ).toEqual(
      [
        "svc|writes_to|db:sql:c_tbl", "svc|writes_to|db:sql:hr.emp inferred", "svc|writes_to|db:sql:ops.b_tbl", "svc|writes_to|db:sql:plain",
        "svc|writes_to|db:sql:sales.a_tbl", "svc|writes_to|db:sql:sales.inv", "svc|writes_to|db:sql:two.fs inferred", "svc|writes_to|db:sql:two.g_tbl",
      ],
    );
  });
});

describe.skipIf(!hasCSharp)("dotnet: routes mapped in a loop, too many branches", () => {
  /** Every route fact, unresolved ones as `METHOD ? reason`. */
  const all = async (body: string, members = "") => {
    const { ctx } = makeCtx({ "svc/svc.csproj": "<Project />", "svc/A.cs": `using Microsoft.AspNetCore.Builder;\nclass A { ${members} void F(WebApplication app, string[] given) { ${body} } }` });
    return (await getLanguageFacts(ctx)).flatMap((f) => f.routes.map((r) => (r.path === null ? `${r.method} ? ${r.reason}` : `${r.method} ${r.path} ${r.confidence}`))).sort();
  };

  it("literal arrays, lists and collection expressions give one route per element", async () => {
    const both = ["GET /a exact", "GET /b exact"];
    expect(await all(`foreach (var p in new[]{"/a","/b"}) app.MapGet(p, H);`)).toEqual(both);
    expect(await all(`foreach (string p in new string[]{"/a","/b"}) { app.Map(p, H); }`)).toEqual(["ANY /a exact", "ANY /b exact"]);
    expect(await all(`foreach (var p in new List<string>{"/a","/b"}) { app.MapGet(p, H); }`)).toEqual(both);
    expect(await all(`foreach (var p in ["/a", "/b"]) { app.MapGet(p, H); }`)).toEqual(both);
    expect(await all(`string[] ps = {"/a","/b"}; foreach (var p in ps) app.MapGet(p, H);`)).toEqual(both);
    expect(await all(`foreach (var p in Paths) app.MapGet(p, H);`, `static readonly string[] Paths = {"/a","/b"};`)).toEqual(both);
    expect(await all(`foreach (var v in new[]{"v1","v2"}) { var g = app.MapGroup($"/{v}"); foreach (var p in new[]{"x","y"}) g.MapGet($"/{p}/{{id}}", H); }`)).toEqual(["v1/x", "v1/y", "v2/x", "v2/y"].map((x) => `GET /${x}/{id} exact`));
  });

  it("anything else is unresolved or inferred, with a reason", async () => {
    for (const body of [`foreach (var p in given) app.MapGet(p, H);`, `foreach (var p in Load()) app.MapGet(p, H);`, `var l = new List<string>{"/a"}; l.Add(x); foreach (var p in l) app.MapGet(p, H);`, `foreach (var e in entries) app.MapGet(e.Path, H);`]) {
      const found = await all(body);
      expect(found).toHaveLength(1);
      expect(found[0]).toMatch(/^GET \? .+/);
    }
    expect(await all(`foreach (var p in given) app.MapGet("/x/" + p, H);`)).toEqual(["GET /x/{p} inferred"]);
    const mixed = await all(`foreach (var p in new[]{"/a", Pick()}) app.MapGet(p, H);`);
    expect(mixed[0]).toBe("GET /a exact");
    expect(mixed[1]).toMatch(/^GET \? .+/);
  });

  it("negative: Map on another library inside a loop", async () => {
    expect(await all(`foreach (var p in new[]{"/a"}) mapper.Map(p, H);`, "private readonly IMapper mapper;")).toEqual([]);
  });

  it("more branch combinations than are kept leave an unresolved entry", async () => {
    const found = await all(`var g = app.MapGroup("/r"); ${Array.from({ length: 8 }, (_, i) => `if (c) g = g.MapGroup("/b${i}");`).join(" ")} g.MapGet("/x", H);`);
    expect(found.filter((r) => r.startsWith("GET /"))).toHaveLength(64);
    expect(found.filter((r) => /^GET \? more than 64 /.test(r))).toHaveLength(1);
  });
});

describe.skipIf(!hasCSharp)("dotnet: HTTP methods that are not resolvable", () => {
  const REASON = "HTTP method not statically resolvable";
  type Fact = { method: string; path: string | null; confidence: string; reason?: string };
  const show = (r: Fact) => `${r.method} ${r.path} ${r.confidence}${r.reason?.includes(REASON) ? " !" : ""}`;
  const facts = async (source: string) => {
    const { ctx } = makeCtx({ "svc/svc.csproj": "<Project />", "svc/A.cs": source });
    const all = await getLanguageFacts(ctx);
    return { routes: all.flatMap((f) => f.routes.map(show)).sort(), calls: all.flatMap((f) => f.httpCalls.map(show)).sort() };
  };

  it("MapMethods: literals, HttpMethods, constants, unknown and mixed lists", async () => {
    const { routes: found } = await facts(`
using Microsoft.AspNetCore.Builder;
class A { const string Put = "PUT"; static readonly string[] Two = { "GET", "HEAD" };
  void F(WebApplication app, string m, string[] ms) {
    app.MapMethods("/lit", new[]{ "GET", "post" }, H);
    app.MapMethods("/coll", ["GET"], H);
    app.MapMethods("/named", new[]{ HttpMethods.Patch, HttpMethod.Delete.Method }, H);
    app.MapMethods("/const", new[]{ Put }, H);
    app.MapMethods("/field", Two, H);
    app.MapMethods("/one", new[]{ m }, H);
    app.MapMethods("/mix", new[]{ "GET", m, Pick() }, H);
    app.MapMethods("/list", ms, H);
    app.MapGroup("/g").MapMethods("/call", Pick(), H);
  } }`);
    expect(found).toEqual(
      [
        "GET /lit exact", "POST /lit exact", "GET /coll exact", "PATCH /named exact", "DELETE /named exact", "PUT /const inferred", "GET /field exact", "HEAD /field exact",
        "ANY /one inferred !", "GET /mix exact", "ANY /mix inferred !", "ANY /list inferred !", "ANY /g/call inferred !",
      ].sort(),
    );
  });

  it("AcceptVerbs", async () => {
    const { routes: found } = await facts(`
[Route("api")] public class XController : ControllerBase {
  [AcceptVerbs("GET", Verbs.Unknown, Route = "mix")] public int A() => 1;
  [AcceptVerbs(Verbs.Unknown)] [Route("one")] public int B() => 1;
  [AcceptVerbs(new[]{ "PUT", "PATCH" }, Route = "arr")] public int C() => 1;
}`);
    expect(found).toEqual(["ANY /api/mix inferred !", "ANY /api/one inferred !", "GET /api/mix exact", "PATCH /api/arr exact", "PUT /api/arr exact"]);
  });

  it("HttpRequestMessage and new HttpMethod(..)", async () => {
    const { calls } = await facts(`
using System.Net.Http;
class A { HttpClient http; async Task F(string v, HttpMethod hm, Msg other) {
  await http.SendAsync(new HttpRequestMessage(HttpMethod.Put, "http://h/a"));
  await http.SendAsync(new HttpRequestMessage(new HttpMethod("PATCH"), "http://h/b"));
  await http.SendAsync(new HttpRequestMessage(new HttpMethod(v), "http://h/c"));
  await http.SendAsync(new HttpRequestMessage(hm, "http://h/d"));
  await http.SendAsync(new HttpRequestMessage(other.Method, "http://h/e"));
  await http.SendAsync(new HttpRequestMessage { Method = hm, RequestUri = new Uri("http://h/f") });
  await http.SendAsync(new HttpRequestMessage { RequestUri = new Uri("http://h/g") });
  var r1 = new HttpRequestMessage { RequestUri = new Uri("http://h/i") }; r1.Method = HttpMethod.Delete; await http.SendAsync(r1);
  var r2 = new HttpRequestMessage(HttpMethod.Get, "http://h/j"); if (x) r2.Method = hm; await http.SendAsync(r2);
  HttpRequestMessage r3 = new(hm, "http://h/k"); await http.SendAsync(r3);
  var post = HttpMethod.Post; await http.SendAsync(new HttpRequestMessage(post, "http://h/l"));
  await http.SendAsync(new HttpRequestMessage(method: hm, requestUri: "http://h/m"));
} }`);
    expect(calls).toEqual(
      [
        "PUT /a exact", "PATCH /b exact", "ANY /c inferred !", "ANY /d inferred !", "ANY /e inferred !", "ANY /f inferred !", "GET /g exact", "DELETE /i exact", "ANY /j inferred !", "ANY /k inferred !", "POST /l inferred", "ANY /m inferred !",
      ].sort(),
    );
  });
});

describe.skipIf(!hasCSharp)("dotnet: closures and local functions over a reassigned group", () => {
  const app = (body: string) => routes({ "A.cs": `using Microsoft.AspNetCore.Builder;\nclass M { void A(WebApplication app) { var g = app.MapGroup("/one"); ${body} } }` });
  const both = ["GET /one/late inferred", "GET /two/late inferred"];
  const TWO = `g = app.MapGroup("/two");`;

  it("use the value at the calls, or every value that can reach them", async () => {
    expect(await app(`void F() { g.MapGet("/late", H); } ${TWO} F();`)).toEqual(["GET /two/late"]);
    expect(await app(`F(); ${TWO} void F() { g.MapGet("/late", H); }`)).toEqual(["GET /one/late"]);
    expect(await app(`void F() => g.MapGet("/late", H); F(); ${TWO} F();`)).toEqual(both);
    expect(await app(`Action f = () => g.MapGet("/late", H); ${TWO} f();`)).toEqual(["GET /two/late"]);
    expect(await app(`hooks.Add(() => g.MapGet("/late", H)); ${TWO}`)).toEqual(both);
    expect(await app(`hooks.Add(F); ${TWO} void F() { g.MapGet("/late", H); }`)).toEqual(both);
    expect(await app(`app.UseEndpoints(e => { g.MapGet("/late", H); }); ${TWO}`)).toEqual(["GET /one/late"]);
    expect(await app(`Set(); g.MapGet("/late", H); void Set() { ${TWO} }`)).toEqual(["GET /two/late"]);
    expect(await app(`Action set = () => { ${TWO} }; set(); g.MapGet("/late", H);`)).toEqual(["GET /two/late"]);
    expect(await app(`hooks.Add(() => { ${TWO} }); g.MapGet("/late", H);`)).toEqual(both);
    expect(await app(`void F() { var k = g.MapGroup("/k"); k.MapGet("/late", H); } ${TWO} F();`)).toEqual(["GET /two/k/late"]);
    // a group that grows at every call: one more level
    expect(await app(`void F() { g = g.MapGroup("/n"); g.MapGet("/x", H); } F();`)).toEqual(["GET /one/n/x"]);
    expect(await app(`void F() { g = g.MapGroup("/n"); g.MapGet("/x", H); } F(); F();`)).toEqual(["GET /one/n/n/x inferred", "GET /one/n/x inferred"]);
    expect(await app(`hooks.Add(() => { g = g.MapGroup("/n"); g.MapGet("/x", H); });`)).toEqual(["GET /one/n/n/x inferred", "GET /one/n/x inferred"]);
    // two variables that feed each other
    expect((await app(`var k = g; foreach (var i in x) { g = k.MapGroup("/1"); g.MapGet("/x", H); k = g.MapGroup("/2"); }`)).length).toBeGreaterThan(0);
  });

  it("top-level statements", async () => {
    expect(await routes({ "Program.cs": `var app = WebApplication.Create(); var g = app.MapGroup("/one"); void F() { g.MapGet("/late", () => 1); } ${TWO} F();` })).toEqual(["GET /two/late"]);
  });
});

describe.skipIf(!hasCSharp)("dotnet: partial controllers, overloads, [ActionName], MapControllers on a group", () => {
  const MVC = "using Microsoft.AspNetCore.Mvc;\n";

  it("the parts of a partial class share attributes and base types, inherited actions are served once", async () => {
    expect(
      await routes({
        "P1.cs": `${MVC}[ApiController] [Route("api/[controller]")] public partial class OrdersController : BaseApi { [HttpGet] public int All() => 1; }`,
        "P2.cs": `${MVC}public partial class OrdersController { [HttpGet("split")] public int Split() => 1; }`,
        "B.cs": `${MVC}public abstract partial class BaseApi : ControllerBase { [HttpGet("inh")] public int Inh() => 1; }`,
        "B2.cs": `${MVC}public partial class BaseApi { [HttpGet("inh2")] public int Inh2() => 1; }`,
      }),
    ).toEqual(["GET /api/orders", "GET /api/orders/inh", "GET /api/orders/inh2", "GET /api/orders/split"]);
  });

  it("negative: same name in another namespace, or not partial", async () => {
    expect(
      await routes({
        "P1.cs": `${MVC}namespace V1 { [Route("v1")] public partial class XController : ControllerBase { [HttpGet("a")] public int A() => 1; } }`,
        "P2.cs": `${MVC}namespace V2;\n[Route("v2")] public partial class XController : ControllerBase { [HttpGet("b")] public int B() => 1; }`,
        "P3.cs": `${MVC}public class XController : ControllerBase { [HttpGet("c")] public int C() => 1; }`,
      }),
    ).toEqual(["GET /c", "GET /v1/a", "GET /v2/b"]);
  });

  it("an override replaces only the overload with its signature", async () => {
    expect(
      await routes({
        "G.cs": `${MVC}
[Route("crud/[controller]")] public abstract class Crud<T, K> : ControllerBase {
  [HttpGet] public virtual int Get() => 1; [HttpGet("{id}")] public virtual int Get(int id) => 1; [HttpGet("name/{n}")] public virtual int Get(String n) => 1;
  [HttpPut] public virtual int Put(T item) => 1; [HttpDelete("{id}")] public virtual int Delete(K id) => 1;
}
public class ItemsController : Crud<Item, Guid> { [HttpGet("by/{id}")] public override int Get(int id) => 2; [HttpPut("own")] public override int Put(Acme.Item item) => 1; [HttpDelete("own/{id}")] public override int Delete(System.Guid id) => 1; }
public class SubItemsController : ItemsController { }`,
      }),
    ).toEqual(["items", "subitems"].flatMap((c) => ["DELETE /crud/C/own/{id}", "GET /crud/C", "GET /crud/C/by/{id}", "GET /crud/C/name/{n}", "PUT /crud/C/own"].map((r) => r.replace("C", c))).sort());
  });

  it("[ActionName] is the value of [action]", async () => {
    expect(
      await routes({
        "A.cs": `${MVC}[Route("a/[action]")] public class ActController : ControllerBase { [HttpGet, ActionName("renamed")] public int Foo() => 1; [HttpPost, ActionName("KeepAsync")] public int Bar() => 1; [HttpPut] public int PlainAsync() => 1; [HttpDelete, ActionName("base")] public virtual int V() => 1; }
[Route("s/[action]")] public class SubController : ActController { [HttpDelete("x")] public override int V() => 1; }`,
      }),
    ).toEqual(["DELETE /a/base", "DELETE /s/base/x", "GET /a/renamed", "GET /s/renamed", "POST /a/keepasync", "POST /s/keepasync", "PUT /a/plain", "PUT /s/plain"]);
  });

  it("MapGroup(..).MapControllers() prefixes the controllers of the service, absolute templates included", async () => {
    const C = `${MVC}[Route("c")] public class CController : ControllerBase { [HttpGet] public int G() => 1; [HttpGet("/abs")] public int A() => 1; }`;
    const run = (body: string) => routes({ "C.cs": C, "Program.cs": `using Microsoft.AspNetCore.Builder;\nvar app = WebApplication.Create(); ${body}` });
    expect(await run(`app.MapGroup("/pre").MapControllers();`)).toEqual(["GET /pre/abs", "GET /pre/c"]);
    expect(await run(`app.MapControllers();`)).toEqual(["GET /abs", "GET /c"]);
    expect(await run(`app.MapControllers(); app.MapGroup("/pre").MapControllers();`)).toEqual(["GET /abs", "GET /c", "GET /pre/abs", "GET /pre/c"]);
    expect(await run(`var g = app.MapGroup("/x"); if (dev) g = app.MapGroup("/y"); g.MapControllers();`)).toEqual(["GET /x/abs inferred", "GET /x/c inferred", "GET /y/abs inferred", "GET /y/c inferred"]);
    expect(await run(`app.UseEndpoints(e => e.MapControllers());`)).toEqual(["GET /abs", "GET /c"]);
  });
});
