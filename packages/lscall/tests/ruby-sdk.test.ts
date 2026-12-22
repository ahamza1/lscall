import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runScan } from "../src/cli/scan.js";
import type { CallGraph } from "../src/core/types.js";
import { makeCtx } from "./helpers.js";
import { hasRuby } from "./optional-grammars.js";

async function scan(files: Record<string, string> | string): Promise<CallGraph> {
  const { dir } = makeCtx({ "svc/Gemfile": "source 'https://rubygems.org'\n", ...Object.fromEntries(Object.entries(typeof files === "string" ? { "app.rb": files } : files).map(([k, v]) => [`svc/${k}`, v])) });
  return (await runScan([dir], join(dir, ".lscall/graph.json"), dir, { langs: ["rb"] })).graph;
}
const src = (...lines: string[]) => lines.join("\n") + "\n";
const RANK: Record<string, string> = { exact: "", inferred: " ~", dynamic: " ?" };
const out = (g: CallGraph) =>
  Object.values(g.edgesById)
    .map((e) => (e.source === "service:svc" ? `${e.kind} ${e.target}` : `${e.kind} <- ${e.source}`) + RANK[e.confidence])
    .sort();

describe.skipIf(!hasRuby)("SQL", () => {
  it("ActiveRecord connections: base, model, local, pool block, heredoc, procedures, constants, unknown", async () => {
    const g = await scan({
      "app/models/order.rb": src("class Order < ApplicationRecord", "  self.table_name = 'orders'", "  def self.purge", "    connection.execute('DELETE FROM order_logs')", "    self.connection.exec_query(Queries::LATE)", "  end", "end"),
      "lib/queries.rb": src("module Queries", "  LATE = 'SELECT * FROM late_orders'", "end"),
      "lib/report.rb": src(
        "class Report",
        "  def run(sql)",
        "    ActiveRecord::Base.connection.execute('EXEC dbo.usp_Refresh @id = 1')",
        "    conn = ActiveRecord::Base.connection",
        "    conn.select_all(<<~SQL.squish)",
        "      SELECT id",
        "      FROM [dbo].[Customers]",
        "    SQL",
        "    conn.execute(sql)",
        "    Order.connection.exec_update('UPDATE stock SET n = 1')",
        "    Order.execute_procedure('dbo.close_month', 2024)",
        "    ActiveRecord::Base.connection_pool.with_connection { |c| c.execute('{call archive(1)}') }",
        "  end",
        "end",
      ),
    });
    expect(out(g)).toEqual([
      "queries db:sql:<dynamic> ?",
      "queries db:sql:orders",
      "queries db:sql:proc:archive",
      "queries db:sql:proc:close_month",
      "queries db:sql:proc:usp_refresh",
      "reads_from db:sql:customers",
      "reads_from db:sql:late_orders ~",
      "writes_to db:sql:order_logs",
      "writes_to db:sql:stock",
    ]);
  });

  it("tiny_tds and ibm_db", async () => {
    const g = await scan(
      src(
        "class Repo",
        "  attr_reader :db",
        "  def initialize; @db = TinyTds::Client.new(username: 'sa'); end",
        "  def all; db.execute('SELECT * FROM Invoices').each { }; end",
        "  def add; client.execute('INSERT INTO audit VALUES (1)').do; client.execute('EXEC top_up 1'); end",
        "  def client; @client ||= TinyTds::Client.new(host: 'h'); end",
        "end",
        "conn = IBM_DB.connect(dsn, '', '')",
        "stmt = IBM_DB.exec(conn, 'SELECT * FROM STAFF')",
        "IBM_DB.prepare(conn, 'UPDATE staff SET a = ?')",
        "IBM_DB.exec(conn, 'CALL raise_pay(1)')",
        "IBM_DB.exec(conn, params[:q])",
      ),
    );
    expect(out(g)).toEqual(["queries db:sql:<dynamic> ?", "queries db:sql:proc:raise_pay", "queries db:sql:proc:top_up", "reads_from db:sql:invoices", "reads_from db:sql:staff", "writes_to db:sql:audit", "writes_to db:sql:staff"]);
  });
});

