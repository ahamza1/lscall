import { describe, expect, it } from "vitest";
import { consumers, reasonOf, routes, scanIac } from "./helpers/iac.js";

// Serverless Framework: HTTP routes and event sources of functions.

const HANDLER = "export const list = async () => ({ statusCode: 200 });";
const svc = (yml: string, more: Record<string, string> = {}) => scanIac({ "orders/package.json": '{"name":"orders"}', "orders/src/h.ts": HANDLER, "orders/serverless.yml": yml, ...more });
const HEAD = "service: orders\nprovider: { name: aws, runtime: nodejs20.x }\n";
const fn = (events: string, head = HEAD) => `${head}functions:\n  f:\n    handler: src/h.list\n    events:\n${events.split("\n").map((l) => `      ${l}`).join("\n")}\n`;

describe("serverless http events", () => {
  it("string, map, wildcard and greedy forms", async () => {
    const { graph } = await svc(fn(`- http: GET /a/{id}
- http: { path: b, method: post, cors: true }
- http:
    path: /files/{proxy+}
    method: any
- httpApi: 'PUT /c'
- httpApi: { method: DELETE, path: '/d/{id}' }
- httpApi: '*'
- httpApi: { method: '*', path: /e }
- schedule: rate(5 minutes)
- websocket: $connect`));
    expect(routes(graph)).toEqual(["ANY /e > orders", "ANY /files/{proxy} > orders", "ANY /{wildcard} > orders", "DELETE /d/{id} > orders", "GET /a/{id} > orders", "POST /b > orders", "PUT /c > orders"]);
    expect(consumers(graph)).toEqual([]);
    expect(graph.nodesById["http:GET:/a/{id}"].meta).toMatchObject({ method: "GET", handler: "src/h.list" });
  });

  it("base path declared in the file, variables in paths", async () => {
    const { graph, unresolved } = await svc(fn("- http: GET /x\n- httpApi: 'GET /${self:custom.v}/y'\n- http: 'GET /${opt:v, ''v9''}/z'\n- http: 'GET /${ssm:/v}/w'\n- http: '${ssm:/all}'", `${HEAD}custom: { v: v2, customDomain: { domainName: api.x.io, basePath: shop } }\n`));
    expect(routes(graph)).toEqual(["GET /shop/v2/y > orders", "GET /shop/x > orders", "~GET /shop/v9/z > orders", "~GET /shop/{ssm_v}/w > orders"]);
    expect(unresolved.map((u) => u.reason)).toEqual([expect.stringContaining("ssm:/v"), expect.stringContaining("ssm:/all")]);
  });

  it("JSON configuration and functions from included files", async () => {
    const json = await scanIac({ "a/package.json": '{"name":"a"}', "a/serverless.json": JSON.stringify({ service: "a", provider: { name: "aws" }, functions: { f: { handler: "x.y", events: [{ http: { path: "j", method: "get" } }] } } }) });
    expect(routes(json.graph)).toEqual(["GET /j > a"]);
    const inc = await svc(`${HEAD}functions:\n  - \${file(fns/one.yml)}\n  - \${file(fns/two.yml):functions}\n  - \${file(fns/missing.yml)}\n`, {
      "orders/fns/one.yml": "one:\n  handler: src/h.list\n  events:\n    - http: GET /one\n",
      "orders/fns/two.yml": "functions:\n  two:\n    handler: src/h.list\n    events: ${file(fns/events.yml)}\n",
      "orders/fns/events.yml": "- http: GET /two\n",
    });
    expect(routes(inc.graph)).toEqual(["GET /one > orders", "GET /two > orders"]);
    expect(inc.unresolved.map((u) => u.reason)).toEqual([expect.stringContaining("fns/missing.yml")]);
  });
});

