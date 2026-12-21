import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runScan } from "../src/cli/scan.js";
import type { CallGraph } from "../src/core/types.js";
import { pluralize, singularize, tableize } from "../src/extractors/languages/ruby.js";
import { makeCtx } from "./helpers.js";

/** Scan inline ruby files as service "svc" (a Gemfile marks the service root). */
async function scanRb(files: Record<string, string>, langs: string[] | undefined = ["rb"], root = "svc"): Promise<CallGraph> {
  const { dir } = makeCtx({ [`${root}/Gemfile`]: `source "https://rubygems.org"\n`, ...Object.fromEntries(Object.entries(files).map(([k, v]) => [`${root}/${k}`, v])) });
  const { graph } = await runScan([dir], join(dir, ".lscall/graph.json"), dir, { langs });
  return graph;
}
const src = (...lines: string[]) => lines.join("\n") + "\n";
const edgeIds = (g: CallGraph) => Object.keys(g.edgesById).sort();
const edgesTo = (g: CallGraph, prefix: string) => edgeIds(g).filter((e) => e.includes(prefix));

describe("ruby: inflection", () => {
  it("pluralize / singularize / tableize", () => {
    expect(["user", "category", "box", "person", "status", "address", "wife", "line_item"].map(pluralize)).toEqual(["users", "categories", "boxes", "people", "statuses", "addresses", "wives", "line_items"]);
    expect(["users", "categories", "boxes", "people", "statuses", "addresses"].map(singularize)).toEqual(["user", "category", "box", "person", "status", "address"]);
    expect(tableize("LineItem")).toBe("line_items");
    expect(tableize("Admin::Person")).toBe("people");
  });
});

describe("ruby: Rails routes", () => {
  it("verbs, resources (only/except), resource, nested, namespace, scope, member/collection, root, match", async () => {
    const g = await scanRb({
      "config/routes.rb": src(
        "Rails.application.routes.draw do",
        "  root 'home#index'",
        "  get 'health', to: 'status#show'",
        "  get 'legacy/ping' => 'status#ping'",
        "  match 'hooks', to: 'hooks#create', via: [:post, :put]",
        "  resources :users, only: [:index, :show, :update] do",
        "    member do",
        "      post :ban",
        "    end",
        "    collection do",
        "      get :search",
        "    end",
        "    get :preview, on: :member",
        "    resources :posts, except: [:new, :edit, :update, :destroy]",
        "  end",
        "  namespace :api do",
        "    scope '/v1' do",
        "      resource :profile, only: [:show, :update]",
        "      resources :orders, only: :create",
        "    end",
        "  end",
        "end",
      ),
    });
    expect(edgesTo(g, "|http_call|service:svc")).toEqual([
      "http:GET:/|http_call|service:svc",
      "http:GET:/api/v1/profile|http_call|service:svc",
      "http:GET:/health|http_call|service:svc",
      "http:GET:/legacy/ping|http_call|service:svc",
      "http:GET:/users/search|http_call|service:svc",
      "http:GET:/users/{id}/preview|http_call|service:svc",
      "http:GET:/users/{id}|http_call|service:svc",
      "http:GET:/users/{user_id}/posts/{id}|http_call|service:svc",
      "http:GET:/users/{user_id}/posts|http_call|service:svc",
      "http:GET:/users|http_call|service:svc",
      "http:PATCH:/api/v1/profile|http_call|service:svc",
      "http:PATCH:/users/{id}|http_call|service:svc",
      "http:POST:/api/v1/orders|http_call|service:svc",
      "http:POST:/hooks|http_call|service:svc",
      "http:POST:/users/{id}/ban|http_call|service:svc",
      "http:POST:/users/{user_id}/posts|http_call|service:svc",
      "http:PUT:/api/v1/profile|http_call|service:svc",
      "http:PUT:/hooks|http_call|service:svc",
      "http:PUT:/users/{id}|http_call|service:svc",
    ].sort());
    expect(g.nodesById["http:GET:/health"]).toMatchObject({ kind: "route", service: "svc", confidence: "exact" });
    expect(g.nodesById["http:GET:/health"].locations[0]).toMatchObject({ file: "svc/config/routes.rb", line: 3, column: 3 });
    const h = (id: string) => g.nodesById[id].meta?.handler;
    expect(h("http:GET:/")).toBe("HomeController#index");
    expect(h("http:GET:/health")).toBe("StatusController#show");
    expect(h("http:GET:/legacy/ping")).toBe("StatusController#ping");
    expect(h("http:POST:/hooks")).toBe("HooksController#create");
    expect(h("http:GET:/users")).toBe("UsersController#index");
    expect(h("http:PUT:/users/{id}")).toBe("UsersController#update");
    expect(h("http:POST:/users/{id}/ban")).toBe("UsersController#ban");
    expect(h("http:GET:/users/search")).toBe("UsersController#search");
    expect(h("http:GET:/users/{id}/preview")).toBe("UsersController#preview");
    expect(h("http:GET:/users/{user_id}/posts/{id}")).toBe("PostsController#show");
    expect(h("http:GET:/api/v1/profile")).toBe("Api::ProfilesController#show");
    expect(h("http:POST:/api/v1/orders")).toBe("Api::OrdersController#create");
  });

  it("Sinatra routes with namespace", async () => {
    const g = await scanRb({
      "app.rb": src(
        "require 'sinatra'",
        "get '/hello' do",
        "  'hi'",
        "end",
        "namespace '/api' do",
        "  post '/items/:id' do",
        "  end",
        "end",
      ),
    });
    expect(edgesTo(g, "|http_call|service:svc")).toEqual(["http:GET:/hello|http_call|service:svc", "http:POST:/api/items/{id}|http_call|service:svc"]);
  });
});

