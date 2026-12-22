import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runScan } from "../src/cli/scan.js";
import type { CallGraph } from "../src/core/types.js";
import { makeCtx } from "./helpers.js";

// Python: one id per Celery task, SQL that used to be dropped, LLM base URLs, EventBridge buses,
// flask_restful, i18n_patterns and the limit on nested router mounts.

async function scan(files: Record<string, string> | string): Promise<CallGraph> {
  const { dir } = makeCtx({ "pyproject.toml": `[project]\nname = "svc"\n`, ...(typeof files === "string" ? { "a.py": files } : files) });
  return (await runScan([dir], join(dir, ".lscall/graph.json"), dir, { langs: ["py"] })).graph;
}
const src = (...lines: string[]) => lines.join("\n") + "\n";
const RANK: Record<string, string> = { exact: "", inferred: " ~", dynamic: " ?" };
/** "<kind> <other end>" per edge of the service ("<-" incoming; " ~" inferred, " ?" dynamic). */
const out = (g: CallGraph) =>
  Object.values(g.edgesById)
    .map((e) => (e.source === "service:svc" ? `${e.kind} ${e.target}` : `${e.kind} <- ${e.source}`) + RANK[e.confidence])
    .sort();
const reasonOf = (g: CallGraph, part: string) => Object.values(g.edgesById).find((e) => e.id.includes(part))?.ambiguityReason ?? "";

describe("Celery task ids", () => {
  const TASKS = src("from celery import Celery, shared_task", 'app = Celery("w")', "@shared_task", "def add(a): ...", "@app.task", "def sub(a): ...", '@app.task(name="bill.charge")', "def charge(a): ...");

  it("send_task meets the task by its full default name", async () => {
    const g = await scan({ "a.py": src("from celery import Celery, shared_task", 'app = Celery("w")', "@shared_task", "def add(a): ...", 'app.send_task("a.add")') });
    expect(out(g)).toEqual(["consumes <- queue:celery:add", "publishes queue:celery:add"]);
  });

  it("current_app, a task of another file, explicit names and unknown tasks", async () => {
    const g = await scan({
      "w/__init__.py": "",
      "w/tasks.py": TASKS,
      "w/call.py": src("import celery", "from celery import current_app", 'current_app.send_task("w.tasks.add")', 'celery.current_app.send_task("w.tasks.sub")', 'current_app.send_task("bill.charge")', 'current_app.send_task("other.jobs.run")', "def f(n): current_app.send_task(n)"),
    });
    expect(out(g)).toEqual([
      "consumes <- queue:celery:add",
      "consumes <- queue:celery:bill.charge",
      "consumes <- queue:celery:sub",
      "publishes queue:celery:<dynamic> ?",
      "publishes queue:celery:add",
      "publishes queue:celery:bill.charge",
      "publishes queue:celery:run ~",
      "publishes queue:celery:sub",
    ]);
    expect(reasonOf(g, "publishes|queue:celery:run")).toContain("other.jobs.run");
  });

  it("delay() on an imported task uses its explicit name; also through the module", async () => {
    const g = await scan({ "w/tasks.py": TASKS, "w/call.py": src("from w.tasks import charge", "from w import tasks", "charge.delay(1)", "tasks.sub.apply_async()", "tasks.helper.delay()") });
    expect(out(g).filter((e) => e.startsWith("publishes"))).toEqual(["publishes queue:celery:bill.charge", "publishes queue:celery:sub"]);
  });
});

