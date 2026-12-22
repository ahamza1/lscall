import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runScan } from "../src/cli/scan.js";
import type { CallGraph } from "../src/core/types.js";
import { makeCtx } from "./helpers.js";

// Values chosen by a branch, unmounted routers, table schemas, and clients used in the expression that creates them.

async function scan(files: Record<string, string> | string): Promise<CallGraph> {
  const { dir } = makeCtx({ "pyproject.toml": `[project]\nname = "svc"\n`, ...(typeof files === "string" ? { "app/main.py": files } : files) });
  return (await runScan([dir], join(dir, ".lscall/graph.json"), dir, { langs: ["py"] })).graph;
}
const src = (...lines: string[]) => lines.join("\n") + "\n";
const RANK: Record<string, string> = { exact: "", inferred: " ~", dynamic: " ?" };
const out = (g: CallGraph) =>
  Object.values(g.edgesById)
    .map((e) => (e.source === "service:svc" ? `${e.kind} ${e.target}` : `${e.kind} <- ${e.source}`) + RANK[e.confidence])
    .sort();
const routes = (g: CallGraph) => out(g).filter((e) => e.includes("<- http:")).map((e) => e.replace("http_call <- http:", ""));
const reasonOf = (g: CallGraph, part: string) => Object.values(g.edgesById).find((e) => e.id.includes(part))?.ambiguityReason;

describe("routers chosen by a branch", () => {
  const APP = ["from fastapi import APIRouter, FastAPI", "app = FastAPI()"];
  const USE = ['@q.get("/x")', "def x(): ...", "app.include_router(q)"];
  const P = 'APIRouter(prefix="/p")';
  const Q = 'APIRouter(prefix="/q")';

  it.each([
    ["if / else", ["if FLAG:", `    q = ${P}`, "else:", `    q = ${Q}`]],
    ["a default and an if", [`q = ${P}`, "if FLAG:", `    q = ${Q}`]],
    ["match", ["match MODE:", '    case "a":', `        q = ${P}`, "    case _:", `        q = ${Q}`]],
    ["try / except", ["try:", "    load()", `    q = ${P}`, "except OSError:", `    q = ${Q}`]],
    ["a conditional expression", [`q = ${P} if FLAG else ${Q}`]],
    ["a prefix chosen by a branch", ['p = "/p"', "if FLAG:", '    p = "/q"', "q = APIRouter(prefix=p)"]],
  ])("%s: both prefixes, inferred with a reason", async (_, lines) => {
    const g = await scan(src(...APP, ...lines, ...USE));
    expect(routes(g)).toEqual(["GET:/p/x ~", "GET:/q/x ~"]);
    expect(reasonOf(g, "/p/x")).toMatch(/one of 2/);
  });

  it("Flask blueprints; an elif chain; a factory that returns one of two", async () => {
    const g = await scan(
      src(
        "from flask import Blueprint, Flask",
        "app = Flask(__name__)",
        "if A:",
        '    b = Blueprint("b", __name__, url_prefix="/one")',
        "elif B:",
        '    b = Blueprint("b", __name__, url_prefix="/two")',
        "else:",
        '    b = Blueprint("b", __name__, url_prefix="/three")',
        '@b.route("/x")',
        "def x(): ...",
        "app.register_blueprint(b)",
        "def make(flag):",
        '    c = Blueprint("c", __name__, url_prefix="/c1")',
        "    if flag:",
        '        c = Blueprint("c", __name__, url_prefix="/c2")',
        "    return c",
        "c = make(F)",
        '@c.get("/y")',
        "def y(): ...",
        "app.register_blueprint(c)",
      ),
    );
    expect(routes(g)).toEqual(["GET:/c1/y ~", "GET:/c2/y ~", "GET:/one/x ~", "GET:/three/x ~", "GET:/two/x ~"]);
  });

  it("overwritten, dead and early-exit values do not count; the rest stays exact", async () => {
    const g = await scan(
      src(
        ...APP,
        `r = ${P}`,
        `r = ${Q}`,
        '@r.get("/re")',
        "def a(): ...",
        "app.include_router(r)",
        "def build(flag):",
        '    s = APIRouter(prefix="/s1")',
        "    if flag:",
        '        s = APIRouter(prefix="/s2")',
        "        raise ValueError",
        '    s.add_api_route("/s", a)',
        "    app.include_router(s)",
        "t = None",
        "if FLAG:",
        '    t = APIRouter(prefix="/t")',
        '    @t.get("/t")',
        "    def b(): ...",
        "    app.include_router(t)",
      ),
    );
    expect(routes(g)).toEqual(["GET:/q/re", "GET:/s1/s", "GET:/t/t"]);
  });
});

