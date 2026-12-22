import { describe, expect, it } from "vitest";
import { tsHttpExtractor } from "../src/extractors/ts-http.js";
import { makeCtx } from "./helpers.js";

// NestJS HTTP routes: global prefix, exclusions and URI versions, per application.

async function run(files: Record<string, string>) {
  const { ctx } = makeCtx({ "app/package.json": '{"name":"app"}', ...files });
  return tsHttpExtractor.extract(ctx);
}
type R = Awaited<ReturnType<typeof run>>;
const routes = (r: R) => r.edges.filter((e) => e.source.startsWith("http:")).map((e) => `${e.confidence === "exact" ? "" : "~"}${e.source.slice(5).replace(":", " ")}`).sort();
const reason = (r: R, id: string) => r.edges.find((e) => e.source === `http:${id}`)?.ambiguityReason;

const COMMON = `import { Controller, Get, Post, All, Module, Version, VERSION_NEUTRAL, RequestMethod, VersioningType } from "@nestjs/common"; import { NestFactory } from "@nestjs/core";\n`;
/** One application with the given controllers and bootstrap statements. */
const app = (controllers: string, setup: string) =>
  run({
    "app/m.ts": `${COMMON}${controllers}\n@Module({ controllers: [${[...controllers.matchAll(/class (\w+)/g)].map((m) => m[1]).join(", ")}] }) export class AppModule {}`,
    "app/main.ts": `${COMMON}import { AppModule } from "./m"; async function boot() { const app = await NestFactory.create(AppModule); ${setup} await app.listen(3000); } boot();`,
  });

const CATS = `@Controller("cats") export class Cats { @Get() all() {} @Get(":id") one() {} @Post() add() {} }`;
const HEALTH = `@Controller("health") export class Health { @Get() ok() {} @Post() no() {} @Get("live/now") live() {} }`;