describe("SQL text", () => {
  it("Django connection.cursor()", async () => {
    const g = await scan(src("from django.db import connection, connections", "with connection.cursor() as cu: cu.execute('SELECT * FROM dj_raw')", "c2 = connection.cursor(); c2.execute('SELECT * FROM dj2')", "with connections['x'].cursor() as c3: c3.execute('UPDATE dj3 SET a=1')", "c2.execute('CALL settle(1)')"));
    expect(out(g)).toEqual(["queries db:sql:dj2", "queries db:sql:dj3", "queries db:sql:dj_raw", "queries db:sql:proc:settle"]);
  });

  it("text extended with +=", async () => {
    const run = (...l: string[]) => scan(src("import psycopg2", "cur = psycopg2.connect('').cursor()", "def f(name, x):", ...l.map((s) => `    ${s}`))).then(out);
    expect(await run("w = 'SELECT * FROM '", "w += name", "cur.execute(w)")).toEqual(["queries db:sql:<dynamic> ?"]);
    expect(await run("w = 'SELECT * FROM '", "w += 'orders'", "w += ' WHERE a = 1'", "cur.execute(w)")).toEqual(["queries db:sql:orders ~"]);
    expect(await run("w = 'SELECT * FROM aug'", "if x: w += ' WHERE a = ' + name", "w += ' LIMIT 1'", "cur.execute(w)")).toEqual(["queries db:sql:aug ~"]);
    expect(await run("w = 'SELECT * FROM '", "if x: w += 'a'", "else: w += 'b'", "cur.execute(w)")).toEqual(["queries db:sql:a ~", "queries db:sql:b ~"]);
    // the use comes first
    expect(await run("w = 'SELECT * FROM t1'", "cur.execute(w)", "w += name")).toEqual(["queries db:sql:t1 ~"]);
    expect(await run("w = 'SELECT * FROM t1'", ...Array.from({ length: 60 }, () => "w += ' AND 1 = 1'"), "cur.execute(w)")).toEqual(["queries db:sql:t1 ~"]);
  });

  it("connection parameters typed with psycopg2's lower-case classes", async () => {
    const g = await scan(src("import psycopg2", "from psycopg2.extensions import cursor as Cur", "class Repo:", "    def __init__(self, conn: psycopg2.extensions.connection): self.c = conn.cursor()", "    def a(self): self.c.execute('SELECT * FROM inj')", "def f(c: Cur): c.execute('SELECT * FROM inj2')"));
    expect(out(g)).toEqual(["queries db:sql:inj", "queries db:sql:inj2"]);
  });

  it("execute_values / execute_batch and pandas.read_sql*", async () => {
    const g = await scan(
      src(
        "import pandas as pd",
        "from psycopg2 import extras",
        "from psycopg2.extras import execute_values",
        "from sqlalchemy import select, Table, MetaData",
        "t = Table('core', MetaData())",
        "def g(cur, e, q):",
        "    execute_values(cur, 'INSERT INTO ev VALUES %s', [])",
        "    extras.execute_batch(cur, sql='UPDATE eb SET a = 1', argslist=[])",
        "    pd.read_sql('SELECT * FROM pdq', e)",
        "    pd.read_sql_query(sql='SELECT * FROM pdk', con=e)",
        "    pd.read_sql('pdt', e)",
        "    pd.read_sql_table('pdt2', e)",
        "    pd.read_sql(select(t), e)",
        "    pd.read_csv('SELECT * FROM no')",
      ),
    );
    expect(out(g).filter((e) => !e.includes("core"))).toEqual(["queries db:sql:eb", "queries db:sql:ev", "reads_from db:sql:pdk", "reads_from db:sql:pdq", "reads_from db:sql:pdt", "reads_from db:sql:pdt2"]);
    expect(out(await scan(src("import pandas as pd", "def f(q, e): pd.read_sql(q, e)")))).toEqual(["reads_from db:sql:<dynamic> ?"]);
  });

  it("a peewee model is not a Django model", async () => {
    const PEEWEE = ["class Z(Model):", "    class Meta: table_name = 'zz'"];
    expect(out(await scan(src("from django.db import connection", "from peewee import Model", ...PEEWEE)))).toEqual([]);
    expect(out(await scan(src("from django.db import connection", "from peewee import *", ...PEEWEE)))).toEqual([]);
    expect(out(await scan({ "shop/models.py": src("from django.db.models import (", "    CharField,", "    Model,", ")", "class Z(Model): ...") }))).toEqual(["queries db:sql:shop_z ~"]);
  });
});

