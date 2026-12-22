import { readFileSync } from "node:fs";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { runScan } from "../src/cli/scan.js";
import type { CallGraph } from "../src/core/types.js";
import { makeCtx } from "./helpers.js";

/** Scan inline python files (as service "svc", builtin packs incl. rules/python.yaml). */
async function scanPy(files: Record<string, string>, langs: string[] | undefined = ["py"]): Promise<CallGraph> {
  const { dir } = makeCtx({ "pyproject.toml": `[project]\nname = "svc"\n`, ...files });
  const { graph } = await runScan([dir], join(dir, ".lscall/graph.json"), dir, { langs });
  return graph;
}
const src = (...lines: string[]) => lines.join("\n") + "\n";
const edgeIds = (g: CallGraph) => Object.keys(g.edgesById).sort();

describe("python: FastAPI", () => {
  it("app/router decorators, APIRouter prefix, include_router prefix, api_route, add_api_route", async () => {
    const g = await scanPy({
      "app/main.py": src(
        "from fastapi import FastAPI, APIRouter",
        "app = FastAPI()",
        'router = APIRouter(prefix="/orders")',
        'items = APIRouter(prefix="/items")',
        '@app.get("/health")',
        "def health(): ...",
        '@router.post("")',
        "async def create(): ...",
        '@router.get("/{order_id}")',
        "async def get(order_id: int): ...",
        '@items.api_route("/{id}", methods=["PUT", "PATCH"])',
        "def upd(id): ...",
        'app.add_api_route("/ping", health, methods=["HEAD"])',
        'app.include_router(router, prefix="/api")',
        "router.include_router(items)",
      ),
    });
    expect(edgeIds(g)).toEqual([
      "http:GET:/api/orders/{order_id}|http_call|service:svc",
      "http:GET:/health|http_call|service:svc",
      "http:HEAD:/ping|http_call|service:svc",
      "http:PATCH:/api/orders/items/{id}|http_call|service:svc",
      "http:POST:/api/orders|http_call|service:svc",
      "http:PUT:/api/orders/items/{id}|http_call|service:svc",
    ]);
    expect(g.nodesById["http:GET:/health"]).toMatchObject({ kind: "route", service: "svc", confidence: "exact", meta: { method: "GET" } });
    expect(g.nodesById["http:GET:/health"].locations[0]).toMatchObject({ file: "app/main.py", line: 5, column: 1 });
  });
});

describe("python: Flask", () => {
  it("route methods, default GET, Blueprint url_prefix, register_blueprint override, converters", async () => {
    const g = await scanPy({
      "web.py": src(
        "from flask import Flask, Blueprint",
        "app = Flask(__name__)",
        'bp = Blueprint("orders", __name__, url_prefix="/orders")',
        'admin = Blueprint("admin", __name__, url_prefix="/ignored")',
        '@app.route("/")',
        "def index(): ...",
        '@app.route("/login", methods=["GET", "POST"])',
        "def login(): ...",
        '@bp.get("/<int:id>")',
        "def show(id): ...",
        '@bp.route("/<int:id>/cancel", methods=("POST",))',
        "def cancel(id): ...",
        '@admin.delete("/users/<string:name>")',
        "def rm(name): ...",
        'app.add_url_rule("/about", view_func=index)',
        "app.register_blueprint(bp)",
        'app.register_blueprint(admin, url_prefix="/admin")',
      ),
    });
    expect(edgeIds(g)).toEqual([
      "http:DELETE:/admin/users/{name}|http_call|service:svc",
      "http:GET:/about|http_call|service:svc",
      "http:GET:/login|http_call|service:svc",
      "http:GET:/orders/{id}|http_call|service:svc",
      "http:GET:/|http_call|service:svc",
      "http:POST:/login|http_call|service:svc",
      "http:POST:/orders/{id}/cancel|http_call|service:svc",
    ]);
  });
});

describe("python: Django", () => {
  it("path()/re_path() -> ANY routes; include() skipped", async () => {
    const g = await scanPy({
      "shop/urls.py": src(
        "from django.urls import include, path, re_path",
        "from . import views",
        "urlpatterns = [",
        '    path("orders/<int:id>/", views.detail),',
        '    re_path(r"^refunds/(?P<pk>\\d+)/$", views.refund),',
        '    path("api/", include("api.urls")),',
        "]",
      ),
    });
    expect(edgeIds(g)).toEqual(["http:ANY:/orders/{id}|http_call|service:svc", "http:ANY:/refunds/{pk}|http_call|service:svc"]);
  });
});

