import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runScan } from "../src/cli/scan.js";
import { normalizeRouteTemplate } from "../src/core/canonical.js";
import {
  collectCallFacts,
  createParser,
  factsToGraph,
  languageOfFile,
  parseLangList,
  registerLanguage,
  SitterFile,
  toHttpTarget,
  unregisterLanguage,
  type LangBindingFact,
  type LangFileFacts,
  type LanguageFactExtractor,
  type SyntaxNode,
} from "../src/extractors/languages/index.js";
import { validatePack } from "../src/rules/schema.js";
import { createContext } from "../src/scan/context.js";
import { makeCtx } from "./helpers.js";

// ---------------------------------------------------------------- a test-only python extractor
// Minimal: `import x` / `from x import y` imports + bindings, `v = binding.factory(...)` derived
// bindings, `@app.<verb>("/p")` routes, `httpx.<verb>(url)` calls, `producer.produce("topic")`.

const VERBS = new Set(["get", "post", "put", "patch", "delete", "route"]);

const fakePython: LanguageFactExtractor = {
  id: "py",
  extensions: [".py"],
  grammar: "python",
  extractFile({ file, abs, rel, service }) {
    const facts: LangFileFacts = {
      file: abs, rel, service, language: "py",
      imports: [], bindings: [], creations: [], calls: [],
      routes: [], httpCalls: [], producers: [], consumers: [], rpcServers: [], rpcCalls: [],
    };
    const scope = new Map<string, LangBindingFact>();
    file.walk((n) => {
      if (n.type === "import_statement") {
        for (const d of n.childrenForFieldName("name")) {
          if (!d) continue;
          const module = d.type === "aliased_import" ? d.childForFieldName("name")!.text : d.text;
          const local = d.type === "aliased_import" ? d.childForFieldName("alias")!.text : module.split(".")[0];
          facts.imports.push({ module, kind: "namespace", local, importedName: "*", loc: file.loc(n) });
          const b: LangBindingFact = { name: local, module, importedName: "*", ctorArgs: [], origin: "import" };
          scope.set(local, b);
          facts.bindings.push(b);
        }
      } else if (n.type === "assignment") {
        const left = n.childForFieldName("left");
        const right = n.childForFieldName("right");
        if (left?.type !== "identifier" || !right || right.type !== "call") return;
        const c = file.call(right);
        const root = c?.chain ? scope.get(c.chain.root) : undefined;
        if (!c || !root) return;
        const ctorName = c.chain!.path[c.chain!.path.length - 1] ?? c.chain!.root;
        const b: LangBindingFact = { name: left.text, module: root.module, importedName: root.importedName, ctorName, ctorArgs: c.args.map((a) => file.view(a)), origin: "factory" };
        scope.set(left.text, b);
        facts.bindings.push(b);
        facts.creations.push({ module: b.module, importedName: b.importedName, ctorName, args: b.ctorArgs, isNew: false, loc: file.loc(right), binding: b });
      } else if (n.type === "decorator") {
        const call = n.namedChild(0);
        const c = call && call.type === "call" ? file.call(call) : undefined;
        const verb = c?.chain?.path[c.chain.path.length - 1];
        if (!c || !verb || !VERBS.has(verb) || !c.args[0]) return;
        const t = toHttpTarget(file.resolve(c.args[0]), c.args[0].text, true);
        facts.routes.push({ method: verb === "route" ? "GET" : verb, path: t.path, confidence: t.confidence, reason: t.reasons.join("; ") || undefined, loc: file.loc(n), framework: "fastapi" });
      } else if (n.type === "call") {
        const c = file.call(n)!;
        const text = c.chain ? [c.chain.root, ...c.chain.path].join(".") : "";
        const m = /^httpx\.(get|post|put|patch|delete)$/.exec(text);
        if (m && c.args[0]) {
          const r = file.resolve(c.args[0]);
          const t = toHttpTarget(r, c.args[0].text);
          facts.httpCalls.push({ method: m[1], path: t.path, confidence: t.confidence, reason: t.reasons.join("; ") || undefined, evidence: r.evidence, loc: file.loc(n), framework: "httpx" });
        }
        if (c.chain?.path.join(".") === "produce" && c.args[0]) {
          const r = file.resolve(c.args[0]);
          const dyn = r.problems.length > 0;
          facts.producers.push({ system: "kafka", topic: dyn ? null : r.text, confidence: dyn ? "dynamic" : r.notes.length ? "inferred" : "exact", loc: file.loc(n), framework: "confluent-kafka" });
        }
      }
    });
    facts.calls = collectCallFacts(file, (root) => scope.get(root));
    return facts;
  },
};

