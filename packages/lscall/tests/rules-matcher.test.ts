import { describe, expect, it } from "vitest";
import { rulesExtractor } from "../src/extractors/rules.js";
import { getTsFacts } from "../src/extractors/ts-facts.js";
import { validatePack, type RulePack } from "../src/rules/schema.js";
import { createContext } from "../src/scan/context.js";
import { makeCtx } from "./helpers.js";

const PACK_YAML = {
  pack: "test",
  version: "1.0.0",
  rules: [
    {
      id: "stripe-sdk",
      layer: "saas",
      nodeKind: "external_api",
      edgeKind: "http_call",
      confidence: "exact",
      match: { importPrefix: "stripe", callPattern: "*.*" },
      target: { idTemplate: "saas:stripe", label: "Stripe API" },
    },
    {
      id: "s3-put",
      layer: "cloud",
      nodeKind: "cloud_resource",
      edgeKind: "writes_to",
      confidence: "exact",
      match: { importPrefix: "@aws-sdk/client-s3", constructor: "S3Client", callPattern: "send", argNew: { index: 0, name: ["PutObjectCommand"] } },
      capture: { bucket: "arg0.Bucket" },
      target: { idTemplate: "cloud:s3:{bucket}", fallbackIdTemplate: "cloud:s3", label: "S3 {bucket}" },
    },
    {
      id: "bullmq-queue",
      layer: "messaging",
      nodeKind: "queue",
      edgeKind: "publishes",
      confidence: "exact",
      match: { on: "new", importPrefix: "bullmq", constructor: "Queue" },
      capture: { name: "ctorArg0" },
      target: { idTemplate: "queue:bullmq:{name}" },
    },
    {
      id: "pg-query",
      layer: "data",
      nodeKind: "table",
      edgeKind: "queries",
      confidence: "exact",
      match: { importPrefix: "pg", constructor: ["Pool", "Client"], callPattern: "query", argLiteral: { index: 0 } },
      capture: { table: "arg0|sqlTable|lower" },
      target: { idTemplate: "db:sql:{table}" },
    },
    {
      id: "sentry",
      layer: "telemetry",
      nodeKind: "telemetry",
      edgeKind: "uses",
      confidence: "exact",
      match: { on: "import", importPrefix: "@sentry/" },
      target: { idTemplate: "telemetry:sentry", label: "Sentry ({module})" },
    },
  ],
};

function packs(): RulePack[] {
  const r = validatePack(JSON.parse(JSON.stringify(PACK_YAML)), "test");
  expect(r.errors).toEqual([]);
  return [{ ...r.pack!, source: "test" }];
}

function run(files: Record<string, string>) {
  const { ctx } = makeCtx({ "package.json": JSON.stringify({ name: "@acme/api" }), ...files });
  ctx.rulePacks = packs();
  return { ctx, res: rulesExtractor.extract(ctx) as ReturnType<typeof import("../src/rules/matcher.js").matchRules> };
}

