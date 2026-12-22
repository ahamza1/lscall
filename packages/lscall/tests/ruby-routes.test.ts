import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runScan } from "../src/cli/scan.js";
import type { CallGraph } from "../src/core/types.js";
import { makeCtx } from "./helpers.js";
import { hasRuby } from "./optional-grammars.js";

async function scan(files: Record<string, string>): Promise<CallGraph> {
  const { dir } = makeCtx({ Gemfile: "source 'https://rubygems.org'\n", ...files });
  return (await runScan([dir], join(dir, ".lscall/graph.json"), dir, { langs: ["rb"] })).graph;
}
const src = (...lines: string[]) => lines.join("\n") + "\n";
/** `GET /x`, with ` ~` when inferred. */
const routes = (g: CallGraph) =>
  Object.values(g.nodesById)
    .filter((n) => n.kind === "route")
    .map((n) => n.id.replace(/^http:(\w+):/, "$1 ") + (n.confidence === "exact" ? "" : " ~"))
    .sort();
const reason = (g: CallGraph, id: string) => Object.values(g.edgesById).find((e) => e.source === id)?.ambiguityReason ?? "";

describe.skipIf(!hasRuby)("Rails", () => {
  it("draw(:x) files take the prefix of the place that draws them", async () => {
    const g = await scan({
      "config/routes.rb": src("Rails.application.routes.draw do", "  namespace :admin do", "    draw(:admin)", "  end", "  %i[billing].each { |r| draw(r) }", "end"),
      "config/routes/admin.rb": src("resources :users, only: %i[index]", "get 'stats', to: 'stats#show'"),
      "config/routes/billing.rb": src("get '/invoices', to: 'invoices#index'"),
      "config/routes/lost.rb": src("get '/lost', to: 'lost#index'"),
    });
    expect(routes(g)).toEqual(["GET /admin/stats", "GET /admin/users", "GET /invoices", "GET /lost ~"]);
    expect(g.nodesById["http:GET:/admin/users"].locations[0].file).toBe("config/routes/admin.rb");
    expect(g.nodesById["http:GET:/admin/users"].meta?.handler).toBe("Admin::UsersController#index");
    expect(reason(g, "http:GET:/lost")).toMatch(/draw\(:lost\)/);
  });

  it("concerns, shallow resources, optional segments, several paths, constants and unknown filters", async () => {
    const g = await scan({
      "config/routes.rb": src(
        "ONLY = %i[index].freeze",
        "Rails.application.routes.draw do",
        "  concern :commentable do",
        "    resources :comments, only: :create",
        "  end",
        "  resources :posts, only: ONLY, concerns: :commentable do",
        "    member { get :up, :down }",
        "  end",
        "  resources(:photos, only: []) { concerns :commentable }",
        "  resources :shops, only: [], shallow: true do",
        "    resources :items, only: [:index, :show]",
        "  end",
        "  scope '(:locale)' do",
        "    get '/about(.:format)', to: 'pages#about'",
        "  end",
        "  get 'files/*path', to: 'files#show'",
        "  resource :cart, only: [:new], path_names: { new: 'start' }",
        "  resources :teams, only: allowed_actions",
        "end",
      ),
    });
    expect(routes(g)).toEqual(
      [
        "GET /about",
        "GET /cart/start",
        "GET /files/{path}",
        "GET /items/{id}",
        "GET /posts",
        "GET /posts/{id}/down",
        "GET /posts/{id}/up",
        "GET /shops/{shop_id}/items",
        "GET /{locale}/about",
        "POST /photos/{photo_id}/comments",
        "POST /posts/{post_id}/comments",
        ...["DELETE /teams/{id}", "GET /teams", "GET /teams/new", "GET /teams/{id}", "GET /teams/{id}/edit", "PATCH /teams/{id}", "POST /teams", "PUT /teams/{id}"].map((r) => `${r} ~`),
      ].sort(),
    );
    expect(reason(g, "http:GET:/teams")).toMatch(/allowed_actions/);
  });

  it("mounted engines, Sinatra and Grape apps; loops; helper methods", async () => {
    const g = await scan({
      "config/routes.rb": src(
        "Rails.application.routes.draw do",
        "  mount Blog::Engine => '/blog'",
        "  mount Sidekiq::Web => '/sidekiq'",
        "  scope :internal do",
        "    mount Status, at: '/status'",
        "    mount Api::Root => '/'",
        "  end",
        "  def shared; get 'ping', to: 'x#ping'; end",
        "  %w[v1 v2].each do |v|",
        "    scope(\"/#{v}\") { shared }",
        "  end",
        "end",
      ),
      "engines/blog/config/routes.rb": src("Blog::Engine.routes.draw do", "  resources :articles, only: :index", "end"),
      "engines/shop/config/routes.rb": src("module Shop", "  Engine.routes.draw do", "    get 'x', to: 'x#x'", "  end", "end"),
      "lib/status.rb": src("require 'sinatra/base'", "class Status < Sinatra::Base", "  get('/live') { 'ok' }", "end"),
      "app/api/root.rb": src("module Api", "  class Root < Grape::API", "    prefix :api", "    version 'v3', using: :path", "    mount Users", "  end", "end"),
      "app/api/users.rb": src("module Api", "  class Users < Grape::API", "    resource :users do", "      get { [] }", "      params do", "        group(:x) { get :nope }", "      end", "      route_param :id do", "        put(:lock) { }", "      end", "    end", "  end", "end"),
    });
    expect(routes(g)).toEqual(["GET /blog/articles", "GET /internal/api/v3/users", "GET /internal/status/live", "GET /v1/ping", "GET /v2/ping", "GET /x ~", "PUT /internal/api/v3/users/{id}/lock"]);
    expect(reason(g, "http:GET:/x")).toMatch(/Shop::Engine is not mounted/);
  });
});