describe.skipIf(!hasRuby)("messaging", () => {
  it("NATS, STOMP, EventBridge", async () => {
    const g = await scan(
      src(
        "SUBJ = 'orders.paid'",
        "nc = NATS.connect('nats://n')",
        "nc.publish('orders.created', 'x'); nc.request(SUBJ, 'x'); nc.subscribe('jobs.*') { |m| }",
        "js = nc.jetstream",
        "js.publish(\"evt.#{id}\", 'x'); js.pull_subscribe('audit', 'dur')",
        "NATS.start { |n| n.publish('started', '1') }",
        "client = Stomp::Client.new('u', 'p', 'h', 61613)",
        "client.publish('/queue/orders', 'x'); client.subscribe('/topic/news') { |m| }; client.publish(dest, 'x')",
        "eb = Aws::EventBridge::Client.new",
        "eb.put_events(entries: [{ source: 's', event_bus_name: 'arn:aws:events:us-east-1:1:event-bus/main' }, { source: 't' }])",
        "eb.put_events(entries: rows)",
      ),
    );
    expect(out(g)).toEqual([
      "consumes <- queue:jms:news",
      "publishes queue:eventbridge:<dynamic> ?",
      "publishes queue:eventbridge:default",
      "publishes queue:eventbridge:main",
      "publishes queue:jms:<dynamic> ?",
      "publishes queue:jms:orders",
    ]);
  });

  it("Bunny default exchange spellings and channel calls; Karafka producers", async () => {
    const g = await scan({
      "a.rb": src("ch = Bunny.new.start.create_channel", "x = ch.exchange('')", "x.publish('m', routing_key: 'mails')", "ch.direct('').publish('m', routing_key: 'sms')", "ch.basic_publish('m', 'events', 'k')", "ch.basic_publish('m', '', 'plain')", "ch.basic_consume('inbox', 'tag') { }"),
      "b.rb": src("class C < ApplicationConsumer", "  def consume; producer.produce_async(topic: 'out', payload: 'x'); Karafka.producer.produce_many_sync([{ topic: 'bulk', payload: 'x' }]); end", "end", "class D; def x; producer.produce_async(topic: 'no'); end; end"),
    });
    expect(out(g)).toEqual(["consumes <- queue:rabbitmq:inbox", "publishes kafka:bulk", "publishes kafka:out", "publishes queue:rabbitmq:events", "publishes queue:rabbitmq:mails", "publishes queue:rabbitmq:plain", "publishes queue:rabbitmq:sms"]);
  });

});