describe("ruby: HTTP clients + ENV config", () => {
  it("Net::HTTP, Faraday, HTTParty (module + class), RestClient, ENV/ENV.fetch through .env", async () => {
    const g = await scanRb({
      ".env": "ORDERS_URL=http://orders:8080\n",
      "lib/clients.rb": src(
        "require 'net/http'",
        "BASE = ENV.fetch('ORDERS_URL', 'http://localhost:3000')",
        "Net::HTTP.get(URI(\"#{BASE}/orders\"))",
        "uri = URI.parse(ENV['ORDERS_URL'] + '/orders/export')",
        "req = Net::HTTP::Post.new(uri)",
        "conn = Faraday.new(url: 'http://billing/api')",
        "conn.get('invoices')",
        "conn.post(\"/invoices/#{id}/pay\")",
        "HTTParty.delete('http://users/users/1')",
        "RestClient.put(\"http://users/users/#{uid}\", {})",
        "RestClient::Request.execute(method: :patch, url: 'http://users/settings')",
        "class GithubClient",
        "  include HTTParty",
        "  base_uri 'https://api.github.com'",
        "  def repos(u)",
        "    self.class.get(\"/users/#{u}/repos\")",
        "  end",
        "  def zen",
        "    get('/zen')",
        "  end",
        "end",
        "Net::HTTP.start('inventory') do |http|",
        "  http.get('/stock')",
        "end",
      ),
    });
    expect(edgesTo(g, "service:svc|http_call|")).toEqual([
      "service:svc|http_call|http:DELETE:/users/1",
      "service:svc|http_call|http:GET:/api/invoices",
      "service:svc|http_call|http:GET:/orders",
      "service:svc|http_call|http:GET:/stock",
      "service:svc|http_call|http:GET:/users/{u}/repos",
      "service:svc|http_call|http:GET:/zen",
      "service:svc|http_call|http:PATCH:/settings",
      "service:svc|http_call|http:POST:/api/invoices/{id}/pay",
      "service:svc|http_call|http:POST:/orders/export",
      "service:svc|http_call|http:PUT:/users/{uid}",
    ]);
    const e = g.edgesById["service:svc|http_call|http:GET:/orders"];
    expect(e.confidence).toBe("inferred");
    expect(e.resolvedFrom).toEqual(["svc/.env:1"]);
    expect(g.edgesById["service:svc|http_call|http:GET:/api/invoices"].confidence).toBe("exact");
  });
});

describe("ruby: ActiveRecord", () => {
  it("models (convention + table_name), class reads/writes, record writes, schema.rb tables", async () => {
    const g = await scanRb({
      "app/models/application_record.rb": src("class ApplicationRecord < ActiveRecord::Base", "  self.abstract_class = true", "end"),
      "app/models/user.rb": src("class User < ApplicationRecord", "end"),
      "app/models/line_item.rb": src("class LineItem < ApplicationRecord", "  self.table_name = 'order_lines'", "end"),
      "app/models/admin.rb": src("class Admin < User", "end"),
      "app/controllers/users_controller.rb": src(
        "class UsersController < ApplicationController",
        "  def index",
        "    @users = User.where(active: true).order(:name)",
        "  end",
        "  def create",
        "    u = User.new(params)",
        "    u.save!",
        "    LineItem.create!(user: u)",
        "    Admin.exists?(1)",
        "  end",
        "end",
      ),
      "db/schema.rb": src("ActiveRecord::Schema[7.1].define(version: 1) do", '  create_table "users", force: :cascade do |t|', "    t.string :name", "  end", "end"),
    });
    expect(edgesTo(g, "db:sql:")).toEqual([
      "service:svc|defines|db:sql:users",
      "service:svc|queries|db:sql:order_lines",
      "service:svc|queries|db:sql:users",
      "service:svc|reads_from|db:sql:users",
      "service:svc|writes_to|db:sql:order_lines",
      "service:svc|writes_to|db:sql:users",
    ]);
    expect(g.edgesById["service:svc|writes_to|db:sql:order_lines"].confidence).toBe("exact");
    expect(g.edgesById["service:svc|reads_from|db:sql:users"].confidence).toBe("inferred");
    expect(g.edgesById["service:svc|defines|db:sql:users"].confidence).toBe("exact");
    expect(edgeIds(g).some((e) => e.includes("application_records"))).toBe(false);
  });
});