describe.skipIf(!hasRuby)("Sinatra and Rack", () => {
  it("config.ru map / run / use, URLMap, own base classes, extensions, run!", async () => {
    const g = await scan({
      "config.ru": src("require './app'", "use Health", "map '/api' do", "  map('/users') { run Users.new }", "  run Rack::URLMap.new('/orders' => Orders, '/legacy' => Old::App.new)", "end"),
      "app.rb": src(
        "require 'sinatra/base'",
        "class Base < Sinatra::Base",
        "  register Common",
        "  get('/version') { }",
        "end",
        "class Health < Sinatra::Base; get('/health') { }; end",
        "module Old; class App < Sinatra::Application; get('/:id?') { }; end; end",
        "class Lost < Sinatra::Base; get('/lost') { }; end",
        "class Tool < Sinatra::Base; get('/tool/?') { }; run! if app_file == $0; end",
      ),
      "users.rb": src("class Users < Base", "  namespace '/v1' do", "    get('/:id') { }", "  end", "  %w[/a /b].each { |p| post(p) { } }", "end"),
      "orders.rb": src("class Orders < Base", "  delete('/:id') { }", "end"),
      "common.rb": src("module Common", "  def self.registered(app)", "    app.get('/common') { }", "  end", "end", "# Sinatra extension"),
    });
    expect(routes(g)).toEqual(
      [
        "DELETE /api/orders/{id}",
        "GET /api/legacy",
        "GET /api/legacy/{id}",
        "GET /api/orders/common",
        "GET /api/orders/version",
        "GET /api/users/common",
        "GET /api/users/v1/{id}",
        "GET /api/users/version",
        "GET /health",
        "GET /lost ~",
        "GET /tool",
        "POST /api/users/a",
        "POST /api/users/b",
      ].sort(),
    );
  });
});

describe.skipIf(!hasRuby)("Grape", () => {
  it("prefix, versions, nested mounts, header versions, route, own version wins", async () => {
    const g = await scan({
      "config.ru": "run API\n",
      "api.rb": src(
        "class API < Grape::API",
        "  prefix 'api'",
        "  version 'v1', 'v2'",
        "  mount Things",
        "  mount Own => '/own'",
        "  namespace(:admin) { mount Audit }",
        "  mount Hdr",
        "end",
        "class Things < Grape::API",
        "  namespace :things do",
        "    route [:get, :post], ':id/ping' do end",
        "  end",
        "end",
        "class Own < Grape::API",
        "  version 'v9' do",
        "    get(:x) { }",
        "  end",
        "end",
        "class Audit < Grape::API; get('log') { }; end",
        "class Hdr < Grape::API; version 'v1', using: :header, vendor: 'acme'; get('/hdr') { }; end",
        "class Alone < Grape::API; get('/alone') { }; end",
      ),
    });
    expect(routes(g)).toEqual(
      ["GET /alone ~", "GET /api/hdr", "GET /api/v1/admin/log", "GET /api/v1/things/{id}/ping", "GET /api/v2/admin/log", "GET /api/v2/things/{id}/ping", "GET /own/api/v9/x", "POST /api/v1/things/{id}/ping", "POST /api/v2/things/{id}/ping"].sort(),
    );
  });
});