describe("NestJS global prefix", () => {
  it("no prefix, literal prefix, path arrays", async () => {
    expect(routes(await app(CATS, ""))).toEqual(["GET /cats", "GET /cats/{id}", "POST /cats"]);
    expect(routes(await app(CATS, `app.setGlobalPrefix("api/v1");`))).toEqual(["GET /api/v1/cats", "GET /api/v1/cats/{id}", "POST /api/v1/cats"]);
    expect(routes(await app(`@Controller(["x", "y"]) class XY { @Get(["p", "q"]) a() {} }`, `app.setGlobalPrefix("/api/");`))).toEqual(["GET /api/x/p", "GET /api/x/q", "GET /api/y/p", "GET /api/y/q"]);
  });

  it("exclude: strings, method objects, wildcards, parameters", async () => {
    expect(routes(await app(`${CATS} ${HEALTH}`, `app.setGlobalPrefix("api", { exclude: [{ path: "health", method: RequestMethod.GET }, "cats/:id"] });`))).toEqual([
      "GET /api/cats", "GET /api/health/live/now", "GET /cats/{id}", "GET /health", "POST /api/cats", "POST /api/health",
    ]);
    expect(routes(await app(HEALTH, `app.setGlobalPrefix("api", { exclude: ["health/*splat"] });`))).toEqual(["GET /api/health", "GET /health/live/now", "POST /api/health"]);
    expect(routes(await app(HEALTH, `app.setGlobalPrefix("api", { exclude: ["health{/*splat}"] });`))).toEqual(["GET /health", "GET /health/live/now", "POST /health"]);
    expect(routes(await app(HEALTH, `app.setGlobalPrefix("api", { exclude: ["health/(.*)"] });`))).toEqual(["GET /api/health", "GET /health/live/now", "POST /api/health"]);
  });

  it("unknown prefix or exclusions are inferred with a reason", async () => {
    const r = await app(CATS, `app.setGlobalPrefix(process.env.NOPE);`);
    expect(routes(r)).toEqual(["~GET /cats", "~GET /cats/{id}", "~POST /cats"]);
    expect(reason(r, "GET:/cats")).toMatch(/global prefix is not statically resolvable: process\.env\.NOPE/);
    const x = await app(CATS, `app.setGlobalPrefix("api", { exclude: publicPaths() });`);
    expect(routes(x)).toEqual(["~GET /api/cats", "~GET /api/cats/{id}", "~POST /api/cats"]);
    expect(reason(x, "GET:/api/cats")).toMatch(/exclu/);
  });

  it("a prefix set in a helper that receives the application", async () => {
    const r = await run({
      "app/setup.ts": `import type { INestApplication } from "@nestjs/common"; export function setup(target: INestApplication) { target.setGlobalPrefix("api"); }`,
      "app/main.ts": `${COMMON}import { setup } from "./setup"; @Controller("a") class A { @Get() x() {} } @Module({ controllers: [A] }) class M {} const app = await NestFactory.create(M); setup(app);`,
    });
    expect(routes(r)).toEqual(["GET /api/a"]);
  });

  it("each application prefixes the controllers its modules reach, across packages", async () => {
    const r = await run({
      "app/main.ts": `${COMMON}import { LibModule } from "../lib/mod"; @Controller("own") class Own { @Get() x() {} } @Module({ imports: [LibModule.forRoot({}), forwardRef(() => Late)], controllers: [Own] }) class M {} @Controller("late") class L { @Get() x() {} } @Module({ controllers: [L] }) class Late {}
const one = await NestFactory.create(M); one.setGlobalPrefix("one");`,
      "admin/package.json": '{"name":"admin"}',
      "admin/main.ts": `${COMMON}import { LibModule } from "../lib/mod"; @Module({ imports: [LibModule] }) class M {} const two = await NestFactory.create(M); two.setGlobalPrefix("two");`,
      "lib/package.json": '{"name":"lib"}',
      "lib/mod.ts": `${COMMON}@Controller("shared") export class Shared { @Get() x() {} } @Module({ controllers: [Shared] }) export class LibModule { static forRoot(o) { return { module: LibModule }; } }`,
    });
    expect(routes(r)).toEqual(["GET /one/late", "GET /one/own", "GET /one/shared", "GET /two/shared"]);
  });

  it("a controller whose application is not visible is inferred; test applications do not count", async () => {
    const r = await run({
      "app/c.ts": `${COMMON}${CATS}`,
      "app/c.spec.ts": `${COMMON}import { Cats } from "./c"; @Module({ controllers: [Cats] }) class T {} const app = await NestFactory.create(T); app.setGlobalPrefix("fake");`,
    });
    expect(routes(r)).toEqual(["~GET /cats", "~GET /cats/{id}", "~POST /cats"]);
    expect(reason(r, "GET:/cats")).toMatch(/no NestJS application/);
    // same service, but the controller list is computed: the prefix is assumed
    const s = await run({ "app/c.ts": `${COMMON}${CATS}`, "app/main.ts": `${COMMON}@Module({ controllers: load() }) class M {} const app = await NestFactory.create(M); app.setGlobalPrefix("api");` });
    expect(routes(s)).toEqual(["~GET /api/cats", "~GET /api/cats/{id}", "~POST /api/cats"]);
  });

  it("setGlobalPrefix on something that is not a Nest application is ignored", async () => {
    expect(routes(await app(CATS, `const other = new Thing(); other.setGlobalPrefix("zzz");`))).toEqual(["GET /cats", "GET /cats/{id}", "POST /cats"]);
  });
});