describe.skipIf(!hasRuby)("stores and SaaS", () => {
  it("Elasticsearch, ClickHouse, Snowflake, Pinecone, Qdrant, Weaviate", async () => {
    const g = await scan(
      src(
        "es = Elasticsearch::Client.new(url: 'u')",
        "es.search(index: 'Tweets', body: {}); es.index(index: 'users', body: {}); es.bulk(body: []); es.search(index: idx)",
        "ClickHouse.connection.select_all('SELECT * FROM visits'); ClickHouse.connection.insert('hits', columns: %i[a]) { }; ClickHouse.connection.execute('INSERT INTO raw SELECT 1')",
        "sf = RubySnowflake::Client.from_env",
        "sf.query('SELECT * FROM Facts'); sf.query('INSERT INTO facts2 VALUES (1)')",
        "pc = Pinecone::Client.new; ix = pc.index('Docs'); ix.query(vector: v); pc.index('other').upsert(vectors: v); pc.index(host: h).fetch(ids: [])",
        "qd = Qdrant::Client.new(url: 'u'); qd.points.search(collection_name: 'faq', vector: v, limit: 1); qd.points.upsert(collection_name: 'faq', points: p)",
        "wv = Weaviate::Client.new(url: 'u'); wv.objects.create(class_name: 'Article', properties: {}); wv.query.get(class_name: 'Article', fields: 'x')",
      ),
    );
    expect(out(g)).toEqual([
      "reads_from db:elastic:<dynamic> ?",
      "reads_from db:elastic:tweets",
      "writes_to db:elastic",
      "writes_to db:elastic:users",
    ]);
  });

  it("SendGrid, Slack, Octokit, Bedrock", async () => {
    const one = async (...l: string[]) => out(await scan(src(...l)));
    expect(await one("sg = SendGrid::API.new(api_key: 'k')", "sg.client.mail._('send').post(request_body: m)")).toEqual(["http_call saas:sendgrid"]);
    expect(await one("class N", "  def initialize(slack: Slack::Web::Client.new); @slack = slack; end", "  def go; @slack.chat_postMessage(channel: '#a', text: 't'); end", "end")).toEqual(["http_call saas:slack"]);
    expect(await one("Slack::Notifier.new('https://hooks').ping('hi')")).toEqual(["http_call saas:slack"]);
    expect(await one("gh = Octokit::Client.new(access_token: 't')", "gh.create_issue('o/r', 't')")).toEqual(["http_call saas:github"]);
    expect(await one("b = Aws::BedrockRuntime::Client.new", "b.converse(model_id: 'm', messages: [])")).toEqual(["http_call saas:bedrock"]);
  });

  it("the same method names elsewhere, and clients that are only built or configured, emit nothing", async () => {
    const g = await scan(
      src(
        "c = MyLib::Client.new",
        "c.execute('SELECT * FROM t'); c.publish('/queue/x', 1); c.search(index: 'x'); c.put_events(entries: []); c.start_workflow(Foo, 1); c.chat_postMessage(text: 'x'); c.index('x').query(1); c.capture(event: 'e')",
        "connection.execute('SELECT * FROM t')",
        "def client; MyLib::Client.new; end",
        "client.execute('DELETE FROM t')",
        "Octokit.configure { |x| x.per_page = 1 }",
        "gh = Octokit::Client.new; gh.auto_paginate = true",
        "NATS.connect; Stomp::Client.new; TinyTds::Client.new; Slack.configure { |x| }; Slack::Web::Client.new",
        "nc = NATS.connect; nc.flush; nc.close",
      ),
    );
    expect(out(g)).toEqual([]);
  });
});

