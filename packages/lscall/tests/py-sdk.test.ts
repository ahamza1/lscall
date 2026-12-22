import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runScan } from "../src/cli/scan.js";
import type { CallGraph } from "../src/core/types.js";
import { makeCtx } from "./helpers.js";

// Python SDK coverage: aiohttp client, SQL Server / DB2 drivers and stored procedures, STOMP, Temporal, Inngest,
// NATS, vector stores, LangChain / LiteLLM, MCP servers, analytics stores and SaaS SDKs.

async function scan(files: Record<string, string> | string): Promise<CallGraph> {
  const { dir } = makeCtx({ "pyproject.toml": `[project]\nname = "svc"\n`, ...(typeof files === "string" ? { "app/main.py": files } : files) });
  return (await runScan([dir], join(dir, ".lscall/graph.json"), dir, { langs: ["py"] })).graph;
}
const src = (...lines: string[]) => lines.join("\n") + "\n";
const RANK: Record<string, string> = { exact: "", inferred: " ~", dynamic: " ?" };
/** "<kind> <other end>" per edge of the service ("<-" incoming; " ~" inferred, " ?" dynamic). */
const out = (g: CallGraph) =>
  Object.values(g.edgesById)
    .map((e) => (e.source === "service:svc" ? `${e.kind} ${e.target}` : `${e.kind} <- ${e.source}`) + RANK[e.confidence])
    .sort();
const reasonOf = (g: CallGraph, part: string) => Object.values(g.edgesById).find((e) => e.id.includes(part))?.ambiguityReason;

describe("aiohttp client", () => {
  it("base_url, session on self, typed and untyped parameters, request(), env base; ws_connect is not HTTP", async () => {
    const g = await scan({
      ".env": "PAY=http://pay:80/v2\n",
      "app/main.py": src(
        "import os",
        "import aiohttp",
        "from aiohttp import ClientSession",
        "async def a():",
        '    async with aiohttp.ClientSession("http://users:80") as s:',
        '        async with s.get("/users") as r: pass',
        '        await s.request("PUT", "/users/1")',
        '        await s.ws_connect("/ws")',
        '    async with ClientSession() as s, s.post("http://bill/charges") as r: pass',
        "class C:",
        "    session: ClientSession | None = None",
        "    def __init__(self):",
        '        self.session = aiohttp.ClientSession(base_url=os.environ["PAY"])',
        "    async def go(self, u):",
        '        await self.session.delete("/pay")',
        "        await self.session.get(u)",
        "async def typed(s: aiohttp.ClientSession):",
        '    await s.patch("http://x/typed")',
        "async def fetch(session, path):",
        '    return await session.head("http://x/untyped")',
        "async def run():",
        "    async with ClientSession() as s: await fetch(s, 1); await s.get(load())",
        '    async with aiohttp.request("GET", "http://x/direct") as r: pass',
      ),
    });
    expect(out(g)).toEqual([
      "http_call http:ANY:<dynamic> ?",
      "http_call http:DELETE:/v2/pay ~",
      "http_call http:GET:/direct",
      "http_call http:GET:/users",
      "http_call http:GET:/v2/{u} ~",
      "http_call http:HEAD:/untyped",
      "http_call http:PATCH:/typed",
      "http_call http:POST:/charges",
      "http_call http:PUT:/users/1",
    ]);
  });

  it("get() of another object in a file using aiohttp is nothing", async () => {
    expect(out(await scan(src("import aiohttp", "from cache import Cache", "c = Cache()", 'c.get("/x")', "def f(d): d.get('/y')", "f({})")))).toEqual([]);
  });
});