const PY_PACK = {
  pack: "test-py",
  version: "1.0.0",
  languages: ["py"],
  rules: [
    {
      id: "boto3-s3-put",
      layer: "cloud",
      nodeKind: "cloud_resource",
      edgeKind: "writes_to",
      confidence: "exact",
      match: { importPrefix: "boto3", constructor: "client", callPattern: "put_object" },
      capture: { bucket: "kwarg:Bucket" },
      target: { idTemplate: "cloud:s3:{bucket}", fallbackIdTemplate: "cloud:s3", label: "S3 {bucket}" },
    },
    {
      id: "stripe",
      layer: "saas",
      nodeKind: "external_api",
      edgeKind: "http_call",
      confidence: "exact",
      match: { importPrefix: "stripe", callPattern: "*.create" },
      target: { idTemplate: "saas:stripe" },
    },
  ],
};
// No `languages` => TS only: must NOT match the python `import stripe`.
const TS_PACK = {
  pack: "test-ts",
  version: "1.0.0",
  rules: [
    {
      id: "stripe-import",
      layer: "saas",
      nodeKind: "external_api",
      edgeKind: "uses",
      confidence: "exact",
      match: { on: "import", importPrefix: "stripe" },
      target: { idTemplate: "saas:stripe-import" },
    },
  ],
};

const ESTATE = {
  ".env": "BILLING_URL=http://billing:8080\n",
  "rules/py.json": JSON.stringify(PY_PACK),
  "rules/ts.json": JSON.stringify(TS_PACK),
  "web/package.json": JSON.stringify({ name: "web" }),
  "web/src/api.ts": `export const create = () => fetch("/orders", { method: "POST" });\nexport const get = (id: string) => fetch(\`/orders/\${id}\`);\n`,
  "orders/pyproject.toml": `[build-system]\nrequires = ["x"]\n\n[project]\nname = "py-orders"\nversion = "1"\n`,
  "orders/app/main.py": [
    "import os",
    "import boto3",
    "import httpx",
    "import stripe",
    "import confluent_kafka as ck",
    "",
    'TOPIC = "orders.created"',
    "s3 = boto3.client(\"s3\")",
    "producer = ck.Producer({})",
    "",
    '@app.post("/orders")',
    "async def create():",
    '    s3.put_object(Bucket="order-receipts", Key="k")',
    "    producer.produce(TOPIC, b'x')",
    '    httpx.post(os.getenv("BILLING_URL") + "/billing/charges")',
    "    stripe.PaymentIntent.create(amount=1)",
    "",
    '@app.get("/orders/<int:id>")',
    "def get(id):",
    "    return None",
    "",
  ].join("\n"),
};