describe("rule matcher", () => {
  it("returns empty without packs", () => {
    const { ctx } = makeCtx({ "a.ts": `import Stripe from "stripe"; new Stripe("k").charges.create();` });
    expect(rulesExtractor.extract(ctx)).toEqual({ nodes: [], edges: [], filesScanned: 0, unresolved: [] });
  });

  it("Stripe: new Stripe(key) + stripe.paymentIntents.create()", () => {
    const { res } = run({
      "src/pay.ts": `import Stripe from "stripe";\nconst stripe = new Stripe(process.env.STRIPE_KEY!);\nexport async function pay() {\n  await stripe.paymentIntents.create({ amount: 1 });\n  stripe.on("x");\n}\n`,
    });
    expect(res.edges).toEqual([
      {
        id: "service:api|http_call|saas:stripe",
        source: "service:api",
        target: "saas:stripe",
        kind: "http_call",
        confidence: "exact",
        locations: [{ repo: expect.any(String), file: "src/pay.ts", line: 4, column: 9 }],
        layer: "saas",
        rule: "test/stripe-sdk",
      },
    ]);
    const n = res.nodes.find((x) => x.id === "saas:stripe")!;
    expect(n).toMatchObject({ kind: "external_api", label: "Stripe API", service: "stripe", layer: "saas", meta: { rule: "test/stripe-sdk" } });
    expect(res.nodes.find((x) => x.id === "service:api")).toBeTruthy();
  });

  it("S3: s3.send(new PutObjectCommand({ Bucket: 'invoices' })) incl. this.s3 class field and fallback", () => {
    const { res } = run({
      "src/store.ts": [
        `import { S3Client, PutObjectCommand } from "@aws-sdk/client-s3";`,
        `const BUCKET = "archive";`,
        `const s3 = new S3Client({ region: "eu-west-1" });`,
        `export const put = () => s3.send(new PutObjectCommand({ Bucket: "invoices", Key: "k" }));`,
        `class Repo {`,
        `  private client = new S3Client({});`,
        `  save() { return this.client.send(new PutObjectCommand({ Bucket: BUCKET })); }`,
        `  other(params: any) { return this.client.send(new PutObjectCommand(params)); }`,
        `  none() { return this.client.send(new PutObjectCommand({ Key: "k" })); }`,
        `}`,
      ].join("\n"),
    });
    const byTarget = Object.fromEntries(res.edges.map((e) => [e.target, e]));
    expect(byTarget["cloud:s3:invoices"]).toMatchObject({ confidence: "exact", kind: "writes_to", layer: "cloud" });
    expect(byTarget["cloud:s3:archive"]).toMatchObject({ confidence: "inferred" });
    expect(byTarget["cloud:s3:<dynamic>"]).toMatchObject({ confidence: "dynamic" });
    expect(byTarget["cloud:s3"]).toMatchObject({ confidence: "exact" });
    expect(res.nodes.find((n) => n.id === "cloud:s3:invoices")).toMatchObject({ label: "S3 invoices", service: "s3" });
  });

  it("unresolved process.env bucket => <dynamic> + reason + unresolved entry", () => {
    const { res } = run({
      "src/a.ts": `import { S3Client, PutObjectCommand } from "@aws-sdk/client-s3";\nconst s3 = new S3Client({});\ns3.send(new PutObjectCommand({ Bucket: process.env.UPLOAD_BUCKET }));\n`,
    });
    expect(res.edges).toHaveLength(1);
    expect(res.edges[0]).toMatchObject({ target: "cloud:s3:<dynamic>", confidence: "dynamic", ambiguityReason: "unresolved env var: UPLOAD_BUCKET" });
    expect(res.nodes.find((n) => n.id === "cloud:s3:<dynamic>")).toMatchObject({ confidence: "dynamic", label: "S3 <dynamic>" });
    expect(res.unresolved).toEqual([{ file: "src/a.ts", line: 3, reason: "unresolved env var: UPLOAD_BUCKET" }]);
  });

  it("BullMQ: on: new with ctorArg0 capture (assigned and unassigned)", () => {
    const { res } = run({
      "src/q.ts": `import { Queue, Worker } from "bullmq";\nexport const emails = new Queue("emails");\nexport default new Queue("sms", {});\nnew Worker("emails", async () => {});\n`,
    });
    expect(res.edges.map((e) => [e.target, e.locations[0].line])).toEqual([
      ["queue:bullmq:emails", 2],
      ["queue:bullmq:sms", 3],
    ]);
  });

  it("pg: pool.query(sql) with sqlTable; non-string args do not match", () => {
    const { res } = run({
      "src/db.ts": [
        `import { Pool } from "pg";`,
        `const pool = new Pool();`,
        `pool.query("SELECT * FROM Users WHERE id = $1", [1]);`,
        "pool.query(`INSERT INTO orders (id) VALUES (${1})`);",
        `pool.query({ text: "SELECT 1" });`,
      ].join("\n"),
    });
    expect(res.edges.map((e) => [e.target, e.confidence])).toEqual([
      ["db:sql:users", "exact"],
      ["db:sql:orders", "exact"],
    ]);
  });

  it("on: import for @sentry/node; require() styles", () => {
    const { res } = run({
      "src/a.ts": `import * as Sentry from "@sentry/node";\nimport "@sentry/tracing";\nSentry.init({});\n`,
      "src/b.js": [
        `const Stripe = require("stripe");`,
        `const stripe = Stripe("sk");`,
        `stripe.customers.create({});`,
        `const { Queue } = require("bullmq");`,
        `const q = new Queue("jobs");`,
        `const other = require("stripe")("k");`,
        `other.refunds.create();`,
      ].join("\n"),
    });
    expect(res.edges.map((e) => `${e.locations[0].file}:${e.locations[0].line} ${e.target}`)).toEqual([
      "src/a.ts:1 telemetry:sentry",
      "src/a.ts:2 telemetry:sentry",
      "src/b.js:5 queue:bullmq:jobs",
      "src/b.js:3 saas:stripe",
      "src/b.js:7 saas:stripe",
    ]);
    expect(res.nodes.find((n) => n.id === "telemetry:sentry")!.label).toBe("Sentry (@sentry/node)");
  });

  it("facts: derived bindings, scoping and calleePath through intermediate calls", () => {
    const { ctx } = makeCtx({
      "a.ts": [
        `import { MongoClient } from "mongodb";`,
        `const client = new MongoClient("mongodb://x");`,
        `const db = client.db("app");`,
        `db.collection("users").find({});`,
        `function f() { const db = makeDb(); db.collection("x").find(); }`,
      ].join("\n"),
    });
    const ff = getTsFacts(ctx).files[0];
    expect(ff.bindings.map((b) => [b.name, b.origin, b.ctorName])).toEqual([
      ["MongoClient", "import", undefined],
      ["client", "new", "MongoClient"],
      ["db", "derived", "MongoClient"],
    ]);
    expect(ff.calls.map((c) => [c.root, c.calleePath.join("."), c.loc.line])).toEqual([
      ["MongoClient", "", 2],
      ["client", "db", 3],
      ["db", "collection.find", 4],
      ["db", "collection", 4],
    ]);
    expect(getTsFacts(ctx)).toBe(getTsFacts(ctx));
  });

  it("is deterministic across runs", () => {
    const files = {
      "src/a.ts": `import Stripe from "stripe";\nimport * as Sentry from "@sentry/node";\nconst s = new Stripe("k");\ns.charges.create();\nimport { Pool } from "pg";\nconst p = new Pool();\np.query("select * from t");\n`,
    };
    const { dir } = makeCtx(files);
    const once = () => {
      const ctx = createContext([dir]);
      ctx.rulePacks = packs();
      return JSON.stringify(rulesExtractor.extract(ctx));
    };
    const a = once();
    expect(a).toContain("db:sql:t");
    expect(once()).toBe(a);
  });
});