describe("SQL Server, DB2 and stored procedures", () => {
  it("pyodbc / pymssql tables and procedures, no bogus table for EXEC and CALL", async () => {
    const g = await scan(
      src(
        "import pyodbc, pymssql",
        "conn = pyodbc.connect(dsn)",
        "cur = conn.cursor()",
        'cur.execute("SELECT * FROM [dbo].[Orders] WHERE id = ?", 1)',
        'cur.execute("EXEC dbo.usp_Close ?", 1)',
        'cur.execute("{CALL Archive_Orders (?)}", 1)',
        'cur.execute("{? = call Next_Id(?)}", 1)',
        "def q(name, sql):",
        '    cur.execute(f"EXEC {name}")',
        "    cur.execute(sql)",
        'with pymssql.connect("s") as c:',
        "    with c.cursor(as_dict=True) as k:",
        '        k.execute("UPDATE sales.stock SET n = 1")',
        '        k.callproc("usp_Refresh", (1,))',
      ),
    );
    expect(out(g)).toEqual([
      "queries db:sql:<dynamic> ?",
      "queries db:sql:orders",
      "queries db:sql:proc:<dynamic> ?",
      "queries db:sql:proc:archive_orders",
      "queries db:sql:proc:next_id",
      "queries db:sql:proc:usp_close",
      "queries db:sql:proc:usp_refresh",
      "queries db:sql:sales.stock",
    ]);
  });

  it("ibm_db (SQL is the second argument), aliased import, ibm_db_dbi", async () => {
    const g = await scan(
      src(
        "import ibm_db",
        "import ibm_db_dbi as db2",
        "from ibm_db import prepare as prep",
        'SQL = "SELECT * FROM inventory"',
        'conn = ibm_db.connect("dsn", "", "")',
        'ibm_db.exec_immediate(conn, "INSERT INTO app.audit VALUES (1)")',
        "stmt = ibm_db.prepare(conn, SQL)",
        'prep(conn, "DELETE FROM carts")',
        'ibm_db.exec_immediate(conn, "CALL app.rollup(1)")',
        'ibm_db.callproc(conn, "close_day", (1,))',
        "def f(q): ibm_db.exec_immediate(conn, q)",
        "c = db2.connect(dsn).cursor()",
        'c.execute("SELECT 1 FROM parts")',
        'c.callproc("reindex")',
      ),
    );
    expect(out(g)).toEqual([
      "queries db:sql:<dynamic> ?",
      "queries db:sql:app.audit",
      "queries db:sql:carts",
      "queries db:sql:inventory ~",
      "queries db:sql:parts",
      "queries db:sql:proc:app.rollup",
      "queries db:sql:proc:close_day",
      "queries db:sql:proc:reindex",
    ]);
  });

  it("psycopg / asyncpg / SQLAlchemy CALL and EXEC; sql.SQL composables; annotated cursor", async () => {
    const g = await scan(
      src(
        "import psycopg2, asyncpg",
        "from psycopg2 import sql",
        "from sqlalchemy import text",
        "cur = psycopg2.connect(d).cursor()",
        'cur.execute("CALL settle(%s)", (1,))',
        'cur.callproc("tally")',
        'cur.execute(sql.SQL("SELECT a FROM wallets"))',
        "async def a(c: asyncpg.Connection):",
        '    await c.execute("CALL sweep($1)", 1)',
        '    await c.fetch("SELECT * FROM coins")',
        "def s(session):",
        '    session.execute(text("EXEC nightly :d"))',
        '    session.execute(text("SELECT * FROM days"))',
      ),
    );
    expect(out(g)).toEqual(["queries db:sql:coins", "queries db:sql:days", "queries db:sql:proc:nightly", "queries db:sql:proc:settle", "queries db:sql:proc:sweep", "queries db:sql:proc:tally", "queries db:sql:wallets"]);
  });

  it("execute / callproc on unrelated objects is nothing", async () => {
    expect(out(await scan(src("import pyodbc", "from runner import Runner", "r = Runner()", 'r.execute("EXEC job")', 'r.callproc("x")')))).toEqual([]);
  });
});

describe("STOMP", () => {
  it("send / subscribe with /queue/ and /topic/ stripped; imported connection; dynamic", async () => {
    const g = await scan({
      "app/mq.py": src("import stomp", 'conn = stomp.Connection([("mq", 61613)])'),
      "app/main.py": src("import stomp", "from mq import conn", 'DEST = "/queue/invoices"', 'conn.send("/queue/orders", "b")', 'conn.send(body="b", destination="/topic/events")', "conn.send(DEST, 'x')", 'conn.subscribe(destination="/queue/orders?x=1", id=1)', "def f(d): conn.send(d, 'x')", "class W:", "    def __init__(self): self.c = stomp.Connection12()", "    def go(self): self.c.subscribe('/queue/work', 1)"),
    });
    expect(out(g)).toEqual(["consumes <- queue:jms:orders", "consumes <- queue:jms:work", "publishes queue:jms:<dynamic> ?", "publishes queue:jms:events", "publishes queue:jms:invoices ~", "publishes queue:jms:orders"]);
  });
  it("send of another library is nothing", async () => {
    expect(out(await scan(src("import stomp, socket", "s = socket.socket()", 's.send("/queue/x")')))).toEqual([]);
  });
});