describe("names chosen by a branch", () => {
  it("Kafka topics, rule captures, SQL, URLs: one inferred fact per value", async () => {
    const g = await scan(
      src(
        "import boto3, psycopg2, requests",
        "from kafka import KafkaProducer",
        "def f(flag):",
        '    t = "a"',
        "    if flag:",
        '        t = "b"',
        "    p = KafkaProducer()",
        '    p.send(t, b"")',
        '    p.send(f"{t}.dlq", b"")',
        '    boto3.client("s3").put_object(Bucket="x" if flag else "y", Key="k")',
        '    sql = "SELECT 1 FROM users"',
        "    if flag:",
        '        sql = "SELECT 1 FROM admins"',
        "    psycopg2.connect().cursor().execute(sql)",
        '    requests.get("http://h/one" if flag else "http://h/two")',
      ),
    );
    expect(out(g)).toEqual([
      "http_call http:GET:/one ~",
      "http_call http:GET:/two ~",
      "publishes kafka:a ~",
      "publishes kafka:a.dlq ~",
      "publishes kafka:b ~",
      "publishes kafka:b.dlq ~",
      "queries db:sql:admins ~",
      "queries db:sql:users ~",
      "writes_to cloud:s3:x ~",
      "writes_to cloud:s3:y ~",
    ]);
    expect(reasonOf(g, "kafka:b")).toMatch(/one of 2 values of t/);
  });

  it("a constant of another module, and a field set in __init__", async () => {
    const g = await scan({
      "app/names.py": src("if PROD:", '    TOPIC = "live"', "else:", '    TOPIC = "test"'),
      "app/main.py": src(
        "from kafka import KafkaProducer",
        "from app.names import TOPIC",
        "class S:",
        "    def __init__(self, flag):",
        '        self.t = "m" if flag else "n"',
        "        self.p = KafkaProducer()",
        "    def go(self):",
        "        self.p.send(self.t)",
        "        self.p.send(TOPIC)",
      ),
    });
    expect(out(g)).toEqual(["publishes kafka:live ~", "publishes kafka:m ~", "publishes kafka:n ~", "publishes kafka:test ~"]);
  });

  it("an unknown alternative stays dynamic next to the known one; straight-line reassignment has one value", async () => {
    const g = await scan(
      src("from kafka import KafkaProducer", "p = KafkaProducer()", "def f(t, flag):", "    if flag:", '        t = "known"', "    p.send(t)", "def g():", '    t = "old"', '    t = "new"', "    p.send(t)", "def h(t):", "    p.send(t)"),
    );
    expect(out(g)).toEqual(["publishes kafka:<dynamic> ?", "publishes kafka:known ~", "publishes kafka:new ~"]);
  });
});

describe("routers without a visible mount", () => {
  it("APIRouter / Blueprint are inferred with a reason, applications are exact", async () => {
    const g = await scan({
      "app/a.py": src("from fastapi import APIRouter, FastAPI", "app = FastAPI()", "lost = APIRouter()", '@app.get("/app")', "def a(): ...", '@lost.get("/lost")', "def b(): ..."),
      "app/b.py": src("from flask import Blueprint, Flask", "app = Flask(__name__)", 'bp = Blueprint("bp", __name__, url_prefix="/bp")', '@app.get("/flask")', "def a(): ...", '@bp.get("/x")', "def b(): ..."),
    });
    expect(routes(g)).toEqual(["GET:/app", "GET:/bp/x ~", "GET:/flask", "GET:/lost ~"]);
    expect(reasonOf(g, "http:GET:/lost")).toMatch(/no mount of this router is visible/);
  });
});