describe("language registry + fact IR (M1)", () => {
  beforeAll(() => registerLanguage(fakePython));
  afterAll(() => unregisterLanguage("py"));

  it("runs a registered extractor end-to-end: factsToGraph shapes, matcher over ArgView, meta.languages", async () => {
    const { dir } = makeCtx(ESTATE);
    const { graph } = await runScan([dir], join(dir, ".lscall/graph.json"), dir, { rules: ["rules"], builtinRules: false });
    const edges = Object.keys(graph.edgesById);
    expect(edges).toEqual(
      expect.arrayContaining([
        "http:POST:/orders|http_call|service:orders",
        "http:GET:/orders/{id}|http_call|service:orders",
        "service:web|http_call|http:POST:/orders",
        "service:web|http_call|http:GET:/orders/{id}",
        "service:orders|http_call|http:POST:/billing/charges",
        "service:orders|publishes|kafka:orders.created",
        "service:orders|writes_to|cloud:s3:order-receipts",
        "service:orders|http_call|saas:stripe",
      ]),
    );
    expect(edges.some((e) => e.includes("stripe-import"))).toBe(false);

    // route node shape == TS route shape
    const route = graph.nodesById["http:POST:/orders"];
    expect(route).toMatchObject({ kind: "route", label: "POST /orders", service: "orders", confidence: "exact", layer: "domain", meta: { method: "POST" } });
    expect(route.locations).toEqual([{ repo: expect.any(String), file: "orders/app/main.py", line: 11, column: 1 }]);
    // client call through env: inferred, with config evidence
    const call = graph.edgesById["service:orders|http_call|http:POST:/billing/charges"];
    expect(call.confidence).toBe("inferred");
    expect(call.resolvedFrom).toEqual([".env:1"]);
    expect(call.ambiguityReason).toContain("env BILLING_URL from .env");
    // kafka topic via same-file const (notes => inferred, as in ts-kafka)
    expect(graph.edgesById["service:orders|publishes|kafka:orders.created"].confidence).toBe("inferred");
    expect(graph.nodesById["kafka:orders.created"]).toMatchObject({ kind: "queue", service: "kafka", groupKey: "kafka" });
    // rule match carries rule id + location of the python call
    const s3 = graph.edgesById["service:orders|writes_to|cloud:s3:order-receipts"];
    expect(s3).toMatchObject({ rule: "test-py/boto3-s3-put", confidence: "exact", layer: "cloud" });
    expect(s3.locations[0]).toMatchObject({ file: "orders/app/main.py", line: 13, column: 5 });

    expect(graph.meta.languages).toEqual(["py", "ts"]);
    expect(graph.meta.coverage.filesScanned).toBe(2);
    // determinism
    const again = await runScan([dir], join(dir, ".lscall/graph2.json"), dir, { rules: ["rules"], builtinRules: false });
    expect(readFileSync(join(dir, ".lscall/graph2.json"), "utf8")).toBe(readFileSync(join(dir, ".lscall/graph.json"), "utf8"));
    expect(again.graph.meta.contentDigest).toBe(graph.meta.contentDigest);
  });

  it("--lang filters languages; without ts the TS extractors are skipped", async () => {
    const { dir } = makeCtx(ESTATE);
    const py = await runScan([dir], join(dir, "a.json"), dir, { rules: ["rules"], builtinRules: false, langs: ["py"] });
    const pyEdges = Object.keys(py.graph.edgesById);
    expect(pyEdges.some((e) => e.startsWith("service:web"))).toBe(false);
    expect(pyEdges).toContain("http:POST:/orders|http_call|service:orders");
    expect(py.graph.meta.languages).toEqual(["py"]);

    const ts = await runScan([dir], join(dir, "b.json"), dir, { rules: ["rules"], builtinRules: false, langs: ["ts"] });
    const tsEdges = Object.keys(ts.graph.edgesById);
    expect(tsEdges.some((e) => e.includes("py-orders"))).toBe(false);
    expect(tsEdges).toContain("service:web|http_call|http:POST:/orders");
    expect(ts.graph.meta.languages).toBeUndefined();

    await expect(runScan([dir], join(dir, "c.json"), dir, { langs: ["rust"] })).rejects.toThrow(/unknown language "rust"/);
  });

  it("parseLangList / languageOfFile", () => {
    expect(parseLangList(undefined)).toBeUndefined();
    expect(parseLangList(["ts,java", "py"])).toEqual(["java", "kotlin", "py", "ts"]);
    expect(languageOfFile("a/b.py")).toBe("py");
    expect(languageOfFile("a/b_test.go")).toBeUndefined();
    expect(languageOfFile("a/b.kts")).toBe("kotlin");
    expect(languageOfFile("a/b.d.ts")).toBeUndefined();
    expect(languageOfFile("a/B.cs")).toBe("cs");
  });
});

