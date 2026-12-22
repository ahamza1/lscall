import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runScan } from "../src/cli/scan.js";
import { registeredLanguage, registerLanguage } from "../src/extractors/languages/registry.js";
import { makeCtx } from "./helpers.js";
import { hasRuby } from "./optional-grammars.js";

// A named HTTP method that is not known gives ANY, inferred, with the reason; real any-method routes stay exact.

async function scan(files: Record<string, string>, warn: (w: string) => void = () => {}) {
  const { dir } = makeCtx(Object.fromEntries(Object.entries(files).map(([k, v]) => [`svc/${k}`, v])));
  const g = (await runScan([dir], join(dir, ".lscall/graph.json"), dir, { langs: ["rb", "rs"], warn })).graph;
  const all = Object.values(g.edgesById).map((e) => {
    const id = (e.source === "service:svc" ? e.target : e.source).replace(/^http:/, "");
    if (id.startsWith("ANY") && e.confidence === "inferred") expect(e.ambiguityReason).toMatch(/HTTP method not statically resolvable/);
    return id + { exact: "", inferred: " ~", dynamic: " ?" }[e.confidence];
  });
  return all.sort();
}

describe.skipIf(!hasRuby)("Ruby: HTTP methods", () => {
  it("Rails match via:", async () => {
    const f = (l: string) => scan({ "config/routes.rb": `Rails.application.routes.draw do\n  match "/a", to: "x#y", ${l}\nend\n` });
    expect(await f("via: VERBS")).toEqual(["ANY:/a ~"]);
    expect(await f("via: [:get, other]")).toEqual(["ANY:/a ~", "GET:/a"]);
    expect(await f("via: :all")).toEqual(["ANY:/a"]);
    expect(await f("via: [:get, :post]")).toEqual(["GET:/a", "POST:/a"]);
  });
  it("Grape route", async () => {
    const f = (l: string) => scan({ "config.ru": "run API\n", "api.rb": `class API < Grape::API\n  ${l} do\n  end\nend\n` });
    expect(await f("route VERBS, '/a'")).toEqual(["ANY:/a ~"]);
    expect(await f("route :any, '/a'")).toEqual(["ANY:/a"]);
    expect(await f("route ['GET', 'POST'], '/a'")).toEqual(["GET:/a", "POST:/a"]);
  });
  it("clients", async () => {
    const f = (l: string) => scan({ "a.rb": `${l}\n` });
    expect(await f("RestClient::Request.execute(method: m, url: 'http://h/a')")).toEqual(["ANY:/a ~"]);
    expect(await f("RestClient::Request.execute(method: :put, url: 'http://h/a')")).toEqual(["PUT:/a"]);
    expect(await f("Typhoeus::Request.new('http://h/a', method: m)")).toEqual(["ANY:/a ~"]);
    expect(await f("Typhoeus::Request.new('http://h/a')")).toEqual(["GET:/a"]);
    expect(await f("c = Faraday.new(url: 'http://h/v1'); c.run_request(m, '/a', nil, {})")).toEqual(["ANY:/v1/a ~"]);
    expect(await f("c = Faraday.new(url: 'http://h'); c.run_request(x ? :get : :post, '/a', nil, {})")).toEqual(["GET:/a ~", "POST:/a ~"]);
    expect(await f("c = Net::HTTP.new('h'); c.send_request(m, '/a'); c.send_request('PATCH', '/b')")).toEqual(["ANY:/a ~", "PATCH:/b"]);
    expect(await f("HTTP.request(m, 'http://h/a')")).toEqual(["ANY:/a ~"]);
  });
});

describe("Rust: HTTP methods", () => {
  const f = (l: string) => scan({ "Cargo.toml": '[package]\nname = "svc"\n', "src/main.rs": l });
  it("actix-web", async () => {
    const app = (r: string) => f(`use actix_web::{web, App}; use actix_web::http::Method;\nfn main() { App::new().route("/a", ${r}); }\n`);
    expect(await app("web::method(m).to(h)")).toEqual(["ANY:/a ~"]);
    expect(await app("web::method(VERB).to(h)")).toEqual(["ANY:/a ~"]);
    expect(await app("web::route().method(m).to(h)")).toEqual(["ANY:/a ~"]);
    expect(await app("web::method(Method::PUT).to(h)")).toEqual(["PUT:/a"]);
    expect(await app("web::route().to(h)")).toEqual(["ANY:/a"]);
    expect(await f('use actix_web::{web, App};\nfn main() { App::new().service(web::resource("/a").route(web::method(m).to(h))).service(web::resource("/b").to(h)); }\n')).toEqual(["ANY:/a ~", "ANY:/b"]);
  });
  it("axum on()", async () => {
    const app = (r: string, pre = "") => f(`use axum::{Router, routing::{on, any, MethodFilter}};\n${pre}\nfn main() { let app = Router::new().route("/a", ${r}); axum::serve(l, app); }\n`);
    expect(await app("on(filter, h)")).toEqual(["ANY:/a ~"]);
    expect(await app("on(MethodFilter::GET.or(MethodFilter::POST), h)")).toEqual(["GET:/a", "POST:/a"]);
    expect(await app("on(F, h)", "const F: MethodFilter = MethodFilter::DELETE;")).toEqual(["DELETE:/a ~"]);
    expect(await app("any(h)")).toEqual(["ANY:/a"]);
  });
  it("Rocket route attribute", async () => {
    const app = (a: string) => f(`#[macro_use] extern crate rocket;\n#[route(${a})] fn a() {}\n#[launch] fn r() -> _ { rocket::build().mount("/", routes![a]) }\n`);
    expect(await app('GET, uri = "/a"')).toEqual(["GET:/a"]);
    expect(await app('"/a", method = PUT')).toEqual(["PUT:/a"]);
    expect(await app('VERB, uri = "/a"')).toEqual(["ANY:/a ~"]);
  });
  it("reqwest request()", async () => {
    const app = (m: string) => f(`async fn a(k: bool) { let c = reqwest::Client::new(); c.request(${m}, "http://h/a").send().await; }\n`);
    expect(await app("m")).toEqual(["ANY:/a ~"]);
    expect(await app("VERB")).toEqual(["ANY:/a ~"]);
    expect(await app("reqwest::Method::PATCH")).toEqual(["PATCH:/a"]);
    expect(await app("if k { Method::GET } else { Method::POST }")).toEqual(["GET:/a ~", "POST:/a ~"]);
  });
});

describe("an extractor that throws", () => {
  const real = registeredLanguage("rs");
  afterEach(() => real && registerLanguage(real));
  it("is a warning naming the file, not a silent gap", async () => {
    await scan({ "src/a.rs": "fn a() {}\n" }); // loads the pack
    const rs = registeredLanguage("rs")!;
    registerLanguage({ ...rs, extractFile: () => { throw new Error("boom"); } });
    const warnings: string[] = [];
    await scan({ "src/a.rs": "fn a() {}\n" }, (w) => warnings.push(w));
    registerLanguage(rs);
    expect(warnings.join("\n")).toMatch(/1 file\(s\) not analysed.*svc\/src\/a\.rs.*boom/);
  });
});