describe("ruby: jobs and messaging", () => {
  it("Sidekiq + ActiveJob (cross-file queue), ruby-kafka, rdkafka, Bunny, Sneakers, Racecar", async () => {
    const g = await scanRb({
      "app/workers/mail_worker.rb": src("class MailWorker", "  include Sidekiq::Job", "  sidekiq_options queue: 'critical', retry: 3", "  def perform(id); end", "end"),
      "app/workers/plain_worker.rb": src("class PlainWorker", "  include Sidekiq::Worker", "  def perform; end", "end"),
      "app/jobs/report_job.rb": src("class ReportJob < ApplicationJob", "  queue_as :reports", "  def perform; end", "end"),
      "app/services/enqueue.rb": src(
        "MailWorker.perform_async(1)",
        "PlainWorker.perform_in(5, 2)",
        "ReportJob.perform_later",
        "ReportJob.set(queue: 'urgent').perform_later",
        "UnknownJob.perform_later",
      ),
      "lib/events.rb": src(
        "kafka = Kafka.new(['kafka:9092'])",
        "kafka.deliver_message('hi', topic: 'greetings')",
        "producer = kafka.producer",
        "producer.produce('x', topic: 'orders')",
        "consumer = kafka.consumer(group_id: 'g')",
        "consumer.subscribe('payments')",
        "rd = Rdkafka::Config.new({}).producer",
        "rd.produce(topic: 'audit', payload: 'p')",
        "conn = Bunny.new",
        "ch = conn.create_channel",
        "x = ch.topic('events')",
        "x.publish('m', routing_key: 'a.b')",
        "ch.default_exchange.publish('m', routing_key: 'tasks')",
        "q = ch.queue('emails', durable: true)",
        "q.subscribe(manual_ack: true) { |d, p, b| }",
      ),
      "app/consumers/sneaker.rb": src("class Sneaker", "  include Sneakers::Worker", "  from_queue 'jobs'", "end"),
      "app/consumers/racer.rb": src("class Racer < Racecar::Consumer", "  subscribes_to 'clicks'", "end"),
    });
    expect(edgeIds(g).filter((e) => /queue:|kafka:/.test(e))).toEqual([
      "kafka:clicks|consumes|service:svc",
      "kafka:payments|consumes|service:svc",
      "queue:activejob:reports|consumes|service:svc",
      "queue:rabbitmq:emails|consumes|service:svc",
      "queue:rabbitmq:jobs|consumes|service:svc",
      "queue:sidekiq:critical|consumes|service:svc",
      "queue:sidekiq:default|consumes|service:svc",
      "service:svc|publishes|kafka:audit",
      "service:svc|publishes|kafka:greetings",
      "service:svc|publishes|kafka:orders",
      "service:svc|publishes|queue:activejob:default",
      "service:svc|publishes|queue:activejob:reports",
      "service:svc|publishes|queue:activejob:urgent",
      "service:svc|publishes|queue:rabbitmq:events",
      "service:svc|publishes|queue:rabbitmq:tasks",
      "service:svc|publishes|queue:sidekiq:critical",
      "service:svc|publishes|queue:sidekiq:default",
    ]);
    expect(g.edgesById["service:svc|publishes|queue:activejob:default"].confidence).toBe("inferred");
    expect(g.edgesById["service:svc|publishes|queue:sidekiq:critical"].confidence).toBe("exact");
  });
});