describe("rule schema: languages + kwarg", () => {
  it("validates pack-level languages and kwarg captures", () => {
    expect(validatePack(PY_PACK, "t").errors).toEqual([]);
    const bad = validatePack({ ...PY_PACK, languages: ["py", "rust"] }, "t");
    expect(bad.errors.map((e) => e.path)).toEqual(["languages[1]"]);
    const badCap = validatePack({ ...PY_PACK, rules: [{ ...PY_PACK.rules[0], capture: { bucket: "kwarg:1x" } }] }, "t");
    expect(badCap.errors[0].message).toMatch(/unknown capture source/);
  });
});

describe("normalizeRouteTemplate", () => {
  it.each([
    ["/orders/<int:id>", "/orders/{id}"],
    ["/files/<path:p>/x", "/files/{p}/x"],
    ["/u/<name>", "/u/{name}"],
    ["^orders/(?P<pk>\\d+)/$", "orders/{pk}/"],
    ["/orders/{id:[0-9]{1,3}}", "/orders/{id}"],
    ["/orders/{id:int}", "/orders/{id}"],
    ["/orders/{id:int:min(1)}/{slug?}", "/orders/{id}/{slug}"],
    ["/docs/{*rest}", "/docs/{rest}"],
    ["/docs/{**rest}", "/docs/{rest}"],
    ["/static/*filepath", "/static/{filepath}"],
    ["/static/*", "/static/{wildcard}"],
    ["/a/**", "/a/{wildcard}"],
    ["/orders/:id", "/orders/:id"],
    ["/orders/{id}", "/orders/{id}"],
  ])("%s -> %s", (raw, want) => {
    expect(normalizeRouteTemplate(raw)).toBe(want);
    expect(normalizeRouteTemplate(want)).toBe(want);
  });
});

describe("serviceOf manifests", () => {
  it("serviceNaming=manifest: reads pyproject, go.mod, pom.xml, settings.gradle and .csproj names", () => {
    const { dir } = makeCtx({
      "a/pyproject.toml": `[tool.poetry]\nname = "poetry-svc"\n`,
      "a/x.py": "",
      "b/go.mod": "module github.com/acme/go-billing/v2\n\ngo 1.22\n",
      "b/cmd/main.go": "package main\n",
      "c/pom.xml": `<?xml version="1.0"?>\n<project><parent><artifactId>parent</artifactId></parent><!-- <artifactId>no</artifactId> --><artifactId>java-notify</artifactId><dependencies><dependency><artifactId>dep</artifactId></dependency></dependencies></project>`,
      "c/src/A.java": "",
      "d/settings.gradle.kts": `rootProject.name = "kt-svc"\n`,
      "d/src/A.kt": "",
      "e/Ledger.Api.csproj": "<Project/>",
      "e/Program.cs": "",
      "f/package.json": JSON.stringify({ name: "@acme/web" }),
      "f/pyproject.toml": `[project]\nname = "ignored"\n`,
      "f/y.py": "",
      "g/z.py": "",
    });
    const ctx = createContext([dir], dir, { serviceNaming: "manifest" });
    const svc = (p: string) => ctx.serviceOf(join(dir, p));
    expect(svc("a/x.py")).toBe("poetry-svc");
    expect(svc("b/cmd/main.go")).toBe("go-billing");
    expect(svc("c/src/A.java")).toBe("java-notify");
    expect(svc("d/src/A.kt")).toBe("kt-svc");
    expect(svc("e/Program.cs")).toBe("Ledger.Api");
    expect(svc("f/y.py")).toBe("web");
    expect(svc("g/z.py")).toBe("g");
  });
});