describe("NestJS URI versioning", () => {
  const V = `@Controller({ path: "cats", version: "1" }) class A { @Get() a() {} @Version("2") @Get("new") b() {} @Version(["3", "4"]) @Get("multi") c() {} @Version(VERSION_NEUTRAL) @Get("any") d() {} } @Controller("dogs") class B { @Get() a() {} }`;
  it("version goes after the global prefix; route version wins; neutral has none", async () => {
    expect(routes(await app(V, `app.setGlobalPrefix("api"); app.enableVersioning({ type: VersioningType.URI });`))).toEqual([
      "GET /api/cats/any", "GET /api/dogs", "GET /api/v1/cats", "GET /api/v2/cats/new", "GET /api/v3/cats/multi", "GET /api/v4/cats/multi",
    ]);
  });

  it("default type, defaultVersion, custom and disabled version prefix", async () => {
    const dogs = `@Controller("dogs") class B { @Get() a() {} }`;
    expect(routes(await app(`@Controller({ path: "cats", version: "1" }) class A { @Get() a() {} }`, `app.enableVersioning();`))).toEqual(["GET /v1/cats"]);
    expect(routes(await app(dogs, `app.enableVersioning({ type: VersioningType.URI, defaultVersion: ["1", "2"] });`))).toEqual(["GET /v1/dogs", "GET /v2/dogs"]);
    expect(routes(await app(dogs, `app.enableVersioning({ type: VersioningType.URI, defaultVersion: "1", prefix: "ver-" });`))).toEqual(["GET /ver-1/dogs"]);
    expect(routes(await app(dogs, `app.enableVersioning({ type: VersioningType.URI, defaultVersion: "1", prefix: false });`))).toEqual(["GET /1/dogs"]);
  });

  it("header, media type and no versioning leave the path alone; an excluded route keeps its version", async () => {
    const one = `@Controller({ path: "cats", version: "1" }) class A { @Get() a() {} }`;
    expect(routes(await app(one, ""))).toEqual(["GET /cats"]);
    expect(routes(await app(one, `app.enableVersioning({ type: VersioningType.HEADER, header: "X-V" });`))).toEqual(["GET /cats"]);
    expect(routes(await app(one, `app.enableVersioning({ type: VersioningType.MEDIA_TYPE, key: "v=" });`))).toEqual(["GET /cats"]);
    expect(routes(await app(one, `app.setGlobalPrefix("api", { exclude: ["cats"] }); app.enableVersioning({ type: VersioningType.URI });`))).toEqual(["GET /v1/cats"]);
  });

  it("unknown versioning options or version values are inferred", async () => {
    const r = await app(`@Controller({ path: "cats", version: cur() }) class A { @Get() a() {} }`, `app.enableVersioning();`);
    expect(routes(r)).toEqual(["~GET /cats"]);
    expect(reason(r, "GET:/cats")).toMatch(/version is not statically resolvable/);
    expect(routes(await app(`@Controller({ path: "cats", version: "1" }) class A { @Get() a() {} }`, `app.enableVersioning(options());`))).toEqual(["~GET /cats"]);
  });
});