describe("python: requests / httpx", () => {
  it("module functions, request(method, url), clients with base_url, env base URLs, dynamic URLs", async () => {
    const g = await scanPy({
      ".env": "BILLING_URL=http://billing:8080\n",
      "client.py": src(
        "import os",
        "import requests",
        "import httpx",
        "from requests import get as rget",
        'BASE = "http://inventory:8000/v1"',
        'BILLING = os.environ["BILLING_URL"]',
        "def run(url, order_id):",
        '    requests.post("http://users:8000/users")',
        '    requests.request("PUT", f"{BASE}/stock/{order_id}")',
        '    rget("http://catalog/products")',
        '    requests.post(f"{BILLING}/billing/charges")',
        "    requests.get(url)",
        "    s = requests.Session()",
        '    s.delete("http://users:8000/sessions/1")',
        "    with httpx.Client(base_url=BASE) as c:",
        '        c.get("reservations")',
        '    async with httpx.AsyncClient(base_url=os.getenv("SHIP_URL")) as ac:',
        '        ac.post("/shipments")',
        '    httpx.patch(url=BASE + "/stock")',
      ),
    });
    const ids = edgeIds(g).filter((e) => e.startsWith("service:svc|http_call"));
    expect(ids).toEqual([
      "service:svc|http_call|http:ANY:<dynamic>",
      "service:svc|http_call|http:DELETE:/sessions/1",
      "service:svc|http_call|http:GET:/products",
      "service:svc|http_call|http:GET:/v1/reservations",
      "service:svc|http_call|http:PATCH:/v1/stock",
      "service:svc|http_call|http:POST:/billing/charges",
      "service:svc|http_call|http:POST:/shipments",
      "service:svc|http_call|http:POST:/users",
      "service:svc|http_call|http:PUT:/v1/stock/{order_id}",
    ]);
    expect(g.edgesById["service:svc|http_call|http:POST:/users"].confidence).toBe("exact");
    const billing = g.edgesById["service:svc|http_call|http:POST:/billing/charges"];
    expect(billing.confidence).toBe("inferred");
    expect(billing.resolvedFrom).toEqual([".env:1"]);
    expect(g.edgesById["service:svc|http_call|http:POST:/shipments"]).toMatchObject({ confidence: "inferred" });
    expect(g.edgesById["service:svc|http_call|http:ANY:<dynamic>"].confidence).toBe("dynamic");
  });
});

describe("python: Kafka", () => {
  it("confluent-kafka produce/subscribe, aiokafka, kafka-python, self.x bindings", async () => {
    const g = await scanPy({
      "k.py": src(
        "import confluent_kafka",
        "from aiokafka import AIOKafkaConsumer, AIOKafkaProducer",
        "from kafka import KafkaProducer",
        'TOPICS = ["payments.settled", "orders.cancelled"]',
        "class Pub:",
        "    def __init__(self):",
        '        self.p = confluent_kafka.Producer({"bootstrap.servers": "k:9092"})',
        "    def send(self, topic):",
        '        self.p.produce("orders.created", b"x")',
        "        self.p.produce(topic, b'y')",
        "def consume():",
        '    c = confluent_kafka.Consumer({"group.id": "g"})',
        "    c.subscribe(TOPICS)",
        "async def aio():",
        '    p = AIOKafkaProducer(bootstrap_servers="k")',
        '    await p.send_and_wait("audit.events", b"x")',
        '    c = AIOKafkaConsumer("shipments.created", bootstrap_servers="k")',
        "    kp = KafkaProducer()",
        '    kp.send(topic="legacy.events")',
      ),
    });
    expect(edgeIds(g)).toEqual([
      "kafka:orders.cancelled|consumes|service:svc",
      "kafka:payments.settled|consumes|service:svc",
      "kafka:shipments.created|consumes|service:svc",
      "service:svc|publishes|kafka:<dynamic>",
      "service:svc|publishes|kafka:audit.events",
      "service:svc|publishes|kafka:legacy.events",
      "service:svc|publishes|kafka:orders.created",
    ]);
    expect(g.edgesById["service:svc|publishes|kafka:orders.created"].confidence).toBe("exact");
    expect(g.edgesById["kafka:payments.settled|consumes|service:svc"].confidence).toBe("exact");
    expect(g.meta.coverage.unresolvedCount).toBe(1);
  });
});

