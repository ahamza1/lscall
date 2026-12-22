import { describe, expect, it } from "vitest";
import { edgesOf, scanTs, tsEdges, unexplained } from "./helpers/ts-scan.js";

describe("STOMP", () => {
  it("stompjs, compat client, stompit and stomp-client", async () => {
    expect(
      await tsEdges({
        "src/a.ts": `import { Client as Stomp } from "@stomp/stompjs";
const ORDERS = "/queue/orders";
const client = new Stomp({ brokerURL: "ws://x" });
client.onConnect = () => { client.subscribe("/topic/prices", () => {}); };
client.publish({ destination: "/queue/direct", body: "x" });
client.publish({ destination: ORDERS });
class S { private c = new Stomp(); go(d: string) { this.c.publish({ destination: d }); } }`,
        "src/b.ts": `import { Stomp } from "@stomp/stompjs";\nconst c = Stomp.over(() => new WebSocket("ws://x"));\nc.send("/queue/legacy", {}, "x");`,
        "src/c.js": `const stompit = require("stompit");
stompit.connect({ host: "h" }, (err, client) => {
  const frame = client.send({ destination: "/queue/it" });
  client.subscribe({ destination: "queue://in", ack: "auto" }, () => {});
});`,
        "src/d.js": `const StompClient = require("stomp-client");\nconst c = new StompClient("h", 61613);\nc.connect(() => { c.subscribe("/queue/jobs", () => {}); c.publish("/queue/done", "x"); });`,
      }),
    ).toEqual([
      "publishes queue:jms:<dynamic> ?",
      "publishes queue:jms:direct",
      "publishes queue:jms:done",
      "publishes queue:jms:it",
      "publishes queue:jms:legacy",
      "publishes queue:jms:orders ~",
      "queue:jms:in consumes",
      "queue:jms:jobs consumes",
      "queue:jms:prices consumes",
    ]);
  });
  it("negative", async () => {
    expect(await tsEdges(`import { Client } from "acme";\nconst client = new Client();\nclient.publish({ destination: "/queue/x" });\nclient.subscribe("/queue/x", () => {});`)).toEqual([]);
  });
});

describe("Vercel AI SDK", () => {
  const ai = (model: string, head = "") => tsEdges(`import { generateText } from "ai";\n${head}\nexport const f = () => generateText({ model: ${model}, prompt: "x" });`);
  it.each([
    [`openai("gpt-5")`, `import { openai } from "@ai-sdk/openai";`, "http_call saas:openai"],
    [`oa.chat("gpt-5")`, `import { openai as oa } from "@ai-sdk/openai";`, "http_call saas:openai"],
    [`p("claude")`, `import { createAnthropic } from "@ai-sdk/anthropic";\nconst p = createAnthropic({ apiKey: "" });`, "http_call saas:anthropic"],
    [`p("x")`, `import { createOpenAI } from "@ai-sdk/openai";\nconst p = createOpenAI({ baseURL: "https://other/v1" });`, "http_call saas:openai ~"],
    [`google("gemini")`, `import { google } from "@ai-sdk/google";`, "http_call saas:gemini"],
    [`vertex("gemini")`, `import { vertex } from "@ai-sdk/google-vertex";`, "http_call cloud:vertexai"],
    [`bedrock("x")`, `import { bedrock } from "@ai-sdk/amazon-bedrock";`, "http_call saas:bedrock"],
    [`azure("x")`, `import { azure } from "@ai-sdk/azure";`, "http_call saas:azure-openai"],
    [`"anthropic/claude-sonnet"`, "", "http_call saas:anthropic"],
    [`MODEL`, `const MODEL = "openai/gpt-5";`, "http_call saas:openai ~"],
    [`gateway("google/gemini")`, `import { gateway } from "@ai-sdk/gateway";`, "http_call saas:gemini"],
    [`wrapLanguageModel({ model: openai("x"), middleware: [] })`, `import { wrapLanguageModel } from "ai";\nimport { openai } from "@ai-sdk/openai";`, "http_call saas:openai"],
    [`registry.languageModel("anthropic:claude")`, `import { createProviderRegistry } from "ai";\nimport { anthropic } from "@ai-sdk/anthropic";\nconst registry = createProviderRegistry({ anthropic });`, "http_call saas:anthropic"],
    [`mine.languageModel("fast")`, `import { customProvider } from "ai";\nimport { openai } from "@ai-sdk/openai";\nconst mine = customProvider({ languageModels: { fast: openai("x") } });`, "http_call saas:openai"],
    [`mistral("x")`, `import { mistral } from "@ai-sdk/mistral";`, "http_call saas:<dynamic> ?"],
    [`process.env.MODEL!`, "", "http_call saas:<dynamic> ?"],
  ])("%s", async (model, head, edge) => {
    expect(await ai(model, head)).toEqual([edge]);
  });

  it("model from another file, a parameter, a ternary and an agent", async () => {
    const g = await scanTs({
      "src/model.ts": `import { openai } from "@ai-sdk/openai";\nimport { anthropic } from "@ai-sdk/anthropic";\nexport const pick = (big: boolean) => (big ? anthropic("c") : openai("g"));\nexport const embedder = openai.embedding("e");`,
      "src/a.ts": `import { embedMany, streamText as st, type LanguageModel } from "ai";\nimport { pick, embedder } from "./model";\nexport const a = () => st({ model: pick(true) });\nexport const e = () => embedMany({ model: embedder, values: [] });\nexport const u = (model: LanguageModel) => st({ model });`,
    });
    expect(edgesOf(g)).toEqual(["http_call saas:<dynamic> ?", "http_call saas:anthropic", "http_call saas:openai"]);
    expect(unexplained(g)).toEqual([]);
  });

  it("LangChain initChatModel / createAgent", async () => {
    expect(
      await tsEdges(`import { initChatModel, createAgent } from "langchain";
await initChatModel("anthropic:claude-x");
await initChatModel("gemini-2", { modelProvider: "google-genai" });
await initChatModel("gpt-5");
createAgent({ model: "bedrock:x", tools: [] });`),
    ).toEqual(["http_call saas:anthropic", "http_call saas:bedrock", "http_call saas:gemini", "http_call saas:openai ~"]);
  });

  it("negative: generateText from elsewhere", async () => {
    expect(await tsEdges(`import { generateText } from "./mine";\ngenerateText({ model: "openai/gpt-5" });`)).toEqual([]);
  });
});