describe("serviceOf directories (default)", () => {
  it("names a service after its root directory (manifest or Dockerfile), skipping generic folder names", () => {
    const { dir, ctx } = makeCtx({
      "src/adservice/settings.gradle": `rootProject.name = "hipstershop"\n`,
      "src/adservice/src/main/java/A.java": "",
      "src/currencyservice/package.json": JSON.stringify({ name: "grpc-currency-service" }),
      "src/currencyservice/server.js": "",
      "src/shoppingassistantservice/Dockerfile": "FROM python\n",
      "src/shoppingassistantservice/app.py": "",
      "src/emailservice/requirements.txt": "grpcio\n",
      "src/emailservice/email_server.py": "",
      "src/cartservice/src/cartservice.csproj": "<Project/>",
      "src/cartservice/src/services/CartService.cs": "",
      "src/loose/thing.py": "",
      "protos/demo.proto": "",
    });
    const svc = (p: string) => ctx.serviceOf(join(dir, p));
    expect(svc("src/adservice/src/main/java/A.java")).toBe("adservice");
    expect(svc("src/currencyservice/server.js")).toBe("currencyservice");
    expect(svc("src/shoppingassistantservice/app.py")).toBe("shoppingassistantservice");
    expect(svc("src/emailservice/email_server.py")).toBe("emailservice");
    expect(svc("src/cartservice/src/services/CartService.cs")).toBe("cartservice");
    expect(svc("src/loose/thing.py")).toBe("loose");
    expect(svc("protos/demo.proto")).toBe("protos");
  });
  it("a manifest at the scan root names the service (the checkout dir name is arbitrary)", () => {
    const { dir, ctx } = makeCtx({ "package.json": JSON.stringify({ name: "@acme/web" }), "src/a.ts": "" });
    expect(ctx.serviceOf(join(dir, "src/a.ts"))).toBe("web");
  });
});

// ---------------------------------------------------------------- tree-sitter helpers per grammar

async function sitter(grammar: string, language: "py" | "go" | "java" | "kotlin" | "cs", source: string, env: Record<string, string> = {}) {
  const files: Record<string, string> = { ["src/f." + language]: source };
  if (Object.keys(env).length) files[".env"] = Object.entries(env).map(([k, v]) => `${k}=${v}`).join("\n") + "\n";
  const { dir, ctx } = makeCtx(files);
  const tree = (await createParser(grammar)).parse(source)!;
  return new SitterFile(ctx, join(dir, "src/f." + language), "src/f." + language, source, language, tree);
}

/** All call-like nodes, document order. */
function calls(f: SitterFile): SyntaxNode[] {
  const out: SyntaxNode[] = [];
  f.walk((n) => {
    if (f.isCall(n)) out.push(n);
  });
  return out;
}