describe("LiteLLM and LangChain with a base URL (SDK clients: llm-endpoint-parity.test.ts)", () => {
  it("a known host wins, else the vendor of the class or model prefix is inferred", async () => {
    const one = async (...l: string[]) => out(await scan(src("import litellm", "import openai", "from litellm import Router", "from langchain_openai import ChatOpenAI, OpenAIEmbeddings, AzureChatOpenAI", "from langchain_anthropic import ChatAnthropic", "from langchain.chat_models import init_chat_model", ...l)));
    const LOCAL = ["http_call saas:openai ~"];
    expect(await one('OpenAIEmbeddings(openai_api_base="http://llm:80/v1")')).toEqual(LOCAL);
    expect(await one("ChatOpenAI(base_url=None)")).toEqual(["http_call saas:openai"]);
    expect(await one('AzureChatOpenAI(azure_endpoint="http://gw/x")')).toEqual(["http_call saas:azure-openai ~"]);
    expect(await one("def f(u): AzureChatOpenAI(azure_endpoint=u)")).toEqual(["http_call saas:azure-openai"]);
    expect(await one('litellm.completion(model="openai/m", api_base="http://llm:80/v1")')).toEqual(LOCAL);
    expect(await one('litellm.completion(model="openai/m", api_base="https://api.anthropic.com/v1")')).toEqual(["http_call saas:anthropic"]);
    expect(await one('litellm.completion(model="openai/m", api_base="https://europe-west1-aiplatform.googleapis.com/v1")')).toEqual(["http_call cloud:vertexai"]);
    expect(await one("def f(u): litellm.completion(model='azure/m', api_base=u)")).toEqual(["http_call saas:azure-openai"]);
    expect(await one('litellm.completion(model="anthropic/m", api_base="https://proxy/a")')).toEqual(["http_call saas:anthropic ~"]);
    expect(await one('Router(model_list=[{"litellm_params": {"model": "openai/m", "api_base": "http://llm:80/v1"}}])')).toEqual(LOCAL);
    expect(await one('init_chat_model("openai:m", base_url="http://llm:80/v1")')).toEqual(LOCAL);
    expect(await one('litellm.api_base = "http://llm/v1"', 'litellm.completion(model="openai/m")')).toEqual(LOCAL);
    expect(await one('openai.base_url = "http://llm/v1"', "openai.chat.completions.create()")).toEqual(LOCAL);
  });
});

describe("EventBridge", () => {
  it("reads EventBusName of every entry", async () => {
    const one = async (...l: string[]) => out(await scan(src("import boto3", 'ev = boto3.client("events")', ...l)));
    expect(await one('ev.put_events(Entries=[{"EventBusName": "bus", "Source": "s"}])')).toEqual(["publishes queue:eventbridge:bus"]);
    expect(await one('ev.put_events(Entries=[{"EventBusName": "arn:aws:events:eu-west-1:1:event-bus/b1"}, {"EventBusName": "b2"}, {"Source": "s"}])')).toEqual(["publishes queue:eventbridge:b1", "publishes queue:eventbridge:b2", "publishes queue:eventbridge:default"]);
    expect(await one('e = {"EventBusName": "bus"}', "ev.put_events(Entries=[e])")).toEqual(["publishes queue:eventbridge:bus"]);
    expect(await one("def f(b): ev.put_events(Entries=[{'EventBusName': b}])")).toEqual(["publishes queue:eventbridge:<dynamic> ?"]);
    expect(await one("def f(es): ev.put_events(Entries=es)")).toEqual(["publishes queue:eventbridge:<dynamic> ?"]);
  });
});