describe("ruby: SDK rules (rules/ruby.yaml)", () => {
  it("aws-sdk, stripe, redis (commands vs pub/sub), openai, anthropic, twilio", async () => {
    const g = await scanRb({
      "lib/sdk.rb": src(
        "s3 = Aws::S3::Client.new(region: 'us-east-1')",
        "s3.put_object(bucket: 'uploads', key: 'k', body: 'b')",
        "s3.get_object(bucket: ENV.fetch('BUCKET', 'archive'), key: 'k')",
        "sqs = Aws::SQS::Client.new",
        "sqs.send_message(queue_url: 'https://sqs.us-east-1.amazonaws.com/1/jobs', message_body: 'x')",
        "Aws::SNS::Client.new.publish(topic_arn: 'arn:aws:sns:us-east-1:1:alerts', message: 'm')",
        "Aws::Lambda::Client.new.invoke(function_name: 'resize')",
        "Stripe::Charge.create(amount: 100)",
        "Stripe.api_key = 'sk'",
        "redis = Redis.new(url: ENV['REDIS_URL'])",
        "redis.set('k', 1)",
        "redis.publish('chat', 'hi')",
        "redis.subscribe('notifications') { |on| }",
        "ai = OpenAI::Client.new(access_token: 'x')",
        "ai.chat(parameters: { model: 'gpt-4o' })",
        "claude = Anthropic::Client.new",
        "claude.messages.create(model: 'claude', max_tokens: 10, messages: [])",
        "tw = Twilio::REST::Client.new('sid', 'tok')",
        "tw.messages.create(to: '+1', body: 'x')",
      ),
    });
    expect(edgeIds(g)).toEqual([
      "queue:redis:notifications|consumes|service:svc",
      "service:svc|http_call|cloud:lambda:resize",
      "service:svc|http_call|saas:anthropic",
      "service:svc|http_call|saas:openai",
      "service:svc|http_call|saas:stripe",
      "service:svc|http_call|saas:twilio",
      "service:svc|publishes|queue:redis:chat",
      "service:svc|publishes|queue:sns:alerts",
      "service:svc|publishes|queue:sqs:jobs",
      "service:svc|queries|db:redis",
      "service:svc|reads_from|cloud:s3:archive",
      "service:svc|writes_to|cloud:s3:uploads",
    ]);
    expect(g.edgesById["service:svc|reads_from|cloud:s3:archive"].confidence).toBe("inferred");
  });
});

describe("ruby: gRPC", () => {
  it("Service subclasses and Stub calls map to proto rpcs", async () => {
    const g = await scanRb({
      "protos/greeter.proto": src('syntax = "proto3";', "package hello;", "service Greeter {", "  rpc SayHello (Req) returns (Res);", "}", "message Req {}", "message Res {}"),
      "lib/server.rb": src("class GreeterServer < Hello::Greeter::Service", "  def say_hello(req, _call); end", "  def helper; end", "end"),
      "lib/client.rb": src("stub = Hello::Greeter::Stub.new('greeter:50051', :this_channel_is_insecure)", "stub.say_hello(Hello::Req.new)", "stub.nope(1)"),
    });
    expect(edgeIds(g).filter((e) => e.includes("grpc:"))).toEqual(["grpc:hello.Greeter/SayHello|rpc_call|service:svc", "service:svc|rpc_call|grpc:hello.Greeter/SayHello"]);
  });
});

describe("ruby: cross-language stitch", () => {
  it("TS fetch -> Rails route and Rails -> Python FastAPI share ids", async () => {
    const { dir } = makeCtx({
      "web/package.json": JSON.stringify({ name: "web" }),
      "web/src/api.ts": src("export async function load(id: string) {", "  return fetch(`http://shop/api/v1/products/${id}`);", "}"),
      "shop/Gemfile": "source 'https://rubygems.org'\n",
      "shop/config/routes.rb": src("Rails.application.routes.draw do", "  namespace :api do", "    namespace :v1 do", "      resources :products, only: [:show]", "    end", "  end", "end"),
      "shop/app/services/pricing.rb": src("Faraday.new(url: 'http://pricing').get(\"/prices/#{sku}\")"),
      "pricing/pyproject.toml": '[project]\nname = "pricing"\n',
      "pricing/main.py": src("from fastapi import FastAPI", "app = FastAPI()", '@app.get("/prices/{sku}")', "def price(sku): ..."),
    });
    const { graph: g } = await runScan([dir], join(dir, ".lscall/graph.json"), dir, {});
    expect(g.edgesById["http:GET:/api/v1/products/{id}|http_call|service:shop"]).toBeDefined();
    expect(g.edgesById["service:web|http_call|http:GET:/api/v1/products/{id}"]).toBeDefined();
    expect(g.edgesById["service:shop|http_call|http:GET:/prices/{sku}"]).toBeDefined();
    expect(g.nodesById["http:GET:/api/v1/products/{id}"].service).toBe("shop");
    expect(g.nodesById["http:GET:/prices/{sku}"].service).toBe("pricing");
  });
});

describe("ruby: negatives", () => {
  it("receiverless verbs outside routes.draw / Sinatra / HTTParty are not routes or calls", async () => {
    const g = await scanRb({
      "lib/dsl.rb": src("class Thing", "  def run", "    get '/nope'", "    post('/nope') { }", "  end", "end", "Rails.cache.fetch('k') { 1 }"),
    });
    expect(edgeIds(g)).toEqual([]);
  });
});
