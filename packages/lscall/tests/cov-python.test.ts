import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runScan } from "../src/cli/scan.js";
import type { CallGraph } from "../src/core/types.js";
import { makeCtx } from "./helpers.js";

// Python coverage round: LLM SDKs, Bedrock, Lambda, EventBridge/Kinesis/Firehose, RabbitMQ (pika /
// aio-pika), MongoDB (pymongo / motor), GCP Pub/Sub, Azure Service Bus / Blob / Key Vault, Supabase,
// redis-py pub/sub + streams. Each case is one small service "svc".

async function scan(code: string): Promise<CallGraph> {
  const { dir } = makeCtx({ "pyproject.toml": `[project]\nname = "svc"\n`, "app/main.py": code });
  const { graph } = await runScan([dir], join(dir, ".lscall/graph.json"), dir, { langs: ["py"] });
  return graph;
}
const src = (...lines: string[]) => lines.join("\n") + "\n";
/** "<kind> <other end>" for every edge touching service:svc (incoming edges are marked "<-"). */
const out = (g: CallGraph) =>
  Object.values(g.edgesById)
    .flatMap((e) => (e.source === "service:svc" ? [`${e.kind} ${e.target}`] : e.target === "service:svc" ? [`${e.kind} <- ${e.source}`] : []))
    .sort();
const edge = (g: CallGraph, target: string) => Object.values(g.edgesById).find((e) => e.target === target || e.source === target)!;

describe("python coverage: LLM providers", () => {
  it("Anthropic / AsyncAnthropic messages -> saas:anthropic; AnthropicBedrock -> saas:bedrock", async () => {
    const g = await scan(
      src(
        "from anthropic import Anthropic, AsyncAnthropic, AnthropicBedrock",
        "client = Anthropic()",
        "aclient = AsyncAnthropic()",
        "br = AnthropicBedrock()",
        "def ask(q):",
        '    client.messages.create(model="m", max_tokens=10, messages=[])',
        "    with client.messages.stream(model='m', max_tokens=5, messages=[]) as s: pass",
        "async def ask2():",
        "    await aclient.beta.messages.create(model='m', max_tokens=1, messages=[])",
        "    br.messages.create(model='m', max_tokens=1, messages=[])",
        "    client.models.list()",
      ),
    );
    expect(out(g)).toEqual(["http_call saas:anthropic", "http_call saas:bedrock"]);
    expect(edge(g, "saas:anthropic").locations).toHaveLength(3);
  });

  it("AzureOpenAI -> saas:azure-openai only; OpenAI client + module-level -> saas:openai", async () => {
    const azureOnly = await scan(
      src("from openai import AzureOpenAI", 'az = AzureOpenAI(azure_endpoint="https://x", api_version="2024-10-21")', 'az.chat.completions.create(model="d", messages=[])'),
    );
    expect(out(azureOnly)).toEqual(["http_call saas:azure-openai"]);
    const both = await scan(
      src(
        "import openai",
        "from openai import OpenAI, AsyncAzureOpenAI",
        "c = OpenAI()",
        "az = AsyncAzureOpenAI()",
        'c.responses.create(model="m", input="hi")',
        'openai.chat.completions.create(model="m", messages=[])',
        'openai.ChatCompletion.create(model="m", messages=[])',
        "async def f():",
        '    await az.embeddings.create(model="e", input="x")',
      ),
    );
    expect(out(both)).toEqual(["http_call saas:azure-openai", "http_call saas:openai"]);
    expect(edge(both, "saas:openai").locations).toHaveLength(3);
  });

  it("google-genai Client().models.generate_content and legacy GenerativeModel -> saas:gemini (call level)", async () => {
    const g = await scan(
      src(
        "from google import genai",
        "import google.generativeai as legacy",
        "client = genai.Client()",
        'client.models.generate_content(model="gemini-2.0-flash", contents="hi")',
        "async def f():",
        '    await client.aio.models.generate_content(model="m", contents="x")',
        'm = legacy.GenerativeModel("gemini-1.5")',
        'm.generate_content("x")',
      ),
    );
    expect(out(g)).toEqual(["http_call saas:gemini"]);
    expect(edge(g, "saas:gemini").locations.map((l) => l.line)).toEqual([4, 6, 8]);
    // import only -> no edge (no longer import-level)
    expect(out(await scan(src("from google import genai", "x = 1")))).toEqual([]);
  });

  it("boto3 bedrock-runtime invoke_model / converse(_stream) -> saas:bedrock", async () => {
    const g = await scan(
      src(
        "import boto3",
        'br = boto3.client("bedrock-runtime")',
        'br.invoke_model(modelId="m", body="{}")',
        'br.converse(modelId="m", messages=[])',
        'br.converse_stream(modelId="m", messages=[])',
      ),
    );
    expect(out(g)).toEqual(["http_call saas:bedrock"]);
    expect(edge(g, "saas:bedrock").locations).toHaveLength(3);
  });
});

