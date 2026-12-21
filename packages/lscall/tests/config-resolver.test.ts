import { join } from "node:path";
import { writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { Node, SyntaxKind } from "ts-morph";
import { buildConfigResolver, getConfig } from "../src/resolvers/config.js";
import { resolveString, tsFiles } from "../src/extractors/ts-shared.js";
import { tsKafkaExtractor } from "../src/extractors/ts-kafka.js";
import { tsHttpExtractor } from "../src/extractors/ts-http.js";
import { makeCtx } from "./helpers.js";

const TF = `
variable "orders_topic" {
  description = "topic"
  type        = string
  default     = "orders.created"
}

variable "no_default" {
  type = string
}

variable "interp" {
  default = "\${var.x}-y"
}

output "billing_url" {
  value = "http://billing:8080"
}

locals {
  bucket_name = "uploads-bucket"
  nested = {
    inner = "skip-me"
  }
}
`;

const K8S = `apiVersion: v1
kind: ConfigMap
metadata:
  name: cfg
data:
  PAYMENTS_URL: http://payments:80
  SHARED: from-k8s
---
apiVersion: apps/v1
kind: Deployment
metadata:
  name: d
spec:
  template:
    spec:
      containers:
        - name: app
          env:
            - name: DEPLOY_TOPIC
              value: deploy.topic
            - name: SECRET
              valueFrom:
                secretKeyRef: { name: s, key: k }
---
apiVersion: batch/v1
kind: CronJob
metadata:
  name: c
spec:
  jobTemplate:
    spec:
      template:
        spec:
          containers:
            - name: job
              env:
                - name: CRON_VAR
                  value: "cron"
`;

const COMPOSE = `services:
  a:
    environment:
      MAP_KEY: map-value
      NUM: 42
      INTERP: \${HOST:-localhost}:9000
      BAD: \${NOPE}
  b:
    environment:
      - LIST_KEY=list-value
      - NOEQ
      - SHARED=from-compose
`;

describe("config resolver sources", () => {
  it("parses .env, compose (map+list), k8s (multi-doc), terraform with UPPER_SNAKE", () => {
    const { dir, ctx } = makeCtx({
      "svc/.env": "A=1\nexport B='two' # c\nEMPTY=\n",
      "svc/a.ts": "",
      "docker-compose.yml": COMPOSE,
      "k8s/app.yaml": K8S,
      "infra/main.tf": TF,
    });
    const c = buildConfigResolver(ctx);
    const from = join(dir, "svc/a.ts");
    expect(c.lookup("A", from)).toMatchObject({ value: "1", kind: "env", file: "svc/.env", line: 1, conflicts: [] });
    expect(c.lookup("B", from)).toMatchObject({ value: "two", line: 2 });
    expect(c.lookup("EMPTY", from)).toBeUndefined();

    expect(c.lookup("MAP_KEY", from)).toMatchObject({ value: "map-value", kind: "compose", file: "docker-compose.yml", line: 4 });
    expect(c.lookup("NUM", from)?.value).toBe("42");
    expect(c.lookup("INTERP", from)?.value).toBe("localhost:9000");
    expect(c.lookup("BAD", from)).toBeUndefined();
    expect(c.lookup("LIST_KEY", from)).toMatchObject({ value: "list-value", kind: "compose", line: 10 });
    expect(c.lookup("NOEQ", from)).toBeUndefined();

    expect(c.lookup("PAYMENTS_URL", from)).toMatchObject({ value: "http://payments:80", kind: "k8s", file: "k8s/app.yaml", line: 6 });
    expect(c.lookup("DEPLOY_TOPIC", from)).toMatchObject({ value: "deploy.topic", kind: "k8s", line: 20 });
    expect(c.lookup("SECRET", from)).toBeUndefined();
    expect(c.lookup("CRON_VAR", from)?.value).toBe("cron");

    expect(c.lookup("orders_topic", from)).toMatchObject({ value: "orders.created", kind: "terraform", file: "infra/main.tf", line: 5 });
    expect(c.lookup("ORDERS_TOPIC", from)).toMatchObject({ value: "orders.created", kind: "terraform", line: 5 });
    expect(c.lookup("no_default", from)).toBeUndefined();
    expect(c.lookup("interp", from)).toBeUndefined();
    expect(c.lookup("BILLING_URL", from)?.value).toBe("http://billing:8080");
    expect(c.lookup("BUCKET_NAME", from)?.value).toBe("uploads-bucket");
    expect(c.lookup("inner", from)).toBeUndefined();
  });

  it("precedence: --env > .env walk > compose > k8s > terraform", () => {
    const base = {
      "p/sub/a.ts": "",
      "docker-compose.yaml": "services:\n  x:\n    environment:\n      SHARED: compose\n      C: compose\n",
      "k8s.yaml": "apiVersion: v1\nkind: ConfigMap\ndata:\n  SHARED: k8s\n  C: k8s\n  K: k8s\n",
      "main.tf": 'locals {\n  shared = "tf"\n  k = "tf"\n  t = "tf"\n}\n',
      "p/.env": "SHARED=env\n",
      "extra.env": "SHARED=cli\n",
    };
    const { dir, ctx } = makeCtx(base);
    const from = join(dir, "p/sub/a.ts");
    const c = buildConfigResolver(ctx, { extraEnvFiles: [join(dir, "extra.env")] });
    expect(c.lookup("SHARED", from)).toMatchObject({ value: "cli", kind: "env", file: "extra.env" });
    expect(buildConfigResolver(ctx).lookup("SHARED", from)).toMatchObject({ value: "env", file: "p/.env" });
    expect(c.lookup("C", from)?.kind).toBe("compose");
    expect(c.lookup("K", from)?.kind).toBe("k8s");
    expect(c.lookup("T", from)?.kind).toBe("terraform");
  });

  it(".env walk: nearest .env first (whole walk), then .env.example / .env.*", () => {
    const { dir, ctx } = makeCtx({
      "p/.env": "X=root-env\n",
      "p/sub/.env.example": "X=sub-example\nY=sub-example\n",
      "p/sub/.env.local": "Y=sub-local\n",
      "p/sub/a.ts": "",
    });
    const c = buildConfigResolver(ctx);
    const from = join(dir, "p/sub/a.ts");
    expect(c.lookup("X", from)).toMatchObject({ value: "root-env", file: "p/.env", conflicts: [] });
    const y = c.lookup("Y", from)!;
    expect(y).toMatchObject({ value: "sub-example", file: "p/sub/.env.example" });
    expect(y.conflicts.map((e) => [e.file, e.value])).toEqual([["p/sub/.env.local", "sub-local"]]);
  });

  it("reports conflicts within a tier (first by file/line wins)", () => {
    const { dir, ctx } = makeCtx({
      "a/k.yaml": "apiVersion: v1\nkind: ConfigMap\ndata:\n  T: one\n",
      "b/k.yaml": "apiVersion: v1\nkind: ConfigMap\ndata:\n  T: two\n---\napiVersion: v1\nkind: ConfigMap\ndata:\n  T: one\n",
      "x.ts": "",
    });
    const hit = buildConfigResolver(ctx).lookup("T", join(dir, "x.ts"))!;
    expect(hit).toMatchObject({ value: "one", file: "a/k.yaml" });
    expect(hit.conflicts).toEqual([{ key: "T", value: "two", kind: "k8s", file: "b/k.yaml", line: 4 }]);
  });

  it("ignores malformed files without throwing", () => {
    const { dir, ctx } = makeCtx({
      "docker-compose.yml": "services: [\n  : : :\n",
      "bad.yaml": "apiVersion: v1\nkind: ConfigMap\ndata: {{ .Values.x }}\n",
      "helm.yaml": "apiVersion: v1\nkind: ConfigMap\ndata:\n  {{- range . }}\n",
      "broken.tf": 'variable "x" {\n  default = "unterminated\n',
      "ok.tf": 'variable "good" {\n  default = "yes"\n}\n',
      "x.ts": "",
    });
    const c = buildConfigResolver(ctx);
    expect(c.lookup("GOOD", join(dir, "x.ts"))?.value).toBe("yes");
    expect(c.entries().map((e) => e.key)).toEqual(["GOOD", "good"]);
  });

  it("is deterministic and entries() are sorted by (key, tier, file, line)", () => {
    const files = {
      ".env": "Z=1\nA=env\n",
      "main.tf": 'locals {\n  a = "tf"\n}\n',
      "k.yaml": "apiVersion: v1\nkind: ConfigMap\ndata:\n  A: k8s\n",
      "compose.yml": "services:\n  s:\n    environment: [A=compose]\n",
    };
    const e1 = buildConfigResolver(makeCtx(files).ctx).entries();
    const e2 = buildConfigResolver(makeCtx(files).ctx).entries();
    expect(e1).toEqual(e2);
    expect(e1.map((e) => `${e.key}:${e.kind}`)).toEqual(["A:env", "A:compose", "A:k8s", "A:terraform", "Z:env", "a:terraform"]);
  });

  it("getConfig caches per context and honours ctx.config", () => {
    const { ctx } = makeCtx({ ".env": "A=1\n" });
    expect(getConfig(ctx)).toBe(getConfig(ctx));
    const custom = buildConfigResolver(ctx);
    expect(getConfig({ ...ctx, config: custom })).toBe(custom);
  });
});

function firstArg(ctx: ReturnType<typeof makeCtx>["ctx"], callee = "use") {
  const call = tsFiles(ctx)
    .flatMap((sf) => sf.getDescendantsOfKind(SyntaxKind.CallExpression))
    .find((c) => c.getExpression().getText() === callee)!;
  return call.getArguments()[0] as Node;
}

describe("resolveString with config", () => {
  it("env hit => note + evidence (inferred)", () => {
    const { ctx } = makeCtx({ "s/.env": "\nURL=http://x\n", "s/a.ts": "use(process.env.URL + '/p');" });
    const r = resolveString(ctx, firstArg(ctx));
    expect(r).toEqual({ text: "http://x/p", notes: ["process.env.URL from s/.env"], problems: [], evidence: ["s/.env:2"] });
  });

  it("terraform hit => evidence only, no note (exact-eligible)", () => {
    const { ctx } = makeCtx({ "infra/vars.tf": 'variable "orders_topic" {\n  default = "orders.created"\n}\n', "s/a.ts": "use(process.env.ORDERS_TOPIC);" });
    const r = resolveString(ctx, firstArg(ctx));
    expect(r).toEqual({ text: "orders.created", notes: [], problems: [], evidence: ["infra/vars.tf:2"] });
  });

  it("miss => problem 'unresolved env var: X'", () => {
    const { ctx } = makeCtx({ "s/a.ts": "use(process.env.STRIPE_WEBHOOK_URL);" });
    const r = resolveString(ctx, firstArg(ctx));
    expect(r.problems).toEqual(["unresolved env var: STRIPE_WEBHOOK_URL"]);
    expect(r.text).toBe("${STRIPE_WEBHOOK_URL}");
  });

  it("conflicts add a note", () => {
    const { ctx } = makeCtx({
      "a.yaml": "apiVersion: v1\nkind: ConfigMap\ndata:\n  T: one\n",
      "b.yaml": "apiVersion: v1\nkind: ConfigMap\ndata:\n  T: two\n",
      "s/a.ts": "use(process.env.T);",
    });
    const r = resolveString(ctx, firstArg(ctx));
    expect(r.text).toBe("one");
    expect(r.notes).toEqual(["conflicting values for T (a.yaml, b.yaml)"]);
    expect(r.evidence).toEqual(["a.yaml:4"]);
  });

  it("config.get / configService.get<string> / destructured process.env", () => {
    const { ctx } = makeCtx({
      ".env": "A=alpha\nB=beta\nC=gamma\n",
      "main.tf": 'locals {\n  orders_topic = "t"\n}\n',
      "a.ts": [
        "use(config.get('A'));",
        "class S { constructor(private configService: any) {} m() { use(this.configService.get<string>('B')); } }",
        "const { C, D = 'dflt', E } = process.env;",
        "use(C); use(D); use(E);",
        "use(config.get('ordersTopic'));",
      ].join("\n"),
    });
    const calls = tsFiles(ctx)
      .flatMap((sf) => sf.getDescendantsOfKind(SyntaxKind.CallExpression))
      .filter((c) => c.getExpression().getText() === "use");
    const rs = calls.map((c) => resolveString(ctx, c.getArguments()[0]));
    expect(rs.map((r) => r.text)).toEqual(["alpha", "beta", "gamma", "dflt", "${E}", "t"]);
    expect(rs[0].notes).toEqual(["config A from .env"]);
    expect(rs[2].notes).toEqual(["process.env.C from .env"]);
    expect(rs[2].evidence).toEqual([".env:3"]);
    expect(rs[3].notes).toEqual(["fallback default used"]);
    expect(rs[4].problems).toEqual(["unresolved env var: E"]);
    expect(rs[5]).toMatchObject({ notes: [], evidence: ["main.tf:2"] });
  });
});

describe("extractors record resolvedFrom", () => {
  it("kafka topic from terraform is exact with resolvedFrom", async () => {
    const { ctx } = makeCtx({
      "infra/main.tf": 'variable "orders_topic" {\n  default = "orders.created"\n}\n',
      "p/a.ts": "producer.send({ topic: process.env.ORDERS_TOPIC, messages: [] });\nproducer.send({ topic: 'lit', messages: [] });\nproducer.send({ topic: process.env.NOPE, messages: [] });",
    });
    const r = await tsKafkaExtractor.extract(ctx);
    const e = r.edges.find((x) => x.target === "kafka:orders.created")!;
    expect(e).toMatchObject({ confidence: "exact", resolvedFrom: ["infra/main.tf:2"] });
    expect(e.ambiguityReason).toBeUndefined();
    expect(r.edges.find((x) => x.target === "kafka:lit")!.resolvedFrom).toBeUndefined();
    expect(r.edges.find((x) => x.target === "kafka:<dynamic>")!.ambiguityReason).toMatch(/unresolved env var: NOPE/);
  });

  it("http base URL from .env is inferred with resolvedFrom", async () => {
    const { ctx } = makeCtx({ "web/.env": "API=http://api\n", "web/a.ts": "fetch(`${process.env.API}/orders`, { method: 'POST' });" });
    const r = await tsHttpExtractor.extract(ctx);
    expect(r.edges[0]).toMatchObject({ target: "http:POST:/orders", confidence: "inferred", resolvedFrom: ["web/.env:1"] });
  });

  it("--env file outside the scan root is honoured", () => {
    const { dir, ctx } = makeCtx({ "a.ts": "" });
    const other = makeCtx({}).dir;
    writeFileSync(join(other, "prod.env"), "Q=from-cli\n");
    const c = buildConfigResolver(ctx, { extraEnvFiles: [join(other, "prod.env")] });
    expect(c.lookup("Q", join(dir, "a.ts"))?.value).toBe("from-cli");
  });
});

describe("config resolver: workload scoping & placeholders", () => {
  const deploy = (name: string, key: string, value: string) =>
    `apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: ${name}\nspec:\n  template:\n    spec:\n      containers:\n        - name: server\n          env:\n            - name: ${key}\n              value: "${value}"\n`;
  it("Deployment/compose env prefers the consuming service's own workload", () => {
    const { ctx, dir } = makeCtx({
      "k8s/cart.yaml": deploy("cartservice", "TABLE", "carts"),
      "k8s/catalog.yaml": deploy("productcatalogservice", "TABLE", "products"),
      "k8s/assistant.yaml": deploy("shoppingassistantservice", "ONLY_ASSISTANT", "x"),
      "k8s/cm.yaml": "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: shared\ndata:\n  SHARED: s\n",
      "docker-compose.yml": "services:\n  cartservice:\n    environment:\n      COMPOSED: c\n",
      "src/productcatalogservice/main.go": "",
      "src/cartservice/main.go": "",
    });
    const c = buildConfigResolver(ctx);
    const catalog = join(dir, "src/productcatalogservice/main.go");
    const cart = join(dir, "src/cartservice/main.go");
    expect(c.lookup("TABLE", catalog)).toMatchObject({ value: "products", file: "k8s/catalog.yaml", conflicts: [] });
    expect(c.lookup("TABLE", cart)).toMatchObject({ value: "carts", file: "k8s/cart.yaml", conflicts: [] });
    // only another workload defines it: resolved, but flagged (consumers demote it to inferred)
    expect(c.lookup("ONLY_ASSISTANT", catalog)).toMatchObject({ value: "x", foreignWorkloads: ["shoppingassistantservice"] });
    expect(c.lookup("COMPOSED", catalog)?.foreignWorkloads).toEqual(["cartservice"]);
    expect(c.lookup("COMPOSED", cart)).toMatchObject({ value: "c" });
    expect(c.lookup("COMPOSED", cart)?.foreignWorkloads).toBeUndefined();
    expect(c.lookup("SHARED", catalog)?.value).toBe("s"); // ConfigMaps are not workload-scoped
  });
  it("template placeholders are not values", () => {
    const { ctx, dir } = makeCtx({
      "k8s/a.yaml": deploy("svc", "T", "ALLOYDB_TABLE_NAME_VAL"),
      ".env": "A=<your-key>\nB=CHANGEME\nC=real\n",
      "svc/main.go": "",
    });
    const c = buildConfigResolver(ctx);
    const from = join(dir, "svc/main.go");
    expect(c.lookup("T", from)).toBeUndefined();
    expect(c.lookup("A", from)).toBeUndefined();
    expect(c.lookup("B", from)).toBeUndefined();
    expect(c.lookup("C", from)?.value).toBe("real");
  });
});
