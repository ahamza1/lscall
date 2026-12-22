import { describe, expect, it } from "vitest";
import { tsEdges } from "./helpers/ts-scan.js";

describe("identity", () => {
  it("Clerk, WorkOS, Entra ID", async () => {
    expect(
      await tsEdges({
        "src/middleware.ts": `import { clerkMiddleware } from "@clerk/nextjs/server";\nexport default clerkMiddleware();`,
        "src/w.ts": `import { WorkOS } from "@workos-inc/node";\nconst workos = new WorkOS("k");\nexport const u = () => workos.userManagement.getUser("x");`,
        "src/e.ts": `import { DefaultAzureCredential } from "@azure/identity";\nexport const cred = new DefaultAzureCredential();`,
        "src/m.ts": `import * as msal from "@azure/msal-node";\nconst cca = new msal.ConfidentialClientApplication({});\nexport const t = () => cca.acquireTokenByClientCredential({ scopes: [] });`,
      }),
    ).toEqual(["http_call saas:entra"]);
  });
  it("AuthKit and browser MSAL", async () => {
    expect(
      await tsEdges({
        "src/a.ts": `import { withAuth } from "@workos-inc/authkit-nextjs";\nawait withAuth();`,
        "src/b.ts": `import { PublicClientApplication } from "@azure/msal-browser";\nconst app = new PublicClientApplication({});\napp.loginPopup();`,
      }),
    ).toEqual(["http_call saas:entra"]);
  });
  it("negative: type-only imports and look-alikes", async () => {
    expect(await tsEdges(`import type { User } from "@clerk/nextjs/server";\nimport { WorkOS } from "./workos";\nimport { AzureCliCredential } from "@azure/identity";\nnew WorkOS().userManagement.getUser("x");\nnew AzureCliCredential();`)).toEqual([]);
  });
});

describe("messaging, developer and product SaaS", () => {
  it("Resend, Slack (web-api, bolt, webhook)", async () => {
    expect(
      await tsEdges({
        "src/r.ts": `import { Resend } from "resend";\nexport class Mail { private readonly resend = new Resend(process.env.K); send() { return this.resend.emails.send({}); } }`,
        "src/s.ts": `import { WebClient } from "@slack/web-api";\nconst web = new WebClient("t");\nexport const f = () => web.chat.postMessage({});`,
      }),
    ).toEqual(["http_call saas:slack"]);
    expect(await tsEdges(`import { App } from "@slack/bolt";\nconst app = new App({});\napp.message("hi", async ({ say }) => { await say("x"); });`)).toEqual(["http_call saas:slack"]);
    expect(await tsEdges(`import { IncomingWebhook } from "@slack/webhook";\nconst hook = new IncomingWebhook("u");\nawait hook.send({ text: "x" });`)).toEqual(["http_call saas:slack"]);
  });
  it("GitHub through every Octokit entry point", async () => {
    for (const src of [
      `import { Octokit } from "@octokit/rest";\nconst o = new Octokit();\no.issues.create({});`,
      `import { Octokit } from "octokit";\nconst o = new Octokit();\nawait o.rest.repos.get({});`,
      `import { Octokit } from "@octokit/core";\nconst o = new Octokit();\nawait o.request("GET /user");`,
      `import * as github from "@actions/github";\nconst o = github.getOctokit("t");\nawait o.rest.issues.createComment({});`,
      `import { getOctokit } from "@actions/github";\nawait getOctokit("t").graphql("{}");`,
    ])
      expect(await tsEdges(src), src).toEqual(["http_call saas:github"]);
    expect(await tsEdges(`import * as github from "@actions/github";\nimport { Octokit } from "@octokit/rest";\nconst o = new Octokit();\no.hook.before("request", () => {});\ngithub.context.repo.toString();`)).toEqual([]);
  });
  it("negative: same method names elsewhere", async () => {
    expect(await tsEdges(`import { Resend } from "acme";\nimport analytics from "acme-analytics";\nnew Resend().emails.send({});\nanalytics.capture("x");\nanalytics.chat.postMessage({});\nanalytics.variation("f");`)).toEqual([]);
  });
});

describe("LangChain JS", () => {
  it("maps model classes to the provider's id", async () => {
    expect(
      await tsEdges(`import { ChatOpenAI, AzureChatOpenAI } from "@langchain/openai";
import { ChatAnthropic } from "@langchain/anthropic";
import { ChatGoogleGenerativeAI } from "@langchain/google-genai";
import { ChatBedrockConverse } from "@langchain/aws";
import { ChatVertexAI } from "@langchain/google-vertexai";
import { PromptTemplate } from "@langchain/core/prompts";
const a = new ChatOpenAI({ model: "gpt-4o" });
await a.invoke("x");
new AzureChatOpenAI({}); new ChatAnthropic({}); new ChatGoogleGenerativeAI({}); new ChatBedrockConverse({}); new ChatVertexAI({}); new PromptTemplate({});`),
    ).toEqual(["http_call cloud:vertexai", "http_call saas:anthropic", "http_call saas:azure-openai", "http_call saas:bedrock", "http_call saas:gemini", "http_call saas:openai"]);
  });
});