describe("python: Celery", () => {
  it("tasks (name= / function name / shared_task) consume; delay/apply_async/send_task produce", async () => {
    const g = await scanPy({
      "tasks.py": src(
        "from celery import Celery, shared_task",
        'app = Celery("svc")',
        '@app.task(name="billing.charge")',
        "def charge(order_id): ...",
        "@app.task",
        "def notify(order_id): ...",
        "@shared_task",
        "def cleanup(): ...",
        "def go():",
        "    charge.delay(1)",
        "    notify.apply_async(args=[1])",
        '    app.send_task("reports.build", args=[])',
      ),
      "views.py": src("from tasks import cleanup", "def v():", "    cleanup.delay()"),
    });
    expect(edgeIds(g)).toEqual([
      "queue:celery:billing.charge|consumes|service:svc",
      "queue:celery:cleanup|consumes|service:svc",
      "queue:celery:notify|consumes|service:svc",
      "service:svc|publishes|queue:celery:billing.charge",
      "service:svc|publishes|queue:celery:build", // reports.build is not in the scan: default name assumed
      "service:svc|publishes|queue:celery:cleanup",
      "service:svc|publishes|queue:celery:notify",
    ]);
    const cross = g.edgesById["service:svc|publishes|queue:celery:cleanup"];
    expect(cross.confidence).toBe("inferred");
    expect(cross.locations.map((l) => l.file)).toEqual(["views.py"]);
    expect(g.nodesById["queue:celery:billing.charge"]).toMatchObject({ kind: "queue", service: "celery" });
  });
});

describe("python: rule pack (rules/python.yaml)", () => {
  it("boto3 S3/SQS/SNS/DynamoDB/Secrets Manager", async () => {
    const g = await scanPy({
      "aws.py": src(
        "import boto3",
        's3 = boto3.client("s3")',
        'sqs = boto3.client("sqs")',
        'ddb = boto3.client("dynamodb")',
        "def f(bucket):",
        '    s3.put_object(Bucket="order-receipts", Key="k", Body=b"")',
        '    s3.get_object(Bucket="order-receipts", Key="k")',
        '    s3.upload_file("/tmp/x", "uploads", "k")',
        "    s3.delete_object(Key=\"k\", **bucket)",
        '    sqs.send_message(QueueUrl="https://sqs.us-east-1.amazonaws.com/1/orders-queue", MessageBody="x")',
        '    boto3.client("sns").publish(TopicArn="arn:aws:sns:us-east-1:1:order-events", Message="x")',
        '    ddb.put_item(TableName="Orders", Item={})',
        '    ddb.query(TableName="Orders")',
        '    boto3.client("secretsmanager").get_secret_value(SecretId="prod/db")',
      ),
    });
    expect(edgeIds(g)).toEqual([
      "service:svc|publishes|queue:sns:order-events",
      "service:svc|publishes|queue:sqs:orders-queue",
      "service:svc|reads_from|cloud:s3:order-receipts",
      "service:svc|reads_from|db:dynamodb:orders",
      "service:svc|uses|cloud:secretsmanager:prod/db",
      "service:svc|writes_to|cloud:s3",
      "service:svc|writes_to|cloud:s3:order-receipts",
      "service:svc|writes_to|cloud:s3:uploads",
      "service:svc|writes_to|db:dynamodb:orders",
    ]);
    expect(g.edgesById["service:svc|writes_to|cloud:s3:order-receipts"]).toMatchObject({ rule: "python/boto3-s3-write", confidence: "exact", layer: "cloud" });
  });

  it("SQLAlchemy models, Core tables, text() SQL; psycopg2; redis-py; stripe; openai", async () => {
    const g = await scanPy({
      "models.py": src(
        "from sqlalchemy import Column, Integer, MetaData, Table",
        "from sqlalchemy.orm import declarative_base",
        "Base = declarative_base()",
        "class Order(Base):",
        '    __tablename__ = "Orders"',
        "    id = Column(Integer, primary_key=True)",
        "md = MetaData()",
        'audit = Table("audit_log", md, Column("id", Integer))',
      ),
      "repo.py": src(
        "import sqlalchemy as sa",
        "from sqlalchemy import text",
        "from sqlalchemy.orm import Session",
        "import psycopg2",
        "import redis",
        "import stripe",
        "from openai import OpenAI",
        "def q(engine, oid):",
        "    with Session(engine) as session:",
        '        session.execute(text(f"SELECT * FROM refunds WHERE order_id = {oid}"))',
        '        session.execute(sa.text("UPDATE inventory SET n = n - 1"))',
        "    conn = psycopg2.connect(dsn)",
        "    cur = conn.cursor()",
        '    cur.execute("INSERT INTO payouts (id) VALUES (%s)", (1,))',
        '    r = redis.Redis(host="redis")',
        '    r.set("k", "v")',
        "    stripe.Charge.create(amount=100)",
        "    client = OpenAI()",
        '    client.chat.completions.create(model="m", messages=[])',
      ),
    });
    expect(edgeIds(g)).toEqual([
      "service:svc|http_call|saas:openai",
      "service:svc|http_call|saas:stripe",
      "service:svc|queries|db:redis",
      "service:svc|queries|db:sql:audit_log",
      "service:svc|queries|db:sql:inventory",
      "service:svc|queries|db:sql:orders",
      "service:svc|queries|db:sql:payouts",
      "service:svc|queries|db:sql:refunds",
    ]);
    expect(g.edgesById["service:svc|queries|db:sql:orders"]).toMatchObject({ rule: "python/sqlalchemy-model", confidence: "exact" });
    expect(g.edgesById["service:svc|queries|db:sql:orders"].locations[0]).toMatchObject({ file: "models.py", line: 5, column: 5 });
  });

  it("TS-only packs do not apply to python; python pack does not apply to TS", async () => {
    const g = await scanPy({
      "a.py": src("import stripe", "stripe.paymentIntents.create()"),
      "package.json": JSON.stringify({ name: "web" }),
      "b.ts": `import boto3 from "boto3";\nboto3.client("s3").put_object({});\n`,
    }, undefined);
    // only the python stripe rule fires (rule id from the python pack)
    expect(Object.values(g.edgesById).map((e) => e.rule)).toEqual(["python/stripe-python"]);
  });
});