describe("vector stores", () => {
  it("Index() / upsert() of other libraries is nothing", async () => {
    expect(out(await scan(src("import pandas as pd", "import pinecone_text", 'pd.Index("a")', "from db import Store", 'Store().upsert(collection_name="x")')))).toEqual([]);
  });
});

describe("LLM wrappers", () => {
  it("LangChain classes map to the provider's id", async () => {
    const g = await scan(src("from langchain_openai import ChatOpenAI, AzureChatOpenAI", "from langchain_anthropic import ChatAnthropic as CA", "import langchain_aws", "from langchain_google_genai import ChatGoogleGenerativeAI", "ChatOpenAI(model='x')", "llm = AzureChatOpenAI()", "CA(model='c')", "langchain_aws.ChatBedrock()", "ChatGoogleGenerativeAI()"));
    expect(out(g)).toEqual(["http_call saas:anthropic", "http_call saas:azure-openai", "http_call saas:bedrock", "http_call saas:gemini", "http_call saas:openai"]);
  });
  it("LiteLLM and init_chat_model: provider from the model string", async () => {
    const one = async (...l: string[]) => out(await scan(src("import litellm", "from litellm import completion as ask, acompletion, Router", "from langchain.chat_models import init_chat_model", ...l)));
    expect(await one('litellm.completion(model="anthropic/claude-x", messages=[])')).toEqual(["http_call saas:anthropic"]);
    expect(await one('M = "azure/gpt"', "ask(M, [])")).toEqual(["http_call saas:azure-openai ~"]);
    expect(await one('ask(model="gpt-4o")')).toEqual(["http_call saas:openai ~"]);
    expect(await one('ask(model="vertex_ai/gemini-pro")')).toEqual(["http_call cloud:vertexai"]);
    expect(await one("async def f(n): await acompletion(model=f'bedrock/{n}')")).toEqual(["http_call saas:bedrock"]);
    expect(await one('Router(model_list=[{"model_name": "a", "litellm_params": {"model": "openai/x"}}, {"model_name": "b", "litellm_params": {"model": "gemini/y"}}])')).toEqual(["http_call saas:gemini", "http_call saas:openai"]);
    expect(await one('init_chat_model("claude-x", model_provider="anthropic")')).toEqual(["http_call saas:anthropic"]);
    const g = await scan(src("import litellm", 'litellm.completion(model="groq/llama")', "def f(m): litellm.completion(model=m)"));
    expect(out(g)).toEqual(["http_call saas:<dynamic> ?"]);
    expect(reasonOf(g, "saas:<dynamic>")).toMatch(/unknown LLM provider "groq"/);
  });
  it("completion() of another module is nothing", async () => {
    expect(out(await scan(src("import litellm", "from shell import completion", 'completion(model="openai/x")')))).toEqual([]);
  });
});



