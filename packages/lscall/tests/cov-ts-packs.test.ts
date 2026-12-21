import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runScan } from "../src/cli/scan.js";
import { makeCtx } from "./helpers.js";

// Built-in packs (saas / cloud-telemetry / messaging) on tiny TS services: Bedrock, Azure OpenAI,
// Lambda invoke, EventBridge / Kinesis / Firehose producers, Supabase storage / functions / auth.

async function scan(src: string) {
  const { dir } = makeCtx({
    "svc/package.json": JSON.stringify({ name: "svc", version: "1.0.0" }),
    "svc/src/index.ts": src,
  });
  const { graph } = await runScan([dir], join(dir, ".lscall/graph.json"), dir, {});
  return graph;
}
type Graph = Awaited<ReturnType<typeof scan>>;
const out = (g: Graph) =>
  Object.values(g.edgesById)
    .filter((e) => e.source === "service:svc")
    .map((e) => `${e.kind} ${e.target}`)
    .sort();
const ruleOf = (g: Graph, target: string) => Object.values(g.edgesById).filter((e) => e.target === target).map((e) => e.rule).sort();

describe("TS packs: AI providers", () => {
  it("Bedrock Runtime commands and the aggregated client -> saas:bedrock", async () => {
    const g = await scan(`import { BedrockRuntimeClient, BedrockRuntime, ConverseCommand, InvokeModelCommand, ListAsyncInvokesCommand } from "@aws-sdk/client-bedrock-runtime";
const br = new BedrockRuntimeClient({ region: "eu-west-1" });
const agg = new BedrockRuntime({});
export async function ask(q: string) {
  await br.send(new ConverseCommand({ modelId: "m", messages: [{ role: "user", content: [{ text: q }] }] }));
  await br.send(new InvokeModelCommand({ modelId: "m", body: "{}" }));
  await br.send(new ListAsyncInvokesCommand({}));
  return agg.converseStream({ modelId: "m", messages: [] });
}
`);
    expect(out(g)).toEqual(["http_call saas:bedrock"]);
    expect(g.nodesById["saas:bedrock"]).toMatchObject({ kind: "external_api", layer: "saas", label: "Amazon Bedrock" });
    expect(g.edgesById[Object.keys(g.edgesById).find((k) => g.edgesById[k].target === "saas:bedrock")!].locations).toHaveLength(3);
  });

  it("AzureOpenAI from the openai package is saas:azure-openai and NOT saas:openai", async () => {
    const g = await scan(`import OpenAI, { AzureOpenAI } from "openai";
const azure = new AzureOpenAI({ endpoint: "https://x.openai.azure.com", apiVersion: "2024-10-21", deployment: "gpt" });
const plain = new OpenAI();
export async function chat() {
  await azure.chat.completions.create({ model: "gpt", messages: [] });
  await azure.embeddings.create({ model: "e", input: "x" });
}
export const other = () => plain.responses.create({ model: "x", input: "y" });
`);
    expect(out(g)).toEqual(["http_call saas:azure-openai", "http_call saas:openai"]);
    expect(ruleOf(g, "saas:azure-openai")).toEqual(["saas/azure-openai-api"]);
    expect(g.edgesById[Object.keys(g.edgesById).find((k) => g.edgesById[k].target === "saas:openai")!].locations).toHaveLength(1);
  });

  it("AzureOpenAI only -> no saas:openai edge", async () => {
    const g = await scan(`import { AzureOpenAI } from "openai";
const client = new AzureOpenAI({ deployment: "gpt" });
export const run = () => client.chat.completions.create({ model: "gpt", messages: [] });
`);
    expect(out(g)).toEqual(["http_call saas:azure-openai"]);
  });

  it("legacy @azure/openai OpenAIClient -> saas:azure-openai", async () => {
    const g = await scan(`import { OpenAIClient, AzureKeyCredential } from "@azure/openai";
const client = new OpenAIClient("https://x.openai.azure.com", new AzureKeyCredential("k"));
export const run = () => client.getChatCompletions("gpt", [{ role: "user", content: "hi" }]);
`);
    expect(out(g)).toEqual(["http_call saas:azure-openai"]);
  });
});