describe("python: bindings and scoping", () => {
  it("dotted imports, aliases, shadowing", async () => {
    const g = await scanPy({
      "s.py": src(
        "import confluent_kafka.experimental.aio as aio_kafka",
        "import os.path",
        "import requests",
        "def a():",
        "    requests = FakeClient()",
        '    requests.post("http://x/shadowed")',
        "def b():",
        "    http = requests",
        '    http.get("http://x/aliased")',
        '    os.path.join("a", "b")',
      ),
    });
    expect(edgeIds(g)).toEqual(["service:svc|http_call|http:GET:/aliased"]);
  });
});

describe("python: polyglot-estate/py-orders fixture", () => {
  const dir = resolve(__dirname, "../fixtures/polyglot-estate/py-orders");

  it("produces the estate canonical ids, deterministically", async () => {
    const out = mkdtempSync(join(tmpdir(), "lscall-py-"));
    const a = await runScan([dir], join(out, "a.json"), dir, {});
    const ids = edgeIds(a.graph);
    expect(ids).toEqual([
      "http:GET:/orders/{id}|http_call|service:py-orders",
      "http:POST:/orders|http_call|service:py-orders",
      "queue:celery:send_receipt|consumes|service:py-orders",
      "service:py-orders|http_call|http:POST:/billing/charges",
      "service:py-orders|http_call|saas:stripe",
      "service:py-orders|publishes|kafka:orders.created",
      "service:py-orders|publishes|queue:celery:send_receipt",
      "service:py-orders|queries|db:sql:orders",
      "service:py-orders|reads_from|db:sql:orders",
      "service:py-orders|writes_to|cloud:s3:order-receipts",
      "service:py-orders|writes_to|db:sql:orders",
    ]);
    for (const id of [
      "http:POST:/orders",
      "http:GET:/orders/{id}",
      "kafka:orders.created",
      "http:POST:/billing/charges",
      "cloud:s3:order-receipts",
      "db:sql:orders",
      "saas:stripe",
      "queue:celery:send_receipt",
    ]) expect(a.graph.nodesById[id], id).toBeDefined();
    const billing = a.graph.edgesById["service:py-orders|http_call|http:POST:/billing/charges"];
    expect(billing.confidence).toBe("inferred");
    expect(billing.resolvedFrom).toEqual([".env.example:1"]);
    expect(a.graph.meta.languages).toEqual(["py"]);
    expect(a.graph.meta.coverage.unresolvedCount).toBe(0);

    const b = await runScan([dir], join(out, "b.json"), dir, {});
    expect(readFileSync(join(out, "b.json"), "utf8")).toBe(readFileSync(join(out, "a.json"), "utf8"));
    expect(b.graph.meta.contentDigest).toBe(a.graph.meta.contentDigest);
  });
});