describe("python coverage: AWS", () => {
  it("Lambda invoke(FunctionName=) -> cloud:lambda:<name>; invoke without FunctionName -> nothing", async () => {
    const g = await scan(
      src(
        "import boto3",
        'lam = boto3.client("lambda")',
        'lam.invoke(FunctionName="resize-image", Payload=b"{}")',
        'lam.invoke(FunctionName="arn:aws:lambda:eu-west-1:123:function:thumbs")',
        "other = boto3.client('stepfunctions')",
        "other.invoke()",
      ),
    );
    expect(out(g)).toEqual(["http_call cloud:lambda:arn:aws:lambda:eu-west-1:123:function:thumbs", "http_call cloud:lambda:resize-image"]);
    expect(g.nodesById["cloud:lambda:resize-image"]).toMatchObject({ layer: "cloud", kind: "cloud_resource" });
  });

  it("EventBridge put_events, Kinesis put_record(s), Firehose put_record(_batch)", async () => {
    const g = await scan(
      src(
        "import boto3",
        'ev = boto3.client("events")',
        'kin = boto3.client("kinesis")',
        'fh = boto3.client("firehose")',
        'ev.put_events(Entries=[{"Source": "orders", "EventBusName": "bus"}])',
        'kin.put_record(StreamName="clicks", Data=b"x", PartitionKey="k")',
        'kin.put_records(StreamARN="arn:aws:kinesis:eu-west-1:1:stream/views", Records=[])',
        'fh.put_record(DeliveryStreamName="logs-to-s3", Record={"Data": b"x"})',
        'fh.put_record_batch(DeliveryStreamName="logs-to-s3", Records=[])',
      ),
    );
    expect(out(g)).toEqual([
      "publishes queue:eventbridge:default",
      "publishes queue:firehose:logs-to-s3",
      "publishes queue:kinesis:clicks",
      "publishes queue:kinesis:views",
    ]);
    expect(edge(g, "queue:eventbridge:default").confidence).toBe("inferred");
  });
});