describe("SitterFile helpers", () => {
  it("python: f-strings, concatenation, env defaults, kwargs, dict props, asNew over kwargs", async () => {
    const f = await sitter(
      "python",
      "py",
      [
        'BASE = "/api"',
        'a(f"{BASE}/orders/{order_id}")',
        'b(os.getenv("MISSING", "dflt") + "/x")',
        'c(os.environ["HOST"])',
        'd({"Bucket": "bk", **rest}, Key=1)',
        'e(PutObject(Bucket="b2"))',
        'g("/u/%s/%d" % (uid, 3))',
        'h("/v/{}/{name}".format(v, name="n"))',
      ].join("\n"),
      { HOST: "h1" },
    );
    const cs = calls(f).filter((n) => n.childForFieldName("function")!.type === "identifier" && n.childForFieldName("function")!.text.length === 1);
    const arg0 = (i: number) => f.view(f.call(cs[i])!.args[0]);
    expect(arg0(0).resolveString(f.ctx)).toMatchObject({ text: "/api/orders/${order_id}", notes: ["const BASE"], problems: ["identifier order_id is not a resolvable const"] });
    expect(arg0(1).resolveString(f.ctx)).toMatchObject({ text: "dflt/x", notes: ["fallback default used"] });
    expect(arg0(2).resolveString(f.ctx)).toMatchObject({ text: "h1", evidence: [".env:1"] });
    expect(arg0(2).envName()).toBe("HOST");
    const d = arg0(3);
    expect(d.isStringLike()).toBe(false);
    expect((d.prop("Bucket") as ReturnType<typeof f.view>).resolveString(f.ctx).text).toBe("bk");
    expect(d.prop("Other")).toBe("spread");
    expect(f.view(cs[3]).keyword("Key")?.text).toBe("1");
    const nw = arg0(4).asNew()!;
    expect(nw.name).toBe("PutObject");
    expect((nw.args[0].prop("Bucket") as ReturnType<typeof f.view>).resolveString(f.ctx).text).toBe("b2");
    expect(arg0(5).resolveString(f.ctx).text).toBe("/u/${uid}/3");
    expect(arg0(6).resolveString(f.ctx).text).toBe("/v/${v}/n");
    expect(f.loc(cs[1])).toMatchObject({ file: "src/f.py", line: 3, column: 1 });
  });

  it("go: Sprintf, consts, os.Getenv, composite literal props, call facts", async () => {
    const f = await sitter(
      "go",
      "go",
      [
        "package main",
        'import kafka "github.com/segmentio/kafka-go"',
        'const Topic = "orders.created"',
        "func main() {",
        '  w := kafka.NewWriter(kafka.WriterConfig{Topic: Topic})',
        '  http.Get(fmt.Sprintf("%s/billing/%d", os.Getenv("BASE"), id))',
        '  s3c.PutObject(ctx, &s3.PutObjectInput{Bucket: aws.String("b")})',
        "  w.WriteMessages(ctx)",
        "}",
      ].join("\n"),
    );
    const cs = calls(f);
    const get = cs.find((n) => f.chainText(n.childForFieldName("function")!) === "http.Get")!;
    expect(f.resolve(f.call(get)!.args[0])).toMatchObject({ text: "${BASE}/billing/${id}", problems: ["unresolved env var: BASE", "identifier id is not a resolvable const"] });
    const put = cs.find((n) => f.chainText(n.childForFieldName("function")!) === "s3c.PutObject")!;
    const nw = f.view(f.call(put)!.args[1]).asNew()!;
    expect(nw.name).toBe("PutObjectInput");
    expect((nw.args[0].prop("Bucket") as ReturnType<typeof f.view>).resolveString(f.ctx).text).toBe("b");
    const nwr = cs.find((n) => f.chainText(n.childForFieldName("function")!) === "kafka.NewWriter")!;
    expect((f.view(f.call(nwr)!.args[0]).prop("Topic") as ReturnType<typeof f.view>).resolveString(f.ctx)).toMatchObject({ text: "orders.created", notes: ["const Topic"] });

    const binding: LangBindingFact = { name: "kafka", module: "github.com/segmentio/kafka-go", importedName: "*", ctorArgs: [], origin: "import" };
    const w: LangBindingFact = { ...binding, name: "w", ctorName: "NewWriter", origin: "factory" };
    const facts = collectCallFacts(f, (root) => (root === "kafka" ? binding : root === "w" ? w : undefined));
    expect(facts.map((c) => [c.root, c.calleePath.join("."), c.loc.line])).toEqual([
      ["kafka", "NewWriter", 5],
      ["w", "WriteMessages", 8],
    ]);
  });

  it("java: text concat with static constants, System.getenv, String.format, new T(...)", async () => {
    const f = await sitter(
      "java",
      "java",
      [
        "class A {",
        '  static final String BASE = "/notifications";',
        "  void f() {",
        '    a(BASE + "/x");',
        '    b(System.getenv("NOPE"));',
        '    c(String.format("/orders/%s", id));',
        '    d(new ProducerRecord<>("payments.settled", k));',
        '    this.kafkaTemplate.send("t1", v);',
        "  }",
        "}",
      ].join("\n"),
    );
    const cs = calls(f);
    const byName = (n: string) => cs.find((c) => c.type === "method_invocation" && c.childForFieldName("name")!.text === n)!;
    expect(f.resolve(f.call(byName("a"))!.args[0])).toMatchObject({ text: "/notifications/x", notes: ["const BASE"] });
    expect(f.view(f.call(byName("b"))!.args[0]).envName()).toBe("NOPE");
    expect(f.resolve(f.call(byName("c"))!.args[0]).text).toBe("/orders/${id}");
    const nw = f.view(f.call(byName("d"))!.args[0]).asNew()!;
    expect(nw.name).toBe("ProducerRecord");
    expect(nw.args[0].resolveString(f.ctx).text).toBe("payments.settled");
    expect(f.call(byName("send"))!.chain).toMatchObject({ root: "this.kafkaTemplate", path: ["send"] });
  });

  it("kotlin: string templates, elvis defaults, named args", async () => {
    const f = await sitter(
      "kotlin",
      "kotlin",
      ['const val BASE = "/orders"', "fun f() {", '  a("$BASE/${id}")', '  b(System.getenv("X") ?: "d")', '  c(uri = "/u", 2)', "}"].join("\n"),
    );
    const cs = calls(f);
    const named = (n: string) => cs.find((c) => f.call(c)!.chain?.root === n)!;
    expect(f.resolve(f.call(named("a"))!.args[0]).text).toBe("/orders/${id}");
    expect(f.resolve(f.call(named("b"))!.args[0])).toMatchObject({ text: "d", notes: ["fallback default used"] });
    const c = f.call(named("c"))!;
    expect(c.kwargs.map(([k, v]) => [k, v.text])).toEqual([["uri", '"/u"']]);
    expect(c.args.map((a) => a.text)).toEqual(["2"]);
  });

  it("c#: interpolated/verbatim strings, ?? fallback, env, object initializer props", async () => {
    const f = await sitter(
      "c_sharp",
      "cs",
      [
        "class A {",
        '  const string Base = "/ledger";',
        "  void F() {",
        '    a($"{Base}/entries/{id}");',
        '    b(@"C:\\x");',
        '    c(Environment.GetEnvironmentVariable("URL") ?? "http://n/notifications");',
        '    d(new PutObjectRequest { BucketName = "bk" });',
        '    e(topic: "payments.settled");',
        "  }",
        "}",
      ].join("\n"),
    );
    const cs = calls(f);
    const byName = (n: string) => cs.find((c) => f.call(c)!.chain?.root === n)!;
    expect(f.resolve(f.call(byName("a"))!.args[0])).toMatchObject({ text: "/ledger/entries/${id}" });
    expect(f.resolve(f.call(byName("b"))!.args[0]).text).toBe("C:\\x");
    expect(f.resolve(f.call(byName("c"))!.args[0])).toMatchObject({ text: "http://n/notifications", notes: ["fallback default used"] });
    const nw = f.view(f.call(byName("d"))!.args[0]).asNew()!;
    expect(nw.name).toBe("PutObjectRequest");
    expect((nw.args[0].prop("BucketName") as ReturnType<typeof f.view>).resolveString(f.ctx).text).toBe("bk");
    expect(f.call(byName("e"))!.kwargs.map(([k]) => k)).toEqual(["topic"]);
  });
});