describe("python: gRPC", () => {
  const proto = src(
    "syntax = \"proto3\";",
    "package shop;",
    "service EmailService { rpc Send (Req) returns (Res) {} }",
    "service CatalogService { rpc ListProducts (Req) returns (Res) {} rpc GetProduct (Req) returns (Res) {} }",
  );
  it("add_XServicer_to_server and XServicer subclasses -> rpcServers; XStub calls -> rpcCalls", async () => {
    const g = await scanPy({
      "protos/shop.proto": proto,
      "server.py": src(
        "import grpc",
        "import shop_pb2_grpc",
        "from shop_pb2_grpc import add_EmailServiceServicer_to_server",
        "class Email(shop_pb2_grpc.EmailServiceServicer):",
        "    def Send(self, request, context):",
        "        return catalog.ListProducts(request)",
        "def serve():",
        "    server = grpc.server(None)",
        "    add_EmailServiceServicer_to_server(Email(), server)",
        "channel = grpc.insecure_channel('catalog:3550')",
        "catalog = shop_pb2_grpc.CatalogServiceStub(channel)",
        "catalog.GetProduct(None)",
        "catalog.NotAnRpc(None)",
      ),
    });
    const ids = edgeIds(g);
    expect(ids).toContain("grpc:shop.EmailService/Send|rpc_call|service:svc");
    expect(ids).toContain("service:svc|rpc_call|grpc:shop.CatalogService/ListProducts");
    expect(ids).toContain("service:svc|rpc_call|grpc:shop.CatalogService/GetProduct");
    expect(ids.filter((i) => i.includes("NotAnRpc"))).toEqual([]);
    const e = g.edgesById["service:svc|rpc_call|grpc:shop.CatalogService/GetProduct"];
    expect(e).toMatchObject({ confidence: "exact" });
    expect(e.locations[0]).toMatchObject({ file: "server.py", line: 12 });
    expect(g.edgesById["grpc:shop.EmailService/Send|rpc_call|service:svc"].locations.some((l) => l.file === "server.py")).toBe(true);
  });
});

describe("python: locust", () => {
  it("HttpUser self.client.<verb>(path) -> http calls", async () => {
    const g = await scanPy({
      "locustfile.py": src(
        "from locust import HttpUser, task",
        "import locust",
        "class Shopper(HttpUser):",
        "    @task",
        "    def index(self):",
        '        self.client.get("/")',
        '        self.client.post("/cart", {"q": 1})',
        "class Other(locust.FastHttpUser):",
        "    def browse(self):",
        '        self.client.get("/product/" + pid)',
        "class NotLocust:",
        "    def x(self):",
        '        self.client.get("/nope")',
      ),
    });
    const ids = edgeIds(g);
    expect(ids).toContain("service:svc|http_call|http:GET:/");
    expect(ids).toContain("service:svc|http_call|http:POST:/cart");
    expect(ids.some((i) => i.includes("/nope"))).toBe(false);
    expect(ids.some((i) => i.startsWith("service:svc|http_call|http:GET:/product"))).toBe(true);
    expect(g.edgesById["service:svc|http_call|http:GET:/"].locations[0]).toMatchObject({ file: "locustfile.py", line: 6 });
  });
});

describe("python: locust task functions", () => {
  it("module-level tasks taking the user as first param, TaskSet classes", async () => {
    const g = await scanPy({
      "locustfile.py": src(
        "from locust import FastHttpUser, TaskSet",
        "def index(l):",
        '    l.client.get("/")',
        "def checkout(l):",
        '    l.client.post("/cart/checkout", {})',
        "class Behavior(TaskSet):",
        "    tasks = {index: 1, checkout: 1}",
        "    def on_start(self):",
        '        self.client.post("/setCurrency", {})',
        "class WebsiteUser(FastHttpUser):",
        "    tasks = [Behavior]",
      ),
      "other.py": src("def f(l):", '    l.client.get("/not-locust")'),
    });
    const ids = edgeIds(g);
    expect(ids).toEqual(expect.arrayContaining(["service:svc|http_call|http:GET:/", "service:svc|http_call|http:POST:/cart/checkout", "service:svc|http_call|http:POST:/setCurrency"]));
    expect(ids.some((i) => i.includes("not-locust"))).toBe(false);
  });
});
