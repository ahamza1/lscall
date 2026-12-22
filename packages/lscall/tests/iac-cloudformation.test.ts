import { describe, expect, it } from "vitest";
import { consumers, reasonOf, routes, scanIac } from "./helpers/iac.js";

// AWS SAM and CloudFormation templates: routes and event sources of functions.

const SAM = "AWSTemplateFormatVersion: '2010-09-09'\nTransform: AWS::Serverless-2016-10-31\n";
const APP = { "shop/package.json": '{"name":"shop"}', "shop/src/app.ts": "export const handler = async () => 1;" };
const shop = (tpl: string, more: Record<string, string> = {}, name = "template.yaml") => scanIac({ ...APP, [`shop/${name}`]: tpl, ...more });
const fn = (events: string, rest = "") => `${SAM}${rest}Resources:\n  Fn:\n    Type: AWS::Serverless::Function\n    Properties:\n      CodeUri: src/\n      Handler: app.handler\n      Events:\n${events.split("\n").map((l) => `        ${l}`).join("\n")}\n`;

describe("SAM function events", () => {
  it("routes and every event source", async () => {
    const { graph } = await shop(fn(`A: { Type: Api, Properties: { Path: '/orders/{id}', Method: get } }
B: { Type: HttpApi, Properties: { Path: /b, Method: POST } }
C: { Type: HttpApi }
D: { Type: Api, Properties: { Path: '/{proxy+}', Method: any } }
E: { Type: SQS, Properties: { Queue: 'arn:aws:sqs:x:1:q' } }
F: { Type: SNS, Properties: { Topic: 'arn:aws:sns:x:1:t' } }
G: { Type: Kinesis, Properties: { Stream: 'arn:aws:kinesis:x:1:stream/s', StartingPosition: LATEST } }
H: { Type: EventBridgeRule, Properties: { EventBusName: bus, Pattern: { source: [a] } } }
I: { Type: CloudWatchEvent, Properties: { Pattern: { source: [a] } } }
J: { Type: MSK, Properties: { Stream: 'arn:aws:kafka:x:1:cluster/c/1', Topics: [m1, m2] } }
K: { Type: SelfManagedKafka, Properties: { Topics: [k1] } }
L: { Type: MQ, Properties: { Broker: !GetAtt Rabbit.Arn, Queues: [rq] } }
M: { Type: MQ, Properties: { Broker: 'arn:aws:mq:x', Queues: [aq] } }
N: { Type: DynamoDB, Properties: { Stream: !GetAtt Tbl.StreamArn, StartingPosition: LATEST } }
O: { Type: S3, Properties: { Bucket: !Ref Pics } }
P: { Type: Schedule, Properties: { Schedule: rate(1 day) } }`) + `  Rabbit: { Type: AWS::AmazonMQ::Broker, Properties: { EngineType: RABBITMQ } }
  Tbl: { Type: AWS::Serverless::SimpleTable, Properties: { TableName: Carts } }
  Pics: { Type: AWS::S3::Bucket, Properties: { BucketName: pics } }
`);
    expect(routes(graph)).toEqual(["ANY /{proxy} > shop", "ANY /{wildcard} > shop", "GET /orders/{id} > shop", "POST /b > shop"]);
    expect(consumers(graph)).toEqual([
      "cloud:s3:pics", "db:dynamodb:carts", "kafka:k1", "kafka:m1", "kafka:m2", "queue:eventbridge:bus", "queue:eventbridge:default", "queue:kinesis:s", "queue:rabbitmq:rq", "queue:sns:t", "queue:sqs:q", "~queue:jms:aq",
    ].map((x) => `${x} > shop`));
  });

  it("intrinsics, parameters, mappings and generated names", async () => {
    const q = (v: string) => `Type: SQS, Properties: { Queue: ${v} }`;
    const { graph } = await shop(fn(`A: { ${q("!GetAtt Named.Arn")} }
B: { ${q("!GetAtt Generated.Arn")} }
C: { ${q("!Sub 'arn:${AWS::Partition}:sqs:${AWS::Region}:${AWS::AccountId}:sub-${Env}'")} }
D: { ${q("!Ref QueueArn")} }
E: { ${q("!Join [':', [arn, aws, sqs, !Ref AWS::Region, '1', joined]]")} }
F: { ${q("!Sub ['arn:aws:sqs:x:1:${n}', { n: !FindInMap [Names, !Ref Env, queue] }]")} }
G: { ${q("!ImportValue other-queue")} }
H: { ${q("!GetAtt Loop.Arn")} }
I: { ${q("!If [Prod, !GetAtt Named.Arn, !Ref AWS::NoValue]")} }
J: { ${q("!GetAtt ByStack.Arn")} }`, "Parameters:\n  Env: { Type: String, Default: dev }\n  QueueArn: { Type: String }\nMappings:\n  Names: { dev: { queue: mapped } }\n") + `  Named: { Type: AWS::SQS::Queue, Properties: { QueueName: named.fifo } }
  Generated: { Type: AWS::SQS::Queue }
  Loop: { Type: AWS::SQS::Queue, Properties: { QueueName: !GetAtt Loop.QueueName } }
  ByStack: { Type: AWS::SQS::Queue, Properties: { QueueName: !Sub '\${AWS::StackName}-x' } }
`);
    expect(consumers(graph)).toEqual(["?queue:sqs:<dynamic>", "queue:sqs:joined", "queue:sqs:named.fifo", "~queue:sqs:Generated", "~queue:sqs:mapped", "~queue:sqs:sub-dev"].map((x) => `${x} > shop`).sort());
    expect(reasonOf(graph, "queue:sqs:Generated")).toContain("generated physical name");
    expect(reasonOf(graph, "queue:sqs:sub-dev")).toContain("default of parameter Env");
  });

  it("inline OpenAPI bodies, base paths, globals and JSON", async () => {
    const { graph } = await shop(`${SAM}Globals: { Function: { CodeUri: src/, Handler: app.handler } }
Resources:
  Api:
    Type: AWS::Serverless::HttpApi
    Properties:
      Domain: { DomainName: x.io, BasePath: [v1] }
      DefinitionBody:
        openapi: 3.0.1
        info: { title: gateway }
        paths:
          /in/{id}:
            get: { x-amazon-apigateway-integration: { uri: !Sub 'arn:aws:apigateway:\${AWS::Region}:lambda:path/2015-03-31/functions/\${Fn.Arn}/invocations', type: aws_proxy } }
            options: { x-amazon-apigateway-integration: { type: mock } }
            parameters: []
          /any: { x-amazon-apigateway-any-method: {} }
  Fn: { Type: AWS::Serverless::Function, Properties: { Events: { A: { Type: HttpApi, Properties: { ApiId: !Ref Api, Path: /ev, Method: get } } } } }
`);
    expect(routes(graph)).toEqual(["ANY /v1/any > shop", "GET /v1/ev > shop", "GET /v1/in/{id} > shop"]);
    const json = await shop(JSON.stringify({ Resources: { Fn: { Type: "AWS::Serverless::Function", Properties: { Events: { A: { Type: "Api", Properties: { Path: "/j", Method: "get" } }, B: { Type: "SQS", Properties: { Queue: { "Fn::GetAtt": ["Q", "Arn"] } } } } } }, Q: { Type: "AWS::SQS::Queue", Properties: { QueueName: "jq" } } } }), {}, "stack.json");
    expect(routes(json.graph)).toEqual(["GET /j > shop"]);
    expect(consumers(json.graph)).toEqual(["queue:sqs:jq > shop"]);
  });
});