describe("routes", () => {
  const routes = (g: CallGraph) => out(g).filter((e) => e.includes("http:")).map((e) => e.replace(/^.*http:/, ""));

  it("flask_restful add_resource", async () => {
    const g = await scan(
      src(
        "from flask import Flask, Blueprint",
        "from flask_restful import Api, Resource",
        "app = Flask(__name__)",
        'bp = Blueprint("b", __name__, url_prefix="/bp")',
        "app.register_blueprint(bp)",
        'api = Api(app, prefix="/v1")',
        "inner = Api(bp)",
        "late = Api()",
        "class Base(Resource):",
        "    def get(self, id=None): ...",
        "class R(Base):",
        "    def post(self): ...",
        "    def helper(self): ...",
        'api.add_resource(R, "/r", "/r/<id>", endpoint="r")',
        'inner.add_resource(Base, "/i")',
        'late.add_resource(Base, "/l")',
        'api.add_resource(imported(), "/u")',
      ),
    );
    expect(routes(g)).toEqual(["ANY:/v1/u ~", "GET:/bp/i", "GET:/l ~", "GET:/v1/r", "GET:/v1/r/{id}", "POST:/v1/r", "POST:/v1/r/{id}"]);
  });

  it("i18n_patterns puts a language segment in front", async () => {
    const urls = (extra = "") => src("from django.urls import path, include", "from django.conf.urls.i18n import i18n_patterns", 'urlpatterns = [path("p/", h)]', `urlpatterns += i18n_patterns(path("i18n/", h), path("s/", include("shop.urls"))${extra})`);
    const g = await scan({ "proj/urls.py": urls(), "shop/urls.py": src("from django.urls import path", 'urlpatterns = [path("x/", h)]') });
    expect(routes(g)).toEqual(["ANY:/p", "ANY:/{language}/i18n ~", "ANY:/{language}/s/x ~"]);
    expect(reasonOf(g, "/i18n")).toContain("i18n_patterns");
    expect(routes(await scan({ "proj/urls.py": urls(", prefix_default_language=False") }))).toEqual(["ANY:/i18n ~", "ANY:/p", "ANY:/{language}/i18n ~"].sort());
  });

  it("blueprints nested 24 levels deep, each registered twice: capped and reported", async () => {
    const N = 24;
    const lines = ["from flask import Flask, Blueprint", "app = Flask('')"];
    for (let i = 0; i <= N; i++) lines.push(`b${i} = Blueprint('b', '', url_prefix='/b${i}')`);
    for (let i = 0; i < N; i++) lines.push(`b${i}.register_blueprint(b${i + 1}, url_prefix='/p')`, `b${i}.register_blueprint(b${i + 1}, url_prefix='/q')`);
    lines.push("app.register_blueprint(b0)", "@b24.route('/x')", "def x(): ...", "@b3.route('/y')", "def y(): ...");
    const started = Date.now();
    const g = await scan(src(...lines));
    expect(Date.now() - started).toBeLessThan(5000);
    const ys = routes(g).filter((r) => r.endsWith("/y"));
    expect(ys).toHaveLength(8);
    expect(routes(g).filter((r) => r.endsWith("/x"))).toHaveLength(64);
    expect(g.meta.coverage.unresolvedCount).toBe(1); // the prefixes above the limit
  });
});

describe("evaluation", () => {
  it("names that depend on each other in circles are followed once", async () => {
    const N = 40; // 6 s when every path is followed, 0.3 s otherwise
    const all = Array.from({ length: N }, (_, i) => i);
    const files = Object.fromEntries(
      all.map((i) => [`m${i}.py`, src(...all.filter((j) => j !== i).map((j) => `from m${j} import v${j}`), `v${i} = ${all.filter((j) => j !== i).map((j) => `v${j}`).join(" or ")}`)]),
    );
    const started = Date.now();
    const g = await scan({ ...files, "a.py": src("import boto3", "from m1 import v1", 's3 = v1 or boto3.client("s3")', 's3.put_object(Bucket="b")', 'boto3.client("s3").get_object(Bucket="c")') });
    expect(Date.now() - started).toBeLessThan(3000);
    expect(out(g)).toContain("reads_from cloud:s3:c");
  });
});