describe("NestJS RouterModule", () => {
  const mod = (name: string, path: string, extra = "") => `@Controller("${path}") class ${name}C { @Get() x() {} } @Module({ controllers: [${name}C]${extra} }) class ${name} {}\n`;
  /** Modules A, B and C (with one controller each) behind a root module that registers `routes`. */
  const routed = (routes: string, setup = "", imports = "A, B, C", before = "") =>
    run({
      "app/main.ts": `${COMMON}import { RouterModule } from "@nestjs/core"; ${mod("A", "a")}${mod("B", "b")}${mod("C", "c")}${before}
@Module({ imports: [${imports}, RouterModule.register(${routes})] }) class Root {} const app = await NestFactory.create(Root); ${setup}`,
    });

  it("module path with nested children, class children and an unlisted module", async () => {
    expect(routes(await routed(`[{ path: "admin", module: A, children: [{ path: "/dash/", module: B }] }]`))).toEqual(["GET /admin/a", "GET /admin/dash/b", "GET /c"]);
    expect(routes(await routed(`[{ path: "admin", children: [A, { path: "x", children: [{ path: "y", module: B }] }] }]`))).toEqual(["GET /admin/a", "GET /admin/x/y/b", "GET /c"]);
  });

  it("goes after global prefix and version; exclusions match it", async () => {
    const setup = `app.setGlobalPrefix("api", { exclude: ["m/a", "b"] }); app.enableVersioning({ type: VersioningType.URI, defaultVersion: "1" });`;
    expect(routes(await routed(`[{ path: "m", module: A }, { path: "n", module: B }]`, setup))).toEqual(["GET /api/v1/c", "GET /api/v1/n/b", "GET /v1/m/a"]);
  });

  it("applies to the module's own controllers only, and per module that registers a controller", async () => {
    const shared = `@Controller("s") class S { @Get() x() {} } @Module({ controllers: [S] }) class S1 {} @Module({ controllers: [S] }) class S2 {} @Module({ imports: [S1] }) class Outer {}\n`;
    expect(routes(await routed(`[{ path: "outer", module: Outer }, { path: "two", module: S2 }]`, "", "Outer, S2", shared))).toEqual(expect.arrayContaining(["GET /s", "GET /two/s"]));
    const dyn = `@Controller("d") class D { @Get() x() {} } @Module({}) class Dyn { static forRoot() { return { module: Dyn, controllers: [D] }; } }\n`;
    expect(routes(await routed(`[{ path: "dyn", module: Dyn }]`, "", "Dyn.forRoot()", dyn))).toContain("GET /dyn/d");
  });

  it("a constant route table resolves; an unresolvable path is inferred for its module and children only", async () => {
    expect(routes(await routed("TABLE", "", "A, B, C", `const TABLE = [{ path: "t", module: A }];`))).toEqual(["GET /b", "GET /c", "GET /t/a"]);
    const r = await routed(`[{ path: process.env.NOPE, module: A, children: [{ path: "k", module: B }] }]`);
    expect(routes(r)).toEqual(["GET /c", "~GET /a", "~GET /k/b"]);
    expect(reason(r, "GET:/a")).toMatch(/module path is not statically resolvable: process\.env\.NOPE/);
  });

  it("a route table that is not a literal makes every controller of the application inferred", async () => {
    for (const table of [`load()`, `[...load(), { path: "m", module: A }]`, `flag ? [{ path: "m", module: A }] : []`, `[...(flag ? [{ path: "m", module: A }] : [])]`, `[{ path: "m", module: pick() }]`, `[{ path: "m", children: load() }]`]) {
      const r = await routed(table);
      expect(routes(r).filter((x) => !x.startsWith("~")), table).toEqual([]);
      expect(r.edges.find((e) => e.source.endsWith("/c"))?.ambiguityReason, table).toMatch(/RouterModule/);
    }
  });

  it("registering a path does not import the module; other RouterModule classes do not count", async () => {
    const r = await routed(`[{ path: "m", module: A }]`, "", "B, C");
    expect(routes(r)).toEqual(["GET /b", "GET /c", "~GET /a"]);
    expect(reason(r, "GET:/a")).toMatch(/do not visibly include/);
    const own = await run({ "app/main.ts": `${COMMON}import { RouterModule } from "./mine"; ${mod("A", "a")}@Module({ imports: [A, RouterModule.register([{ path: "m", module: A }])] }) class Root {} const app = await NestFactory.create(Root);`, "app/mine.ts": `export class RouterModule { static register(x) { return { module: RouterModule }; } }` });
    expect(routes(own)).toEqual(["GET /a"]);
  });
});

