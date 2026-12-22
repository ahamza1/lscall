import { cloudId, saasId } from "../core/canonical.js";
import { customEndpoint } from "./llm-endpoint.js";
import { getTsFacts } from "./ts-facts.js";
import { DYNAMIC, Output, type Name, type TargetSpec } from "./ts-sdk.js";
import { tsFiles } from "./ts-shared.js";
import type { ExtractContext, ExtractResult, Extractor } from "./types.js";

/**
 * OpenAI and Anthropic clients whose base URL is not plainly their own vendor (llm-endpoint.ts) -> the id of the
 * provider behind it (`saas:openai`, `saas:anthropic`, `cloud:vertexai`, ...). All other clients are YAML rules.
 */

const LABELS: Record<string, string> = { openai: "OpenAI API", "azure-openai": "Azure OpenAI", anthropic: "Anthropic API", gemini: "Google Gemini API", bedrock: "Amazon Bedrock" };

export const tsAiExtractor: Extractor = {
  name: "ts-ai",
  extract(ctx: ExtractContext): ExtractResult {
    const out = new Output(ctx);
    for (const f of getTsFacts(ctx).files) {
      for (const c of f.calls) {
        const e = c.isNew ? undefined : customEndpoint(ctx, c.binding.module, c.binding.ctorName, c.binding.ctorArgs);
        if (e?.calls.test(c.calleePath.join("."))) out.link(f.service, "http_call", target(e.provider), e.provider, c.node);
      }
    }
    return out.result(tsFiles(ctx).length);
  },
};

function target(n: Name): TargetSpec {
  if (n.text === "vertexai") return { id: cloudId("vertexai"), label: "Vertex AI", kind: "cloud_resource", layer: "cloud", owner: "vertexai" };
  const vendor = n.confidence === "dynamic" ? DYNAMIC : n.text;
  return { id: saasId(vendor), label: LABELS[vendor] ?? vendor, kind: "external_api", layer: "saas", owner: vendor };
}