describe.skipIf(!hasRuby)("constants and negatives", () => {
  it("a constant of another file is inferred; an unknown prefix is never exact", async () => {
    const g = await scan({
      "lib/paths.rb": src("module Paths", "  USERS = '/people'.freeze", "end"),
      "config/routes.rb": src("Rails.application.routes.draw do", "  get Paths::USERS, to: 'users#index'", "  scope(prefix_for(:x)) { get 'y', to: 'y#y' }", "end"),
    });
    expect(routes(g)).toEqual(["GET /people ~", "GET /y ~"]);
  });

  it("other classes with the same method names emit no routes", async () => {
    const g = await scan({
      "lib/a.rb": src("class Builder < Thor", "  namespace :x do", "    get('/a') { }", "  end", "  mount Foo => '/x'", "  resources :users", "end"),
      "lib/b.rb": src("Zeitwerk.draw do", "  get '/b', to: 'b#b'", "end", "canvas.draw { get '/c', to: 'c#c' }"),
      "spec/users_spec.rb": src("describe 'users' do", "  it { get '/users' }", "end"),
    });
    expect(routes(g)).toEqual([]);
  });
});

describe.skipIf(!hasRuby)("Devise", () => {
  const rails = (...body: string[]) => src("Rails.application.routes.draw do", ...body, "end");
  it("routes of the modules in the model, inferred, under the scope of the call", async () => {
    const g = await scan({
      "app/models/user.rb": src("class User < ApplicationRecord", "  devise :database_authenticatable, :registerable,", "         :recoverable, :trackable", "end"),
      "app/models/admin.rb": src("class Admin < ApplicationRecord", "  devise :database_authenticatable, :confirmable, :lockable, :omniauthable, omniauth_providers: %i[github]", "end"),
      "config/routes.rb": rails("  devise_for :users, controllers: { sessions: 'users/sessions' }", "  scope '/api' do", "    devise_for :admins, path: 'staff', path_names: { sign_in: 'login' }, sign_out_via: :get, skip: [:confirmations]", "  end"),
    });
    expect(routes(g)).toEqual(
      [
        "GET /users/sign_in ~",
        "POST /users/sign_in ~",
        "DELETE /users/sign_out ~",
        "GET /users/password/new ~",
        "GET /users/password/edit ~",
        "PATCH /users/password ~",
        "PUT /users/password ~",
        "POST /users/password ~",
        "GET /users/cancel ~",
        "GET /users/sign_up ~",
        "GET /users/edit ~",
        "PATCH /users ~",
        "PUT /users ~",
        "DELETE /users ~",
        "POST /users ~",
        "GET /api/staff/login ~",
        "POST /api/staff/login ~",
        "GET /api/staff/sign_out ~",
        "GET /api/staff/unlock/new ~",
        "GET /api/staff/unlock ~",
        "POST /api/staff/unlock ~",
        "POST /api/staff/auth/github ~",
        "GET /api/staff/auth/github/callback ~",
        "POST /api/staff/auth/github/callback ~",
      ].sort(),
    );
    expect(reason(g, "http:GET:/users/sign_in")).toMatch(/Devise/);
    expect(g.nodesById["http:GET:/users/sign_in"].meta?.handler).toBe("Users::SessionsController#new");
    expect(g.nodesById["http:POST:/users/password"].meta?.handler).toBe("Devise::PasswordsController#create");
  });

  it("only:, class_name:, sign-out method and provider from the initializer", async () => {
    const g = await scan({
      "app/models/person.rb": "class Person < ApplicationRecord\n  devise :database_authenticatable, :registerable, :omniauthable\nend\n",
      "config/initializers/devise.rb": "Devise.setup do |config|\n  # config.sign_out_via = :delete\n  config.sign_out_via = :get\n  config.omniauth :google_oauth2, 'a', 'b'\nend\n",
      "config/routes.rb": rails("  devise_for :accounts, class_name: 'Person', only: [:sessions, :omniauth_callbacks]"),
    });
    expect(routes(g)).toEqual(["GET /accounts/auth/google_oauth2/callback ~", "GET /accounts/sign_in ~", "GET /accounts/sign_out ~", "POST /accounts/auth/google_oauth2 ~", "POST /accounts/auth/google_oauth2/callback ~", "POST /accounts/sign_in ~"]);
  });

  it("a model that is not in the scan, or has no devise line, is unresolved; skip: :all gives nothing", async () => {
    const bare = await scan({ "config/routes.rb": rails("  get 'a', to: 'a#b'") });
    const lost = await scan({ "config/routes.rb": rails("  get 'a', to: 'a#b'", "  devise_for :accounts") });
    expect(routes(lost)).toEqual(["GET /a"]);
    expect(lost.meta.coverage.unresolvedCount).toBe(bare.meta.coverage.unresolvedCount + 1);
    const skipped = await scan({ "app/models/user.rb": "class User < ApplicationRecord\n  devise :database_authenticatable\nend\n", "config/routes.rb": rails("  get 'a', to: 'a#b'", "  devise_for :users, skip: :all", "  devise_scope :user do", "    get 'login', to: 'devise/sessions#new'", "  end") });
    expect(routes(skipped)).toEqual(["GET /a", "GET /login"]);
    expect(skipped.meta.coverage.unresolvedCount).toBe(bare.meta.coverage.unresolvedCount);
  });
});