describe("NestJS settings made under a condition", () => {
  it("both outcomes are inferred; what they share stays certain", async () => {
    const r = await app(`${CATS} ${HEALTH}`, `if (process.env.P) app.setGlobalPrefix("api", { exclude: ["health"] });`);
    expect(routes(r)).toEqual(["GET /health", "POST /health", "~GET /api/cats", "~GET /api/cats/{id}", "~GET /api/health/live/now", "~GET /cats", "~GET /cats/{id}", "~GET /health/live/now", "~POST /api/cats", "~POST /cats"]);
    expect(reason(r, "GET:/api/cats")).toMatch(/setGlobalPrefix\(\) is called under a condition/);
    expect(reason(r, "GET:/cats")).toMatch(/under a condition/);
  });

  const DOGS = `@Controller("dogs") class B { @Get() a() {} }`;
  it("if/else, &&, versioning and conditional helpers", async () => {
    expect(routes(await app(DOGS, `if (x) { app.setGlobalPrefix("a"); } else { app.setGlobalPrefix("b"); }`))).toEqual(["~GET /a/dogs", "~GET /b/dogs"]);
    expect(routes(await app(DOGS, `x && app.setGlobalPrefix("a");`))).toEqual(["~GET /a/dogs", "~GET /dogs"]);
    expect(routes(await app(DOGS, `if (x) app.enableVersioning();`))).toEqual(["GET /dogs"]);
    expect(routes(await app(DOGS, `if (x) app.enableVersioning({ defaultVersion: "1" }); app.setGlobalPrefix("api");`))).toEqual(["~GET /api/dogs", "~GET /api/v1/dogs"]);
    expect(routes(await app(DOGS, `function setup(t) { t.setGlobalPrefix("a"); } if (x) setup(app);`))).toEqual(["~GET /a/dogs", "~GET /dogs"]);
  });

  it("a condition around the whole application does not count", async () => {
    const r = await run({ "app/main.ts": `${COMMON}${DOGS} @Module({ controllers: [B] }) class M {} async function boot() { if (http) { const app = await NestFactory.create(M); app.setGlobalPrefix("api"); } }` });
    expect(routes(r)).toEqual(["GET /api/dogs"]);
  });
});

describe("NestJS inherited routes", () => {
  it("the derived controller's prefix applies, through several levels and files; an override replaces the route", async () => {
    const r = await run({
      "app/base.ts": `${COMMON}export abstract class Root { @Get("root") r() {} } export abstract class Base<T> extends Root { @Get("inh") i() {} @Version("2") @Get("ver") v() {} @Get("old") over() {} @Get("gone") gone() {} }`,
      "app/main.ts": `${COMMON}import { Base } from "./base"; @Controller("one") class One extends Base<X> { @Get("own") o() {} @Get("new") over() {} gone() {} } @Controller({ path: "two", version: "1" }) class Two extends Base<Y> {}
@Module({ controllers: [One, Two] }) class M {} const app = await NestFactory.create(M); app.setGlobalPrefix("api"); app.enableVersioning();`,
    });
    expect(routes(r)).toEqual([
      "GET /api/one/inh", "GET /api/one/new", "GET /api/one/own", "GET /api/one/root", "GET /api/v1/two/gone", "GET /api/v1/two/inh", "GET /api/v1/two/old", "GET /api/v1/two/root", "GET /api/v2/one/ver", "GET /api/v2/two/ver",
    ]);
    expect(r.edges.find((e) => e.source === "http:GET:/api/one/inh")!.locations[0].file).toBe("app/base.ts");
  });

  it("a decorated abstract base serves nothing itself; a registered subclass inherits its path", async () => {
    const r = await run({ "app/main.ts": `${COMMON}@Controller("base") abstract class Base { @Get("x") x() {} } class Sub extends Base {} class Unused extends Base {} @Module({ controllers: [Sub] }) class M {} const app = await NestFactory.create(M);` });
    expect(routes(r)).toEqual(["GET /base/x"]);
    const none = await run({ "app/main.ts": `${COMMON}@Controller("base") abstract class Base { @Get("x") x() {} } @Module({}) class M {} const app = await NestFactory.create(M);` });
    expect(routes(none)).toEqual([]);
  });
});