describe("table schemas", () => {
  it("__table_args__ dict and tuple, Table(schema=), MetaData(schema=), SQLModel; same id as SQL text", async () => {
    const g = await scan(
      src(
        "from sqlalchemy import Column, Integer, MetaData, Table, UniqueConstraint, select, text",
        "from sqlalchemy.orm import DeclarativeBase, Session",
        "from sqlmodel import SQLModel",
        "class Base(DeclarativeBase): ...",
        "class Hr(DeclarativeBase):",
        '    metadata = MetaData(schema="hr")',
        "class Inv(Base):",
        '    __tablename__ = "inv"',
        '    __table_args__ = {"schema": "sales"}',
        "class Pay(Base):",
        '    __tablename__ = "pay"',
        '    __table_args__ = (UniqueConstraint("a"), {"schema": "sales"})',
        "class Emp(Hr):",
        '    __tablename__ = "emp"',
        "class Own(Base):",
        '    __tablename__ = "own"',
        '    __table_args__ = {"schema": "dbo"}',
        "class Car(SQLModel, table=True):",
        '    __table_args__ = {"schema": "fleet"}',
        'md = MetaData(schema="ops")',
        'jobs = Table("jobs", md, Column("id", Integer))',
        'stock = Table("stock", MetaData(), Column("id", Integer), schema="wh")',
        "def f(s: Session):",
        "    s.get(Inv, 1)",
        '    s.execute(text("select 1 from sales.inv"))',
        "    s.execute(select(jobs))",
      ),
    );
    expect(out(g)).toEqual([
      "queries db:sql:fleet.car ~",
      "queries db:sql:hr.emp",
      "queries db:sql:ops.jobs",
      "queries db:sql:own",
      "queries db:sql:sales.inv",
      "queries db:sql:sales.pay",
      "queries db:sql:wh.stock",
      "reads_from db:sql:ops.jobs",
      "reads_from db:sql:sales.inv",
    ]);
  });

  it("an unknown schema keeps the table, inferred with a reason", async () => {
    const g = await scan(src("from sqlalchemy.orm import DeclarativeBase", "class Base(DeclarativeBase): ...", "class Inv(Base):", '    __tablename__ = "inv"', '    __table_args__ = {"schema": load()}'));
    expect(out(g)).toEqual(["queries db:sql:inv ~"]);
    expect(reasonOf(g, "db:sql:inv")).toMatch(/table schema not statically resolvable/);
  });

  it("Django db_table with an embedded schema, in models and migrations", async () => {
    const g = await scan({
      "shop/models.py": src("from django.db import models", "class Inv(models.Model):", "    class Meta:", "        db_table = 'sales\".\"inv'", "class Job(models.Model):", "    class Meta:", "        db_table = '\"ops\".\"job\"'"),
      "shop/migrations/0001_initial.py": src("from django.db import migrations", "class Migration(migrations.Migration):", "    operations = [migrations.CreateModel(name='Inv', fields=[], options={'db_table': 'sales\".\"inv'})]"),
    });
    expect(out(g)).toEqual(["defines db:sql:sales.inv", "queries db:sql:ops.job", "queries db:sql:sales.inv"]);
  });
});

describe("clients created and used in one expression", () => {
  it("one fact per call", async () => {
    const g = await scan(
      src(
        "import boto3, httpx, redis, requests",
        "from celery import Celery",
        "from confluent_kafka import Producer",
        "from kafka import KafkaConsumer, KafkaProducer",
        "from openai import OpenAI",
        'KafkaProducer().send("one", b"")',
        'Producer({}).produce("two")',
        'KafkaConsumer(bootstrap_servers="x").subscribe(["three"])',
        'boto3.client("s3").put_object(Bucket="b", Key="k")',
        'redis.Redis().get("k")',
        'redis.Redis().publish("ch", "m")',
        'OpenAI().chat.completions.create(model="m")',
        'requests.Session().get("http://h/sess")',
        'httpx.Client(base_url="http://h/v1").post("/c")',
        'Celery("x").send_task("job")',
        "with OpenAI() as c:",
        '    c.embeddings.create(model="m")',
        "with httpx.Client() as h:",
        '    h.get("http://h/with")',
      ),
    );
    expect(out(g)).toEqual([
      "consumes <- kafka:three",
      "http_call http:GET:/sess",
      "http_call http:GET:/with",
      "http_call http:POST:/v1/c",
      "http_call saas:openai",
      "publishes kafka:one",
      "publishes kafka:two",
      "publishes queue:celery:job",
      "publishes queue:redis:ch",
      "queries db:redis",
      "writes_to cloud:s3:b",
    ]);
    const n = (id: string) => g.edgesById[`service:svc|${id}`].locations.length;
    expect([n("http_call|saas:openai"), n("queries|db:redis"), n("publishes|kafka:one"), n("writes_to|cloud:s3:b")]).toEqual([2, 1, 1, 1]);
  });
});

