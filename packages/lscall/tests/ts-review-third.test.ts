import { describe, expect, it } from "vitest";
import { edgesOf, scanTs, tsEdges, unexplained } from "./helpers/ts-scan.js";

const kv = (binding: string, id?: string) => `[[kv_namespaces]]\nbinding = "${binding}"\n${id === undefined ? "" : `id = "${id}"\n`}`;
const worker = (body: string) => `export default { async fetch(r, env) { ${body} } };`;
const unresolved = async (files: Record<string, string>) => (await scanTs(files)).meta.coverage.unresolvedCount;


describe("LLM clients with a custom base URL", () => {
  const openai = (options: string, head = "") => tsEdges(`import OpenAI from "openai";\n${head}\nconst c = new OpenAI(${options});\nawait c.chat.completions.create({});`);
  it.each([
    [`{ apiKey: "k" }`, "http_call saas:openai"],
    [`{ baseURL: undefined }`, "http_call saas:openai"],
    [`{ baseURL: "https://api.openai.com/v1" }`, "http_call saas:openai"],
    [`{ baseURL: "http://localhost:11434/v1" }`, "http_call saas:openai ~"],
    [`{ baseURL: process.env.LLM_URL }`, "http_call saas:openai ~"],
    ["{ baseURL: `https://${process.env.RES}.openai.azure.com/openai/v1` }", "http_call saas:azure-openai"],
    [`{ baseURL: "https://generativelanguage.googleapis.com/v1beta/openai/" }`, "http_call saas:gemini"],
    [`{ baseURL: "https://europe-west1-aiplatform.googleapis.com/v1" }`, "http_call cloud:vertexai"],
    [`{ baseURL: "https://bedrock-runtime.us-east-1.amazonaws.com/openai/v1" }`, "http_call saas:bedrock"],
    [`{ baseURL: "https://api.openai.com.evil.test/v1" }`, "http_call saas:openai ~"],
  ])("openai %s", async (options, edge) => {
    expect(await openai(options)).toEqual([edge]);
  });

  it("options and clients from other files, inline clients, reasons", async () => {
    const g = await scanTs({
      "src/o.ts": `export const options = { baseURL: "http://localhost:11434/v1" };`,
      "src/c.ts": `import OpenAI from "openai";\nimport { options } from "./o";\nexport const llm = new OpenAI(options);`,
      "src/a.ts": `import { llm } from "./c";\nexport const f = () => llm.embeddings.create({});`,
    });
    expect(edgesOf(g)).toEqual(["http_call saas:openai ~"]);
    expect(Object.values(g.edgesById)[0].ambiguityReason).toContain("localhost:11434");
    expect(await tsEdges(`import OpenAI from "openai";\nawait new OpenAI({ baseURL: "https://api.anthropic.com/v1/" }).chat.completions.create({});`)).toEqual(["http_call saas:anthropic"]);
  });

  it("Azure, Anthropic, LangChain and the AI SDK", async () => {
    const one = async (src: string) => (await tsEdges(src)).join();
    const azure = (o: string) => one(`import { AzureOpenAI } from "openai";\nnew AzureOpenAI(${o}).chat.completions.create({});`);
    expect(await azure(`{ endpoint: process.env.AZURE_ENDPOINT }`)).toBe("http_call saas:azure-openai");
    expect(await azure(`{ endpoint: "https://x.openai.azure.com" }`)).toBe("http_call saas:azure-openai");
    expect(await azure(`{ endpoint: "http://localhost:8080" }`)).toBe("http_call saas:azure-openai ~");
    expect(await one(`import Anthropic from "@anthropic-ai/sdk";\nnew Anthropic({ baseURL: "https://proxy.acme.test" }).messages.create({});`)).toBe("http_call saas:anthropic ~");
    expect(await one(`import { ChatOpenAI } from "@langchain/openai";\nexport const m = new ChatOpenAI({ configuration: { baseURL: "http://localhost:1234/v1" } });`)).toBe("http_call saas:openai ~");
    expect(await one(`import { ChatOpenAI } from "@langchain/openai";\nexport const m = new ChatOpenAI({ model: "x" });`)).toBe("http_call saas:openai");
    const ai = (factory: string, mod: string, o: string) => one(`import { generateText } from "ai";\nimport { ${factory} } from "${mod}";\nconst p = ${factory}(${o});\ngenerateText({ model: p("m") });`);
    expect(await ai("createOpenAI", "@ai-sdk/openai", `{ baseURL: "https://api.openai.com/v1" }`)).toBe("http_call saas:openai");
    expect(await ai("createOpenAI", "@ai-sdk/openai", `{ baseURL: "https://x.openai.azure.com/openai" }`)).toBe("http_call saas:azure-openai");
    expect(await ai("createAzure", "@ai-sdk/azure", `{ baseURL: "https://x.openai.azure.com/openai" }`)).toBe("http_call saas:azure-openai");
    expect(await ai("createOpenAICompatible", "@ai-sdk/openai-compatible", `{ baseURL: "http://localhost:1/v1" }`)).toBe("http_call saas:<dynamic> ?");
  });
});

it("Pub/Sub full resource names give the short name", async () => {
  expect(
    await tsEdges("import { PubSub } from \"@google-cloud/pubsub\";\nconst p = new PubSub();\np.topic(\"projects/p/topics/evt\");\np.topic(`projects/${process.env.PROJECT}/topics/tpl`);\np.subscription(\"projects/p/subscriptions/sub\");\np.topic(\"plain\");"),
  ).toEqual(["publishes queue:pubsub:evt ~", "publishes queue:pubsub:plain ~", "publishes queue:pubsub:tpl ~", "queue:pubsub:sub consumes ~"]);
});

it("Drizzle tables handed to something that is not a query", async () => {
  const run = (code: string) => tsEdges({ "src/schema.ts": `import { pgTable } from "drizzle-orm/pg-core";\nexport const users = pgTable("app_users", {});`, "src/a.ts": `import { users } from "./schema";\nimport { drizzle } from "drizzle-orm/node-postgres";\nconst db = drizzle("url");\nconst seen = new Set();\n${code}` });
  expect(await run(`Array.from(users);\nseen.delete(users);\nBuffer.from(users);`)).toEqual([]);
  expect(await run(`const q = db.select();\nq.from(users);`)).toEqual(["queries db:sql:app_users"]);
  expect(await run(`export const sub = (qb: any) => qb.select().from(users);`)).toEqual(["queries db:sql:app_users"]);
});