describe("CloudFormation resources", () => {
  it("event source mappings, rules, subscriptions, API Gateway v1 and v2", async () => {
    const { graph } = await scanIac({
      "infra/stack.yml": `Resources:
  Orders: { Type: AWS::Lambda::Function, Properties: { Code: ../orders/, Handler: main.handle, FunctionName: orders-fn } }
  Mails: { Type: AWS::Lambda::Function, Properties: { Code: ../mails, Handler: 'com.acme.Mail::handleRequest' } }
  Q: { Type: AWS::SQS::Queue, Properties: { QueueName: q } }
  T: { Type: AWS::SNS::Topic, Properties: { TopicName: t, Subscription: [{ Protocol: sqs, Endpoint: !GetAtt Q.Arn }, { Protocol: email, Endpoint: a@b.c }] } }
  E1: { Type: AWS::Lambda::EventSourceMapping, Properties: { EventSourceArn: !GetAtt Q.Arn, FunctionName: !Ref Orders } }
  E2: { Type: AWS::Lambda::EventSourceMapping, Properties: { EventSourceArn: !Ref Missing, FunctionName: orders-fn, StartingPosition: LATEST } }
  E3: { Type: AWS::Lambda::EventSourceMapping, Properties: { SelfManagedEventSource: {}, Topics: [kt], FunctionName: !GetAtt Mails.Arn } }
  S1: { Type: AWS::SNS::Subscription, Properties: { Protocol: lambda, TopicArn: !Ref T, Endpoint: !GetAtt Mails.Arn } }
  R1: { Type: AWS::Events::Rule, Properties: { EventPattern: { source: [x] }, Targets: [{ Id: a, Arn: !GetAtt Mails.Arn }] } }
  R2: { Type: AWS::Events::Rule, Properties: { ScheduleExpression: rate(1 day), Targets: [{ Id: a, Arn: !GetAtt Orders.Arn }] } }
  H: { Type: AWS::ApiGatewayV2::Api, Properties: { ProtocolType: HTTP } }
  W: { Type: AWS::ApiGatewayV2::Api, Properties: { ProtocolType: WEBSOCKET } }
  I: { Type: AWS::ApiGatewayV2::Integration, Properties: { IntegrationUri: !GetAtt Orders.Arn } }
  V2: { Type: AWS::ApiGatewayV2::Route, Properties: { ApiId: !Ref H, RouteKey: 'GET /v2/{id}', Target: !Sub 'integrations/\${I}' } }
  V2d: { Type: AWS::ApiGatewayV2::Route, Properties: { ApiId: !Ref H, RouteKey: $default, Target: !Join ['/', [integrations, !Ref I]] } }
  Ws: { Type: AWS::ApiGatewayV2::Route, Properties: { ApiId: !Ref W, RouteKey: $default } }
  Rest: { Type: AWS::ApiGateway::RestApi, Properties: { Name: r } }
  P1: { Type: AWS::ApiGateway::Resource, Properties: { ParentId: !GetAtt Rest.RootResourceId, PathPart: users } }
  P2: { Type: AWS::ApiGateway::Resource, Properties: { ParentId: !Ref P1, PathPart: '{uid}' } }
  M1: { Type: AWS::ApiGateway::Method, Properties: { HttpMethod: GET, ResourceId: !Ref P2, Integration: { Type: AWS_PROXY, Uri: !Sub 'arn:aws:apigateway:x:lambda:path/2015-03-31/functions/\${Mails.Arn}/invocations' } } }
  M2: { Type: AWS::ApiGateway::Method, Properties: { HttpMethod: OPTIONS, ResourceId: !Ref P2, Integration: { Type: MOCK } } }
`,
      "orders/main.py": "def handle(e, c): pass\n", "orders/requirements.txt": "",
      "mails/pom.xml": "<project><artifactId>mails</artifactId></project>", "mails/src/main/java/com/acme/Mail.java": "package com.acme; class Mail {}",
    });
    expect(routes(graph)).toEqual(["ANY /{wildcard} > orders", "GET /users/{uid} > mails", "GET /v2/{id} > orders"]);
    expect(consumers(graph)).toEqual(["?queue:kinesis:<dynamic> > orders", "kafka:kt > mails", "queue:eventbridge:default > mails", "queue:sns:t > mails", "queue:sns:t > queue:sqs:q", "queue:sqs:q > orders"]);
  });

  it("the code's route wins over the template's", async () => {
    const { graph } = await shop(fn("A: { Type: Api, Properties: { Path: '/orders/{orderId}', Method: get } }"), { "shop/src/server.ts": 'import express from "express"; const a = express(); a.get("/orders/:id", h);' });
    expect(routes(graph)).toEqual(["GET /orders/{id} > shop"]);
    expect(graph.nodesById["http:GET:/orders/{orderId}"]).toBeUndefined();
  });

  it("an ANY route does not take calls to a route that two services define", async () => {
    const own = (n: string) => ({ [`${n}/package.json`]: `{"name":"${n}"}`, [`${n}/i.ts`]: 'import e from "express"; e().get("/o/:id", h);' });
    const files = { ...own("a"), ...own("b"), "c/package.json": '{"name":"c"}', "c/i.ts": "export const f = (x: string) => fetch(`/o/${x}`);" };
    const calls = (g: Awaited<ReturnType<typeof scanIac>>["graph"]) => Object.keys(g.edgesById).filter((e) => e.startsWith("service:c|"));
    const before = calls((await scanIac(files)).graph);
    const { graph } = await scanIac({ ...files, "s/template.yaml": fn("A: { Type: Api, Properties: { Path: '/o/{proxy+}', Method: any } }") });
    expect(before).toHaveLength(1);
    expect(calls(graph)).toEqual(before);
    expect(routes(graph)).toEqual(["ANY /o/{proxy}#s > s", "GET /o/{id}#a > a", "GET /o/{id}#b > b"]);
  });

  it("detects by content only; skips generated output and look-alikes", async () => {
    const good = fn("A: { Type: Api, Properties: { Path: /x, Method: get } }");
    const { graph, unresolved } = await scanIac({
      "a/template.yaml": "Resources:\n  Fn: { Type: Custom, Properties: { Events: { A: { Type: Api, Properties: { Path: /no, Method: get } } } } }\n# AWS::Serverless::Function\n",
      "b/cdk.out/s.template.json": JSON.stringify({ Resources: { R: { Type: "AWS::ApiGatewayV2::Route", Properties: { RouteKey: "GET /gen" } } } }),
      "b/.aws-sam/build/template.yaml": good,
      "c/notes.yml": "text: AWS::SQS::Queue\nResources: none\n",
      "d/template.yml": "AWSTemplateFormatVersion: '2010-09-09'\nResources: [\n",
      "e/odd.yaml": "AWSTemplateFormatVersion: '2010-09-09'\nResources:\n  A: 1\n  B: { Type: AWS::Serverless::Function }\n  C: { Type: AWS::Serverless::Function, Properties: { Events: { X: 1, Y: { Type: SNS }, Z: { Type: Api } } } }\n  D: { Type: AWS::SNS::Subscription }\n  E: &e { Type: AWS::SQS::Queue, Properties: { QueueName: *e } }\n",
    });
    expect(routes(graph)).toEqual([]);
    expect(consumers(graph)).toEqual(["?queue:sns:<dynamic> > e"]);
    expect([...new Set(unresolved.map((u) => u.file))].sort()).toEqual(["d/template.yml", "e/odd.yaml"]);
  });
});