describe("Flask-SQLAlchemy names and model loops", () => {
  it("snake case of the class name; abstract models have none; single-table inheritance uses the parent's", async () => {
    const g = await scan(
      src(
        "from flask_sqlalchemy import SQLAlchemy",
        "db = SQLAlchemy()",
        "class Audit(db.Model):",
        "    __abstract__ = True",
        "    id = db.Column(db.Integer, primary_key=True)",
        "class OrderItem(Audit): ...",
        "class HTTPLog(db.Model):",
        "    id = db.Column(db.Integer, primary_key=True)",
        "class BadLog(HTTPLog):",
        "    note = db.Column(db.String)",
        "def f():",
        "    db.session.add(OrderItem())",
        "    db.session.delete(BadLog())",
      ),
    );
    expect(out(g)).toEqual(["queries db:sql:http_log ~", "queries db:sql:order_item ~", "writes_to db:sql:http_log ~", "writes_to db:sql:order_item ~"]);
    expect(reasonOf(g, "queries|db:sql:order_item")).toMatch(/Flask-SQLAlchemy default table name/);
  });

  it("a loop over models, and a model chosen by a branch", async () => {
    const g = await scan(
      src(
        "from sqlalchemy import delete, select",
        "from sqlalchemy.orm import DeclarativeBase, Session",
        "class Base(DeclarativeBase): ...",
        ...["A", "B", "C", "D"].flatMap((m) => [`class ${m}(Base):`, `    __tablename__ = "${m.toLowerCase()}"`]),
        "def f(s: Session, flag):",
        "    for m in (A, B):",
        "        s.execute(delete(m))",
        "    x = C",
        "    if flag:",
        "        x = D",
        "    s.execute(select(x))",
      ),
    );
    expect(out(g).filter((e) => !e.startsWith("queries"))).toEqual(["reads_from db:sql:c ~", "reads_from db:sql:d ~", "writes_to db:sql:a", "writes_to db:sql:b"]);
  });
});

describe("HTTP methods that are not literals", () => {
  const WHY = /HTTP method not statically resolvable/;
  it("routes: ANY, inferred with a reason; \"*\" and any-method routes stay exact", async () => {
    const g = await scan({
      "app/aio.py": src(
        "from aiohttp import web",
        "app = web.Application()",
        "def setup(m):",
        '    app.router.add_route(m, "/a1", h)',
        '    app.add_routes([web.route(m, "/a2", h), web.route("*", "/a3", h), web.view("/a4", V)])',
        '    app.router.add_route("*", "/a5", h)',
        '    app.router.add_route("patch", "/a6", h)',
      ),
      "app/fast.py": src(
        "from http import HTTPMethod",
        "from fastapi import FastAPI",
        "app = FastAPI()",
        'BOTH = ["GET", "PUT"]',
        'ONE = "POST"',
        '@app.api_route("/f1", methods=load())',
        "def a(): ...",
        '@app.api_route("/f2", methods=BOTH)',
        "def b(): ...",
        '@app.api_route("/f3", methods=[ONE])',
        "def c(): ...",
        '@app.api_route("/f4", methods=[HTTPMethod.DELETE])',
        "def d(): ...",
        '@app.api_route("/f5")',
        "def e(): ...",
        "def go(m):",
        '    app.add_api_route("/f6", a, methods=["GET", m])',
      ),
      "app/fl.py": src("from flask import Flask", "app = Flask(__name__)", '@app.route("/l1", methods=METHODS)', "def a(): ...", "def go(m):", '    app.add_url_rule("/l2", view_func=a, methods=[m])', '    app.add_url_rule("/l3", view_func=a)'),
    });
    expect(routes(g)).toEqual([
      "ANY:/a1 ~", "ANY:/a2 ~", "ANY:/a3", "ANY:/a4", "ANY:/a5", "ANY:/f1 ~", "ANY:/f6 ~", "ANY:/l1 ~", "ANY:/l2 ~",
      "DELETE:/f4", "GET:/f2", "GET:/f5", "GET:/f6", "GET:/l3", "PATCH:/a6", "POST:/f3 ~", "PUT:/f2",
    ]);
    for (const p of ["/a1", "/a2", "/f1", "/f6", "/l1", "/l2"]) expect(reasonOf(g, `http:ANY:${p}|`), p).toMatch(WHY);
  });

  it("clients: requests, httpx and aiohttp request(method, url)", async () => {
    const g = await scan(
      src(
        "import aiohttp, httpx, requests",
        "async def f(m, flag, s: aiohttp.ClientSession):",
        '    requests.request(m, "http://h/r1")',
        '    requests.request(method="put", url="http://h/r2")',
        '    requests.request("GET" if flag else "HEAD", "http://h/r3")',
        '    httpx.request(m, "http://h/x1")',
        '    await s.request(m, "http://h/s1")',
      ),
    );
    expect(out(g)).toEqual(["http_call http:ANY:/r1 ~", "http_call http:ANY:/s1 ~", "http_call http:ANY:/x1 ~", "http_call http:GET:/r3 ~", "http_call http:HEAD:/r3 ~", "http_call http:PUT:/r2"]);
    for (const p of ["r1", "s1", "x1"]) expect(reasonOf(g, `ANY:/${p}`)).toMatch(WHY);
  });
});