describe("python coverage: RabbitMQ", () => {
  it("pika basic_publish (named / default exchange, kwargs / positional) and basic_consume", async () => {
    const g = await scan(
      src(
        "import pika",
        'conn = pika.BlockingConnection(pika.ConnectionParameters("rabbit"))',
        "ch = conn.channel()",
        'ch.basic_publish(exchange="orders", routing_key="created", body=b"x")',
        'ch.basic_publish(exchange="", routing_key="emails", body=b"x")',
        'ch.basic_publish("", "sms", b"x")',
        'ch.basic_consume(queue="payments", on_message_callback=print)',
        'ch.basic_consume("refunds", print)',
      ),
    );
    expect(out(g)).toEqual([
      "consumes <- queue:rabbitmq:payments",
      "consumes <- queue:rabbitmq:refunds",
      "publishes queue:rabbitmq:emails",
      "publishes queue:rabbitmq:orders",
      "publishes queue:rabbitmq:sms",
    ]);
  });

  it("aio-pika declared exchange / queue bindings and default_exchange", async () => {
    const g = await scan(
      src(
        "import aio_pika",
        "async def main():",
        '    conn = await aio_pika.connect_robust("amqp://rabbit")',
        "    channel = await conn.channel()",
        '    logs = await channel.declare_exchange("logs", aio_pika.ExchangeType.FANOUT)',
        '    await logs.publish(aio_pika.Message(b"x"), routing_key="")',
        '    await channel.default_exchange.publish(aio_pika.Message(b"x"), routing_key="tasks")',
        "    dx = channel.default_exchange",
        '    await dx.publish(aio_pika.Message(b"y"), routing_key="jobs")',
        '    q = await channel.declare_queue("work", durable=True)',
        "    await q.consume(print)",
        "    async with q.iterator() as it: pass",
      ),
    );
    expect(out(g)).toEqual([
      "consumes <- queue:rabbitmq:work",
      "publishes queue:rabbitmq:jobs",
      "publishes queue:rabbitmq:logs",
      "publishes queue:rabbitmq:tasks",
    ]);
  });
});

describe("python coverage: MongoDB", () => {
  it("pymongo subscript / attribute / get_collection styles with read/write split", async () => {
    const g = await scan(
      src(
        "from pymongo import MongoClient",
        'client = MongoClient("mongodb://db")',
        'db = client["shop"]',
        'client["shop"]["users"].find_one({"_id": 1})',
        'client.shop.orders.insert_one({})',
        'db.carts.update_one({}, {"$set": {}})',
        'db["Reviews"].aggregate([])',
        'db.get_collection("payments").delete_many({})',
        'events = db.get_collection("events")',
        "items = db.items",
        "items.count_documents({})",
        "db.list_collection_names()",
      ),
    );
    expect(out(g)).toEqual([
      "queries db:mongo:events",
      "reads_from db:mongo:items",
      "reads_from db:mongo:reviews",
      "reads_from db:mongo:users",
      "writes_to db:mongo:carts",
      "writes_to db:mongo:orders",
      "writes_to db:mongo:payments",
    ]);
    expect(Object.keys(g.nodesById).filter((id) => id.startsWith("db:mongo:get_collection"))).toEqual([]);
  });

  it("motor AsyncIOMotorClient + get_database", async () => {
    const g = await scan(
      src(
        "import motor.motor_asyncio",
        "client = motor.motor_asyncio.AsyncIOMotorClient()",
        'db = client.get_database("app")',
        "async def f():",
        '    await db.sessions.find_one({"t": 1})',
        "    await client.app.sessions.replace_one({}, {})",
      ),
    );
    expect(out(g)).toEqual(["reads_from db:mongo:sessions", "writes_to db:mongo:sessions"]);
  });
});