describe("serverless event sources", () => {
  it("every source with literal names and ARNs", async () => {
    const { graph } = await svc(fn(`- sqs: arn:aws:sqs:eu-west-1:123456789012:orders-q
- sqs: { arn: 'arn:aws:sqs:\${aws:region}:\${aws:accountId}:orders-q2', batchSize: 1 }
- sns: order-topic
- sns: arn:aws:sns:eu-west-1:1:arn-topic
- sns: { topicName: named, arn: 'arn:aws:sns:x:1:named' }
- stream: arn:aws:kinesis:eu-west-1:1:stream/clicks
- stream: { type: dynamodb, arn: 'arn:aws:dynamodb:eu-west-1:1:table/Orders/stream/2024-01-01T00:00:00.000' }
- eventBridge: { eventBus: shop-bus, pattern: { source: [a] } }
- eventBridge: { eventBus: 'arn:aws:events:x:1:event-bus/arn-bus', pattern: { source: [a] } }
- eventBridge: { pattern: { source: [a] } }
- eventBridge: { schedule: rate(1 hour) }
- s3: photos
- msk: { arn: 'arn:aws:kafka:x:1:cluster/c/u', topic: msk.t }
- kafka: { bootstrapServers: ['b:9092'], topic: self.t }
- rabbitmq: { arn: 'arn:aws:mq:x', queue: rq }
- activemq: { arn: 'arn:aws:mq:x', queue: aq }`));
    expect(consumers(graph)).toEqual([
      "cloud:s3:photos", "db:dynamodb:orders", "kafka:msk.t", "kafka:self.t", "queue:eventbridge:arn-bus", "queue:eventbridge:default", "queue:eventbridge:shop-bus", "queue:jms:aq",
      "queue:kinesis:clicks", "queue:rabbitmq:rq", "queue:sns:arn-topic", "queue:sns:named", "queue:sns:order-topic", "queue:sqs:orders-q", "queue:sqs:orders-q2",
    ].map((x) => `${x} > orders`));
  });

  it("references to resources of the same file", async () => {
    const { graph } = await svc(`${fn(`- sqs: { arn: !GetAtt Jobs.Arn }
- sqs: { arn: { Fn::GetAtt: [Unnamed, Arn] } }
- sns: { arn: !Ref Topic, topicName: evt }
- sns: !Ref Topic
- sqs: !Sub 'arn:aws:sqs:\${AWS::Region}:\${AWS::AccountId}:\${self:custom.q}'
- sqs: { arn: { Fn::Join: [':', ['arn:aws:sqs', !Ref AWS::Region, !Ref AWS::AccountId, joined]] } }
- stream: { type: dynamodb, arn: !GetAtt Table.StreamArn }`, `${HEAD}custom: { q: sub-q }\n`)}resources:
  Resources:
    Jobs: { Type: AWS::SQS::Queue, Properties: { QueueName: "jobs-\${self:provider.stage, 'dev'}" } }
    Unnamed: { Type: AWS::SQS::Queue }
    Topic: { Type: AWS::SNS::Topic, Properties: { TopicName: evt } }
    Table: { Type: AWS::DynamoDB::Table, Properties: { TableName: carts } }
`);
    expect(consumers(graph)).toEqual(["db:dynamodb:carts > orders", "queue:sns:evt > orders", "queue:sqs:joined > orders", "queue:sqs:sub-q > orders", "~queue:sqs:Unnamed > orders", "~queue:sqs:jobs-dev > orders"]);
    expect(reasonOf(graph, "queue:sqs:Unnamed")).toContain("generated physical name");
  });

  it("variables: self, stage, opt, env, file, param; cycles and unknown values are dynamic", async () => {
    const { graph, unresolved } = await svc(fn(`- sns: \${self:custom.lit}
- sns: a-\${self:provider.stage}
- sns: b-\${opt:stage, 'qa'}
- sns: \${env:TOPIC}
- sns: \${self:custom.byStage.\${sls:stage}.topic}
- sns: \${file(./cfg.\${self:provider.stage}.yml):topics.0}
- sns: \${self:custom.viaDefault}
- sns: \${self:custom.loopA}
- sns: \${ssm:/topic}`, `service: orders
provider: { name: aws, stage: prod }
custom:
  lit: lit-topic
  byStage: { prod: { topic: staged } }
  viaDefault: "\${ssm:/x, self:custom.lit}"
  loopA: "\${self:custom.loopB}"
  loopB: "\${self:custom.loopA}"
`), { "orders/.env": "TOPIC=env-topic\n", "orders/cfg.prod.yml": "topics: [from-file]\n" });
    expect(consumers(graph)).toEqual(["queue:sns:lit-topic", "?queue:sns:<dynamic>", "~queue:sns:a-prod", "~queue:sns:b-qa", "~queue:sns:env-topic", "~queue:sns:from-file", "~queue:sns:staged"].map((x) => `${x} > orders`).sort());
    expect(Object.values(graph.edgesById).find((e) => e.source === "queue:sns:env-topic")!.resolvedFrom).toEqual(["orders/.env:1"]);
    expect(unresolved.map((u) => u.reason).join("\n")).toMatch(/circular[\s\S]*ssm|ssm[\s\S]*circular/);
  });

  it("raw resources may subscribe the functions", async () => {
    const { graph } = await svc(`${fn("- http: GET /x")}resources:
  - Resources:
      Q: { Type: AWS::SQS::Queue, Properties: { QueueName: q } }
  - Resources:
      Sub: { Type: AWS::SNS::Subscription, Properties: { Protocol: lambda, TopicArn: 'arn:aws:sns:x:1:t', Endpoint: !GetAtt FLambdaFunction.Arn } }
      Esm: { Type: AWS::Lambda::EventSourceMapping, Properties: { EventSourceArn: !GetAtt Q.Arn, FunctionName: !Ref FLambdaFunction } }
`);
    expect(consumers(graph)).toEqual(["queue:sns:t > orders", "queue:sqs:q > orders"]);
  });
});