describe("analytics, search and SaaS", () => {
  it("ClickHouse, Snowflake, Elasticsearch", async () => {
    const g = await scan(
      src(
        "import clickhouse_connect, snowflake.connector",
        "from clickhouse_driver import Client",
        "from elasticsearch import AsyncElasticsearch, helpers",
        "from snowflake.connector.pandas_tools import write_pandas",
        "ch = clickhouse_connect.get_client(host='c')",
        'ch.query("SELECT * FROM web.events")',
        'ch.insert("clicks", [])',
        'Client("h").execute("INSERT INTO hits VALUES", [])',
        "sf = snowflake.connector.connect(user='u')",
        'sf.cursor().execute("SELECT * FROM RAW.ORDERS")',
        'write_pandas(sf, df, "DAILY")',
        "def f(q): sf.cursor().execute(q)",
        "es = AsyncElasticsearch('http://e')",
        "async def g():",
        '    await es.search(index="Products", query={})',
        '    await es.index(index="logs", document={})',
        "    helpers.bulk(es, [])",
      ),
    );
    expect(out(g)).toEqual([
      "reads_from db:elastic:products",
      "writes_to db:elastic",
      "writes_to db:elastic:logs",
    ]);
  });

  it("SaaS SDKs", async () => {
    const cases: [string, string[]][] = [
      ["twilio", ["from twilio.rest import Client", "Client(a, b).messages.create(to='x')"]],
      ["sendgrid", ["import sendgrid", "sg = sendgrid.SendGridAPIClient(k)", "sg.client.mail.send.post(request_body={})"]],
      ["slack", ["from slack_sdk.web.async_client import AsyncWebClient", "c = AsyncWebClient(token=t)", "async def f(): await c.chat_postMessage(channel='x')"]],
      ["github", ["from github import Github, Auth", "repo = Github(auth=Auth.Token(t)).get_repo('o/r')", "repo.create_issue(title='x')"]],
      ["entra", ["from azure.identity.aio import DefaultAzureCredential", "DefaultAzureCredential()"]],
      ["entra", ["import msal", "a = msal.ConfidentialClientApplication('i')", "a.acquire_token_for_client(scopes=[])"]],
    ];
    for (const [vendor, code] of cases) expect(out(await scan(src(...code))), vendor).toEqual([`http_call saas:${vendor}`]);
  });

  it("same method names on unrelated objects emit nothing", async () => {
    expect(out(await scan(src("from lib import Client, Emails, Hub", "c = Client()", 'c.messages.create(to="x")', "Emails.send({})", "c.capture('a')", "c.variation('f')", 'c.chat_postMessage(channel="x")', 'c.search(index="x")', 'c.insert("t", [])', "Hub().get_repo('x')")))).toEqual([]);
  });
});

describe("clients and constants from other modules", () => {
  it("an imported client, an annotated parameter and an imported constant work with the rule packs", async () => {
    const g = await scan({
      "app/clients.py": src("import boto3, redis", 's3 = boto3.client("s3")', "cache = redis.Redis()"),
      "app/names.py": src('BUCKET = "receipts"'),
      "app/main.py": src("import redis", "from clients import s3", "from names import BUCKET", 's3.put_object(Bucket=BUCKET, Key="k")', "def f(r: redis.Redis): r.get('k')"),
    });
    expect(out(g)).toEqual(["queries db:redis", "writes_to cloud:s3:receipts ~"]);
  });

  it("clients made by factory functions, methods, annotations and contextlib.closing", async () => {
    const g = await scan({
      "app/db.py": src("import pyodbc, nats", "def get_conn():", "    return pyodbc.connect('d')", "def pool() -> pyodbc.Connection: ...", "class Bus:", "    async def client(self): return await nats.connect('n')", "    async def go(self):", "        nc = await self.client()", '        await nc.publish("made", b"")'),
      "app/main.py": src("import pyodbc", "from contextlib import closing", "from db import get_conn, pool", "cur = get_conn().cursor()", 'cur.execute("SELECT 1 FROM a")', 'get_conn().cursor().execute("SELECT 1 FROM b")', "with pool() as c:", '    c.execute("SELECT 1 FROM c")', "with closing(pyodbc.connect('x')) as d, d.cursor() as k:", '    k.execute("SELECT 1 FROM d")', "def unknown(): return object()", 'unknown().execute("SELECT 1 FROM e")'),
    });
    expect(out(g)).toEqual(["queries db:sql:a", "queries db:sql:b", "queries db:sql:c", "queries db:sql:d"]);
  });
});

describe("argument positions and current major versions of the SDKs", () => {
  it("litellm text_completion(prompt, model): the prompt is not the model", async () => {
    const g = await scan(src("import litellm", 'litellm.text_completion("claude is great", "openai/gpt-3.5-turbo-instruct")', 'litellm.atext_completion(prompt="x", model="gemini/gemini-pro")'));
    expect(out(g)).toEqual(["http_call saas:gemini", "http_call saas:openai"]);
  });

});