describe("python coverage: GCP / Azure", () => {
  it("Pub/Sub topic_path / subscription_path and literal paths", async () => {
    const g = await scan(
      src(
        "from google.cloud import pubsub_v1",
        "publisher = pubsub_v1.PublisherClient()",
        "subscriber = pubsub_v1.SubscriberClient()",
        'topic = publisher.topic_path("proj", "orders")',
        'publisher.publish(topic, b"x")',
        'publisher.publish("projects/p/topics/audit", b"x")',
        'sub = subscriber.subscription_path("proj", "orders-sub")',
        "subscriber.subscribe(sub, callback=print)",
      ),
    );
    expect(out(g)).toEqual(["consumes <- queue:pubsub:orders-sub", "publishes queue:pubsub:audit", "publishes queue:pubsub:orders"]);
  });

  it("Azure Service Bus senders / receivers, Blob containers, Key Vault secrets", async () => {
    const g = await scan(
      src(
        "from azure.servicebus import ServiceBusClient",
        "from azure.storage.blob import BlobServiceClient, ContainerClient",
        "from azure.keyvault.secrets import SecretClient",
        'sb = ServiceBusClient.from_connection_string("cs")',
        'sb.get_queue_sender(queue_name="orders")',
        'sb.get_topic_sender(topic_name="events")',
        'sb.get_queue_receiver("payments")',
        'sb.get_subscription_receiver(topic_name="events", subscription_name="s1")',
        'svc = BlobServiceClient.from_connection_string("cs")',
        'svc.get_container_client("invoices")',
        'svc.get_blob_client(container="avatars", blob="a.png")',
        'cc = ContainerClient.from_connection_string("cs", container_name="exports")',
        'cc.get_blob_client("file.csv")',
        'kv = SecretClient(vault_url="https://v", credential=None)',
        'kv.get_secret("db-password")',
      ),
    );
    expect(out(g)).toEqual([
      "consumes <- queue:servicebus:events",
      "consumes <- queue:servicebus:payments",
      "publishes queue:servicebus:events",
      "publishes queue:servicebus:orders",
      "uses cloud:azureblob:avatars",
      "uses cloud:azureblob:exports",
      "uses cloud:azureblob:invoices",
      "uses cloud:keyvault:db-password",
    ]);
  });
});

describe("python coverage: Supabase", () => {
  it("tables -> db:sql, storage buckets, edge functions, auth", async () => {
    const g = await scan(
      src(
        "from supabase import create_client, Client",
        'supabase: Client = create_client("https://x.supabase.co", "key")',
        'supabase.table("Orders").select("*").eq("id", 1).execute()',
        'supabase.from_("profiles").insert({}).execute()',
        'supabase.storage.from_("avatars").upload("a.png", b"x")',
        'supabase.functions.invoke("send-email", invoke_options={})',
        'supabase.auth.sign_in_with_password({"email": "e", "password": "p"})',
      ),
    );
    expect(out(g)).toEqual([
      "http_call cloud:supabase-functions:send-email",
      "queries db:sql:orders",
      "queries db:sql:profiles",
      "uses cloud:supabase-storage:avatars",
      "uses saas:supabase-auth",
    ]);
  });
});

describe("python coverage: redis-py pub/sub + streams", () => {
  it("publish / subscribe / xadd / xread / xreadgroup -> queue:redis:<name>, no db:redis for those", async () => {
    const g = await scan(
      src(
        "import redis",
        'r = redis.Redis(host="cache")',
        'r.publish("notifications", "hi")',
        "p = r.pubsub()",
        'p.subscribe("notifications", "alerts")',
        'p.psubscribe("logs.*")',
        "p.get_message()",
        'r.xadd("orders-stream", {"id": "1"})',
        'r.xread({"orders-stream": "$"}, block=0)',
        'r.xreadgroup("grp", "c1", {"payments-stream": ">"})',
      ),
    );
    expect(out(g)).toEqual([
      "consumes <- queue:redis:alerts",
      "consumes <- queue:redis:logs.*",
      "consumes <- queue:redis:notifications",
      "consumes <- queue:redis:orders-stream",
      "consumes <- queue:redis:payments-stream",
      "publishes queue:redis:notifications",
      "publishes queue:redis:orders-stream",
    ]);
  });

  it("plain commands stay db:redis", async () => {
    const g = await scan(src("import redis", "r = redis.Redis()", 'r.set("k", "v")', 'r.publish("ch", "m")'));
    expect(out(g)).toEqual(["publishes queue:redis:ch", "queries db:redis"]);
    expect(edge(g, "db:redis").locations).toHaveLength(1);
  });
});

