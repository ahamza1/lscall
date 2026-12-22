import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runScan } from "../src/cli/scan.js";
import { makeCtx } from "./helpers.js";

// The base URL of an LLM client gives the same id and confidence in Python and TypeScript (extractors/llm-hosts.ts).

const RANK = { exact: "", inferred: " ~", dynamic: " ?" };
type Sdk = "openai" | "azure" | "anthropic" | "langchain";

const py = (sdk: Sdk, url: string) =>
  ({
    openai: `from openai import OpenAI\nOpenAI(base_url=${url}).chat.completions.create()\n`,
    azure: `from openai import AzureOpenAI\nAzureOpenAI(azure_endpoint=${url}).chat.completions.create()\n`,
    anthropic: `from anthropic import Anthropic\nAnthropic(base_url=${url}).messages.create()\n`,
    langchain: `from langchain_openai import ChatOpenAI\nllm = ChatOpenAI(base_url=${url})\n`,
  })[sdk];
const ts = (sdk: Sdk, url: string) =>
  ({
    openai: `import OpenAI from "openai";\nnew OpenAI({ baseURL: ${url} }).chat.completions.create({});\n`,
    azure: `import { AzureOpenAI } from "openai";\nnew AzureOpenAI({ endpoint: ${url} }).chat.completions.create({});\n`,
    anthropic: `import Anthropic from "@anthropic-ai/sdk";\nnew Anthropic({ baseURL: ${url} }).messages.create({});\n`,
    langchain: `import { ChatOpenAI } from "@langchain/openai";\nexport const llm = new ChatOpenAI({ configuration: { baseURL: ${url} } });\n`,
  })[sdk];

async function edges(file: string, code: string): Promise<string[]> {
  const { dir } = makeCtx({ "svc/package.json": `{"name":"svc"}`, "svc/.env": "KNOWN=https://api.openai.com/v1\nCLAUDE=https://api.anthropic.com\n", [`svc/src/${file}`]: code });
  const { graph } = await runScan([dir], join(dir, ".lscall/graph.json"), dir, { warn: () => {} });
  return Object.values(graph.edgesById).map((e) => e.target + RANK[e.confidence]).sort();
}

/** [SDK, URL in Python, the same in TypeScript (omitted: identical), expected]. */
const ROWS: [Sdk, string, string | undefined, string][] = [
  ["openai", "None", "undefined", "saas:openai"],
  ["openai", `"https://api.openai.com/v1"`, undefined, "saas:openai"],
  ["openai", `"https://eu.api.openai.com/v1"`, undefined, "saas:openai"],
  ["openai", `"https://API.OpenAI.com:443/v1"`, undefined, "saas:openai"],
  ["openai", `"https://x.openai.azure.com/openai/v1/"`, undefined, "saas:azure-openai"],
  ["openai", `"https://x.cognitiveservices.azure.com/openai"`, undefined, "saas:azure-openai"],
  ["openai", `"https://x.services.ai.azure.com/models"`, undefined, "saas:azure-openai"],
  ["openai", `f"https://{res()}.openai.azure.com"`, "`https://${res()}.openai.azure.com`", "saas:azure-openai"],
  ["openai", `"https://api.anthropic.com/v1/"`, undefined, "saas:anthropic"],
  ["openai", `"https://generativelanguage.googleapis.com/v1beta/openai/"`, undefined, "saas:gemini"],
  ["openai", `"https://aiplatform.googleapis.com/v1"`, undefined, "cloud:vertexai"],
  ["openai", `"https://europe-west1-aiplatform.googleapis.com/v1"`, undefined, "cloud:vertexai"],
  ["openai", `"https://bedrock-runtime.us-east-1.amazonaws.com/openai/v1"`, undefined, "saas:bedrock"],
  ["openai", `"http://localhost:11434/v1"`, undefined, "saas:openai ~"],
  ["openai", `"https://openrouter.ai/api/v1"`, undefined, "saas:openai ~"],
  ["openai", `"https://api.openai.com.evil.test/v1"`, undefined, "saas:openai ~"],
  ["openai", "load()", undefined, "saas:openai ~"],
  ["openai", `__import__("os").environ["MISSING"]`, "process.env.MISSING", "saas:openai ~"],
  ["azure", `"https://x.openai.azure.com"`, undefined, "saas:azure-openai"],
  ["azure", "load()", undefined, "saas:azure-openai"],
  ["azure", `"https://gateway.test/x"`, undefined, "saas:azure-openai ~"],
  ["anthropic", `"https://api.anthropic.com"`, undefined, "saas:anthropic"],
  ["anthropic", `"https://proxy.test"`, undefined, "saas:anthropic ~"],
  ["anthropic", `"https://us-east5-aiplatform.googleapis.com/v1"`, undefined, "cloud:vertexai"],
  ["langchain", `"http://localhost:1234/v1"`, undefined, "saas:openai ~"],
  ["langchain", `"https://api.anthropic.com/v1"`, undefined, "saas:anthropic"],
  ["langchain", `"https://aiplatform.googleapis.com/v1"`, undefined, "cloud:vertexai"],
];

describe("LLM base URLs in Python and TypeScript", () => {
  it.each(ROWS)("%s with %s", async (sdk, pyUrl, tsUrl, expected) => {
    expect({ py: await edges("a.py", py(sdk, pyUrl)), ts: await edges("a.ts", ts(sdk, tsUrl ?? pyUrl)) }).toEqual({ py: [expected], ts: [expected] });
  });

  it("a known host from the environment is inferred", async () => {
    for (const [name, expected] of [["KNOWN", "saas:openai ~"], ["CLAUDE", "saas:anthropic ~"]]) {
      expect(await edges("a.py", `import os\n${py("openai", `os.environ["${name}"]`)}`)).toEqual([expected]);
      expect(await edges("a.ts", ts("openai", `process.env.${name}!`))).toEqual([expected]);
    }
  });
});