describe("TS packs: AWS Lambda / EventBridge / Kinesis / Firehose", () => {
  it("Lambda invoke: literal name, missing name (fallback) and aggregated client", async () => {
    const g = await scan(`import { LambdaClient, Lambda, InvokeCommand, ListFunctionsCommand } from "@aws-sdk/client-lambda";
const lambda = new LambdaClient({});
const agg = new Lambda({});
export async function go(payload: Uint8Array) {
  await lambda.send(new InvokeCommand({ FunctionName: "resize-image", Payload: payload }));
  await lambda.send(new InvokeCommand({ Payload: payload }));
  await lambda.send(new ListFunctionsCommand({}));
  await agg.invoke({ FunctionName: "thumbnails" });
}
`);
    expect(out(g)).toEqual(["http_call cloud:lambda", "http_call cloud:lambda:resize-image", "http_call cloud:lambda:thumbnails"]);
    expect(g.nodesById["cloud:lambda:resize-image"]).toMatchObject({ kind: "cloud_resource", layer: "cloud", label: "Lambda resize-image" });
  });

  it("Lambda invoke with an env FunctionName is dynamic, not dropped", async () => {
    const g = await scan(`import { LambdaClient, InvokeCommand } from "@aws-sdk/client-lambda";
const lambda = new LambdaClient({});
export const go = () => lambda.send(new InvokeCommand({ FunctionName: process.env.FN_NAME }));
`);
    const e = Object.values(g.edgesById).find((x) => x.target.startsWith("cloud:lambda"))!;
    expect(e.confidence).toBe("dynamic");
    expect(e.ambiguityReason).toContain("FN_NAME");
  });

  it("EventBridge PutEvents -> queue:eventbridge:default; Kinesis by name or ARN; Firehose", async () => {
    const g = await scan(`import { EventBridgeClient, PutEventsCommand } from "@aws-sdk/client-eventbridge";
import { KinesisClient, PutRecordCommand, PutRecordsCommand, GetRecordsCommand } from "@aws-sdk/client-kinesis";
import { FirehoseClient, PutRecordBatchCommand } from "@aws-sdk/client-firehose";
const eb = new EventBridgeClient({});
const kinesis = new KinesisClient({});
const firehose = new FirehoseClient({});
export async function emit(data: Uint8Array) {
  await eb.send(new PutEventsCommand({ Entries: [{ Source: "svc", DetailType: "OrderPlaced", Detail: "{}" }] }));
  await kinesis.send(new PutRecordCommand({ StreamName: "clicks", PartitionKey: "p", Data: data }));
  await kinesis.send(new PutRecordsCommand({ StreamARN: "arn:aws:kinesis:eu-west-1:111122223333:stream/audit", Records: [] }));
  await kinesis.send(new GetRecordsCommand({ ShardIterator: "it" }));
  await firehose.send(new PutRecordBatchCommand({ DeliveryStreamName: "to-s3", Records: [] }));
}
`);
    expect(out(g)).toEqual([
      "publishes queue:eventbridge:default",
      "publishes queue:firehose:to-s3",
      "publishes queue:kinesis:audit",
      "publishes queue:kinesis:clicks",
    ]);
    expect(g.nodesById["queue:kinesis:clicks"]).toMatchObject({ kind: "queue", layer: "messaging" });
    expect(g.nodesById["queue:eventbridge:default"].confidence).toBe("exact"); // no EventBusName literally means the AWS default bus
  });
});

describe("TS packs: Supabase", () => {
  it("storage bucket, edge function and auth; table .from() is not a storage bucket", async () => {
    const g = await scan(`import { createClient } from "@supabase/supabase-js";
const supabase = createClient("https://x.supabase.co", "anon");
export async function upload(file: Blob) {
  await supabase.storage.from("avatars").upload("a.png", file);
  const bucket = supabase.storage.from("receipts");
  await bucket.download("r.pdf");
  await supabase.functions.invoke("send-email", { body: { to: "x" } });
  const { data } = await supabase.auth.getUser();
  await supabase.auth.admin.listUsers();
  return data;
}
export const rows = () => supabase.from("orders").select("*");
`);
    const t = out(g);
    expect(t).toEqual(expect.arrayContaining([
      "http_call cloud:supabase-functions:send-email",
      "uses cloud:supabase-storage:avatars",
      "uses cloud:supabase-storage:receipts",
      "uses saas:supabase-auth",
    ]));
    // only the data pack may add a table edge for .from("orders"); none of these packs claim it
    expect(t.filter((x) => !x.includes("db:"))).toHaveLength(4);
    expect(g.nodesById["cloud:supabase-storage:avatars"]).toMatchObject({ layer: "cloud", kind: "cloud_resource" });
    expect(g.nodesById["saas:supabase-auth"]).toMatchObject({ layer: "saas", kind: "external_api" });
  });

  it("an unrelated client named createClient (redis) does not trigger Supabase rules", async () => {
    const g = await scan(`import { createClient } from "redis";
const r = createClient();
export const f = () => r.functions.invoke("x");
`);
    expect(out(g).filter((x) => x.includes("supabase"))).toEqual([]);
  });
});