describe("python coverage: Django ORM", () => {
  async function scanFiles(files: Record<string, string>): Promise<CallGraph> {
    const { dir } = makeCtx({ "pyproject.toml": `[project]\nname = "svc"\n`, ...files });
    const { graph } = await runScan([dir], join(dir, ".lscall/graph.json"), dir, { langs: ["py"] });
    return graph;
  }
  const files = {
    "core/models.py": src(
      "from django.db import models",
      "class TimeStamped(models.Model):",
      "    created = models.DateTimeField(auto_now_add=True)",
      "    class Meta:",
      "        abstract = True",
    ),
    "orders/models.py": src(
      "from django.db import models",
      "from core.models import TimeStamped",
      "class Order(TimeStamped):",
      "    total = models.IntegerField()",
      "    def mark_paid(self):",
      "        Order.objects.filter(pk=self.pk).update(paid=True)",
      "class LineItem(models.Model):",
      "    order = models.ForeignKey(Order, on_delete=models.CASCADE)",
      "    class Meta:",
      '        db_table = "order_lines"',
      "class NotAModel:",
      "    pass",
    ),
    "orders/views.py": src(
      "from .models import Order, LineItem",
      "def list_orders(request):",
      "    qs = Order.objects.filter(total__gt=0)",
      "    n = qs.count()",
      "    LineItem.objects.create(order_id=1)",
      "    o = Order(total=3)",
      "    o.save()",
      "    for x in Order.objects.all():",
      "        x.delete()",
      "    return n",
    ),
    "billing/tasks.py": src("from orders.models import Order", "def nightly():", "    Order.objects.get_or_create(total=0)"),
    "orders/migrations/0001_initial.py": src(
      "from django.db import migrations, models",
      "class Migration(migrations.Migration):",
      "    operations = [",
      '        migrations.CreateModel(name="Order", fields=[("id", models.AutoField(primary_key=True))]),',
      '        migrations.CreateModel(name="LineItem", fields=[], options={"db_table": "order_lines"}),',
      "    ]",
    ),
  };

  it("model classes (abstract base, Meta.db_table, app_label convention), manager / queryset / instance calls, migrations", async () => {
    const g = await scanFiles(files);
    expect(out(g)).toEqual([
      "defines db:sql:order_lines",
      "defines db:sql:orders_order",
      "queries db:sql:order_lines",
      "queries db:sql:orders_order",
      "reads_from db:sql:orders_order",
      "writes_to db:sql:order_lines",
      "writes_to db:sql:orders_order",
    ]);
    // no table for the abstract base / plain classes
    expect(Object.keys(g.nodesById).filter((id) => /timestamped|notamodel|core_/.test(id))).toEqual([]);
    const reads = Object.values(g.edgesById).find((e) => e.kind === "reads_from")!;
    expect(reads.confidence).toBe("inferred"); // convention-derived table name
    expect(reads.locations.map((l) => `${l.file}:${l.line}`).sort()).toEqual(["orders/models.py:6", "orders/views.py:3", "orders/views.py:4", "orders/views.py:8"]); // filter() of filter().update() reads too
    const writes = Object.values(g.edgesById).find((e) => e.kind === "writes_to" && e.target === "db:sql:orders_order")!;
    // update in models.py, o.save(), get_or_create in billing; `x.delete()` on an untracked loop var is skipped
    expect(writes.locations.map((l) => `${l.file}:${l.line}`).sort()).toEqual(["billing/tasks.py:3", "orders/models.py:6", "orders/views.py:7"]);
    expect(Object.values(g.edgesById).find((e) => e.kind === "writes_to" && e.target === "db:sql:order_lines")!.confidence).toBe("exact");
  });

  it("a same-named class outside a models module is not a model", async () => {
    const g = await scanFiles({
      "shop/models.py": src("from django.db import models", "class Order(models.Model):", "    pass"),
      "api/schemas.py": src("class Order:", "    pass"),
      "api/handlers.py": src("from .schemas import Order", "def f():", "    Order.objects.all()"),
    });
    expect(out(g)).toEqual(["queries db:sql:shop_order"]);
  });
});