describe.skipIf(!hasRuby)("SQL written by hand on a model", () => {
  const model = "class Order < ApplicationRecord\n  self.table_name = 'legacy_orders'\nend\nclass Line < ApplicationRecord; end\n";
  it("find_by_sql and count_by_sql use the table of the SQL text, not the model's", async () => {
    const g = await scan({
      "app/models/order.rb": model,
      "lib/q.rb": src(
        "module Q; LATE = 'SELECT * FROM late'; end",
        "class Report",
        "  def run(sql, id)",
        '    Order.find_by_sql("SELECT * FROM fbs")',
        '    Order.count_by_sql("SELECT COUNT(*) FROM cbs")',
        '    Order.find_by_sql(["SELECT * FROM binds WHERE id = ?", id])',
        "    q = ['SELECT * FROM local_binds WHERE id = ?', id]",
        "    Order.find_by_sql(q)",
        "    Order.find_by_sql(Q::LATE)",
        "    Order.find_by_sql(Order.sanitize_sql_array(['SELECT * FROM clean WHERE id = ?', id]))",
        "    Order.find_by_sql('EXEC dbo.usp_Late @id = 1')",
        "    Order.where(a: 1).find_by_sql('SELECT * FROM scoped')",
        "  end",
        "end",
      ),
    });
    expect(out(g)).toEqual(
      ["queries db:sql:legacy_orders", "queries db:sql:lines ~", "queries db:sql:proc:usp_late", "reads_from db:sql:binds", "reads_from db:sql:cbs", "reads_from db:sql:clean", "reads_from db:sql:fbs", "reads_from db:sql:late ~", "reads_from db:sql:local_binds ~", "reads_from db:sql:scoped"].sort(),
    );
  });

  it("inside the model, and SQL that is not known", async () => {
    const g = await scan({
      "app/models/order.rb": src("class Order < ApplicationRecord", "  def self.a; find_by_sql('SELECT * FROM inner_a'); end", "  def b; self.class.find_by_sql('SELECT * FROM inner_b'); end", "  scope :c, -> { from('inner_c') }", "end"),
      "lib/x.rb": "def x(sql); Order.find_by_sql(sql); end\n",
    });
    expect(out(g)).toEqual(["queries db:sql:<dynamic> ?", "queries db:sql:orders ~", "reads_from db:sql:inner_a", "reads_from db:sql:inner_b", "reads_from db:sql:inner_c"]);
  });

  it("from(..) replaces the model's table for reads; a relation is read where it is written", async () => {
    const g = await scan({
      "app/models/order.rb": model,
      "lib/x.rb": src(
        "def x(t, flag)",
        '  Order.from("other_t").to_a',
        '  Order.where(a: 1).select(:id).from("chained c").limit(2)',
        '  Order.unscoped.from("(SELECT * FROM nested) AS orders").count',
        "  Order.from(Line.where(a: 1), :orders)",
        "  Order.from(t)",
        '  Order.from("(#{t}) AS orders")',
        "end",
      ),
    });
    expect(out(g)).toEqual(["queries db:sql:<dynamic> ?", "queries db:sql:legacy_orders", "queries db:sql:lines ~", "reads_from db:sql:<dynamic> ?", "reads_from db:sql:chained", "reads_from db:sql:lines ~", "reads_from db:sql:nested", "reads_from db:sql:other_t"]);
  });

  it("not SQL: other classes, Array#from, mail headers; a table chosen by a branch", async () => {
    const g = await scan({
      "app/models/order.rb": "class Order < ApplicationRecord; end\nclass Plain; end\n",
      "lib/x.rb": src("def x(flag)", "  Plain.find_by_sql('SELECT * FROM no1')", "  Plain.from('no2')", "  Order.all.to_a.from(2)", "  mail.from('no3')", "  t = flag ? 'ta' : 'tb'", "  Order.from(t)", "end"),
    });
    expect(out(g)).toEqual(["queries db:sql:orders ~", "reads_from db:sql:orders ~", "reads_from db:sql:ta ~", "reads_from db:sql:tb ~"]);
  });

  it("connection of a model: select_all, execute, exec_query", async () => {
    const g = await scan({
      "app/models/order.rb": "class Order < ApplicationRecord; end\n",
      "lib/x.rb": src("def x(sql, id)", "  Order.connection.select_all('SELECT * FROM c1')", "  Order.connection.execute('DELETE FROM c2')", "  Order.connection.exec_query('CALL c3(1)')", "  Order.connection.select_all(Order.sanitize_sql_array(['SELECT * FROM c4 WHERE id = ?', id]))", "  Order.connection.select_rows(sql)", "end"),
    });
    expect(out(g)).toEqual(["queries db:sql:<dynamic> ?", "queries db:sql:orders ~", "queries db:sql:proc:c3", "reads_from db:sql:c1", "reads_from db:sql:c4", "writes_to db:sql:c2"]);
  });

  it("Sequel: SQL text, datasets, DB constant of another file", async () => {
    const g = await scan({
      "config/db.rb": "require 'sequel'\nDB = Sequel.connect(ENV['DATABASE_URL'])\n",
      "lib/x.rb": src(
        "def x(sql, t)",
        '  DB["SELECT * FROM s1 WHERE id = ?", 1].all',
        "  DB.fetch('SELECT * FROM s2') { |r| r }",
        "  DB.run('CALL s3(1)')",
        "  DB[:s4].where(id: 1).first",
        "  DB[:s5].insert(a: 1)",
        "  DB[Sequel[:sales][:s6]].where(id: 1).update(a: 2)",
        "  DB[sql].all",
        "  row = DB[:s7].first",
        "  row.delete(:a)",
        "  row[:s8]",
        "  DB[:s9].first.delete(:a)",
        "end",
      ),
      "lib/y.rb": src("class Y", "  def initialize; @db = Sequel.sqlite('x'); end", "  def orders; @orders ||= @db[:y1]; end", "  def a; orders.multi_insert([]); end", "  def b; opts['SELECT * FROM no1']; CACHE[:no2].delete(1); end", "end"),
    });
    expect(out(g)).toEqual(["queries db:sql:<dynamic> ?", "queries db:sql:proc:s3", "reads_from db:sql:s1", "reads_from db:sql:s2", "reads_from db:sql:s4", "reads_from db:sql:s6", "reads_from db:sql:s7", "reads_from db:sql:s9", "writes_to db:sql:s5", "writes_to db:sql:s6", "writes_to db:sql:y1"]);
  });

  it("the block parameter of Sequel.connect is the database", async () => {
    const g = await scan("Sequel.connect('x') { |db| db[:blk].all; db['SELECT * FROM blk_sql'].all }\n");
    expect(out(g)).toEqual(["reads_from db:sql:blk", "reads_from db:sql:blk_sql"]);
  });

  it("a DB constant that is not Sequel is not used", async () => {
    const g = await scan({ "a.rb": "DB = Hash.new\n", "b.rb": "DB['SELECT * FROM no']\nDB[:no].where(a: 1)\n" });
    expect(out(g)).toEqual([]);
  });
});