describe("factsToGraph", () => {
  it("emits proto-style rpc shapes and dynamic sinks", () => {
    const { ctx } = makeCtx({});
    const loc = { repo: "r", file: "a.go", line: 3, column: 2 };
    const base = { file: "/x/a.go", rel: "a.go", service: "go-billing", language: "go" as const, imports: [], bindings: [], creations: [], calls: [], routes: [], httpCalls: [], producers: [], consumers: [] };
    const res = factsToGraph(ctx, [
      {
        ...base,
        rpcServers: [{ service: "billing.Billing", method: "Charge", loc, framework: "grpc-go" }],
        rpcCalls: [{ service: null, method: null, confidence: "dynamic", loc, framework: "grpc-go" }],
        consumers: [{ system: "celery", topic: "send_email", confidence: "exact", loc, framework: "celery" }],
        httpCalls: [{ method: "GET", path: null, confidence: "dynamic", reason: "URL is not statically resolvable: u", loc, framework: "net/http" }],
      },
    ]);
    expect(res.edges.map((e) => e.id)).toEqual([
      "service:go-billing|http_call|http:ANY:<dynamic>",
      "queue:celery:send_email|consumes|service:go-billing",
      "grpc:billing.Billing/Charge|rpc_call|service:go-billing",
      "service:go-billing|rpc_call|grpc:<dynamic>",
    ]);
    expect(res.nodes.find((n) => n.id === "grpc:billing.Billing/Charge")).toMatchObject({ kind: "rpc", label: "Billing/Charge", service: "go-billing", layer: "domain" });
    expect(res.unresolved.map((u) => u.reason)).toEqual(["URL is not statically resolvable: u", "gRPC target not statically resolvable"]);
  });
});