describe("serverless ownership and joins", () => {
  it("a route that code also defines is one node, owned by the code's service", async () => {
    const { graph } = await scanIac({
      "infra/serverless.yml": `${HEAD}functions:\n  api:\n    handler: dist/lambda.handler\n    events:\n      - http: GET /orders/{orderId}\n      - http: POST /orders\n      - http: ANY /orders/{proxy+}\n`,
      "orders/package.json": '{"name":"orders"}',
      "orders/src/app.ts": 'import express from "express"; const app = express(); app.get("/orders/:id", h); app.post("/orders", h);',
      "web/package.json": '{"name":"web"}',
      "web/src/c.ts": 'export const f = (x: string) => fetch(`/orders/${x}`); export const g = () => fetch("/orders", { method: "POST" });',
    });
    expect(routes(graph)).toEqual(["ANY /orders/{proxy} > infra", "GET /orders/{id} > orders", "POST /orders > orders"]);
    expect(Object.keys(graph.nodesById).filter((i) => /^http:(GET|POST)/.test(i))).toEqual(["http:GET:/orders/{id}", "http:POST:/orders"]);
    const n = graph.nodesById["http:POST:/orders"];
    expect([n.service, n.confidence, n.locations.map((l) => l.file)]).toEqual(["orders", "exact", ["infra/serverless.yml", "orders/src/app.ts"]]);
    // the ANY route fits too, yet the client still finds the code's route
    expect(graph.edgesById["service:web|http_call|http:GET:/orders/{id}"]).toMatchObject({ confidence: "inferred" });
    expect(graph.edgesById["service:web|http_call|http:POST:/orders"]).toMatchObject({ confidence: "exact" });
  });

  it("the handler file decides the service; two services with one route stay apart", async () => {
    const yml = (h: string) => `${HEAD}functions:\n  f:\n    handler: ${h}\n    events: [{ http: GET /health }]\n`;
    const { graph } = await scanIac({
      "a/package.json": '{"name":"a"}', "a/src/h.ts": HANDLER, "b/pyproject.toml": '[project]\nname = "b"\n', "b/app/h.py": "def go(e, c): pass\n",
      "deploy/serverless.yml": `${HEAD}functions:\n  f: { handler: ../a/src/h.list, events: [{ http: GET /only-a }] }\n`,
      "a/serverless.yml": yml("src/h.list"), "b/serverless.yml": yml("app/h.go"),
      "c/package.json": '{"name":"c"}', "c/i.ts": 'fetch("/health");',
    });
    expect(routes(graph)).toEqual(["GET /health#a > a", "GET /health#b > b", "GET /only-a > a"]);
    expect(graph.edgesById["service:c|http_call|http:GET:/health"].confidence).toBe("inferred");
    const blind = await scanIac({ "a/serverless.yml": yml("nope.x"), "b/serverless.yml": yml("nope.x"), "c/package.json": '{"name":"c"}', "c/i.ts": 'fetch("/health");' });
    expect(routes(blind.graph)).toEqual(["GET /health#a > a", "GET /health#b > b"]);
    expect(blind.graph.edgesById["service:c|http_call|http:GET:/health"]).toMatchObject({ confidence: "inferred", ambiguityReason: expect.stringContaining("a, b") });
  });

  it("joins a publisher in code", async () => {
    const { graph } = await svc(fn("- sns: evt"), { "pub/package.json": '{"name":"pub"}', "pub/p.ts": 'import { SNSClient, PublishCommand } from "@aws-sdk/client-sns"; const c = new SNSClient({}); c.send(new PublishCommand({ TopicArn: "arn:aws:sns:x:1:evt", Message: "m" }));' });
    expect(graph.edgesById["service:pub|publishes|queue:sns:evt"]).toBeDefined();
    expect(consumers(graph)).toEqual(["queue:sns:evt > orders"]);
  });
});

describe("serverless gaps and negatives", () => {
  it("reports programs, other providers and broken files; ignores look-alikes", async () => {
    const { graph, unresolved } = await scanIac({
      "a/serverless.ts": 'const c = { service: "a", provider: { name: "aws" }, functions: {} }; module.exports = c;',
      "b/serverless.yml": "service: b\nprovider: { name: google }\nfunctions: { f: { handler: x, events: [{ http: path }] } }\n",
      "c/serverless.yml": "service: c\nprovider: {name: aws\nfunctions: [",
      "d/config.yml": fn("- http: GET /not-serverless"),
      "e/.serverless/serverless.yml": fn("- http: GET /generated"),
      "f/serverless.yml": "provider: x\nnotes: hello\n",
      "g/serverless.yml": "service: g\nprovider: { name: aws }\nfunctions:\n  a:\n  b: { handler: 1, events: }\n  c: { events: [http, 3, { http: }, { sqs: }] }\n",
    });
    expect(routes(graph)).toEqual([]);
    expect(consumers(graph)).toEqual(["?queue:sqs:<dynamic> > g"]);
    expect(unresolved.map((u) => u.file)).toEqual(expect.arrayContaining(["a/serverless.ts", "b/serverless.yml", "c/serverless.yml", "g/serverless.yml"]));
    expect(unresolved.some((u) => /^[def]\//.test(u.file))).toBe(false);
  });
});