describe.skipIf(!hasRuby)("mongo, nats-pure, google-cloud-pubsub", () => {
  it("mongo: element references, database, held collections, constants, unknown names", async () => {
    const g = await scan(
      src(
        "require 'mongo'",
        "NAME = 'consts'",
        "class Repo",
        "  attr_reader :client",
        "  def initialize; @client = Mongo::Client.new(['h:1'], database: 'd'); @users = @client[:Users]; end",
        "  def a; @users.find(a: 1).first; @users.insert_one({}); end",
        "  def b; client['orders'].find(a: 1).delete_many; end",
        "  def c; client.database.collection(:logs).aggregate([]); client.use('x')[:used].count_documents; end",
        "  def d(n); client[NAME].update_one({}, {}); client[n].find; end",
        "  def items; @items ||= client.database[:items]; end",
        "  def e; items.bulk_write([]); end",
        "end",
        "Mongo::Client.new([])[:inline].find",
      ),
    );
    expect(out(g)).toEqual([
      "reads_from db:mongo:<dynamic> ?",
      "reads_from db:mongo:inline",
      "reads_from db:mongo:logs",
      "reads_from db:mongo:orders",
      "reads_from db:mongo:used",
      "reads_from db:mongo:users",
      "writes_to db:mongo:consts ~",
      "writes_to db:mongo:items",
      "writes_to db:mongo:orders",
      "writes_to db:mongo:users",
    ]);
  });

  it("mongo: hashes, documents and other libraries are not collections", async () => {
    const g = await scan(src("require 'mongo'", "client = Mongo::Client.new([])", "names = client.database_names", "names[0].find('x')", "opts = {}", "opts[:users].find(1)", "params[:orders].insert_one({})", "client.options[:x].find"));
    expect(out(g)).toEqual([]);
  });

  it("pubsub: v2 topic / subscription, v3 publisher / subscriber, full names, constants, unknown names", async () => {
    const g = await scan(
      src(
        "require 'google/cloud/pubsub'",
        "T = 'consts'",
        'Google::Cloud::PubSub.new.topic("evt").publish("x")',
        "pubsub = Google::Cloud::Pubsub.new(project_id: 'p')",
        "topic = pubsub.topic('projects/p/topics/full')",
        "topic.publish_async('x') { |r| r }",
        "pubsub.publisher(T).publish('x')",
        "sub = pubsub.subscription('sub-1')",
        "l = sub.listen { |m| m.acknowledge! }",
        "l.start",
        "pubsub.subscriber('projects/p/subscriptions/sub-2').pull",
        "topic.subscribe('sub-3').listen { }",
        "def x(n) = Google::Cloud.pubsub.topic(n).publish('x')",
        "Other.new.topic('no').publish('x')",
        "topic.name",
      ),
    );
    expect(out(g)).toEqual(["consumes <- queue:pubsub:sub-1", "consumes <- queue:pubsub:sub-2", "consumes <- queue:pubsub:sub-3", "publishes queue:pubsub:<dynamic> ?", "publishes queue:pubsub:consts ~", "publishes queue:pubsub:evt", "publishes queue:pubsub:full"]);
  });

  it("a topic or collection chosen by a branch gives both, inferred", async () => {
    const g = await scan(src("c = Mongo::Client.new([])", "n = x ? 'm1' : 'm2'", "c[n].find", "ps = Google::Cloud::PubSub.new", "t = x ? ps.topic('t1') : ps.topic('t2')", "t.publish('x')"));
    expect(out(g)).toEqual(["publishes queue:pubsub:t1 ~", "publishes queue:pubsub:t2 ~", "reads_from db:mongo:m1 ~", "reads_from db:mongo:m2 ~"]);
  });
});
