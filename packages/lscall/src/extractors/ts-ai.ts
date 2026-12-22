import { cloudId, saasId } from "../core/canonical.js";
import { customEndpoint, providerAt } from "./llm-endpoint.js";
import { getTsFacts } from "./ts-facts.js";
import { getOrigins } from "./ts-routers.js";
import { DYNAMIC, dynamic, exact, follow, Output, packageRef, sourcesOf, unwrap, weaken, type Name, type TargetSpec } from "./ts-sdk.js";
import { Node, SyntaxKind, propertyOf, tsFiles, nodesOfKind } from "./ts-shared.js";
import type { ExtractContext, ExtractResult, Extractor } from "./types.js";

/**
 * LLM wrappers whose provider is part of the model value -> the id of that provider (`saas:openai`, `saas:anthropic`,
 * `cloud:vertexai`, ...), never an id for the wrapper.
 *
 * - Vercel AI SDK (`ai`): `generateText|streamText|generateObject|streamObject|embed|...({ model })` and
 *   `new ToolLoopAgent({ model })`. The model is `openai("..")` / `openai.chat("..")` of `@ai-sdk/<provider>`, a
 *   `createOpenAI()` instance, `wrapLanguageModel`, `customProvider` / `createProviderRegistry` lookups, or a gateway
 *   string `"openai/gpt-.."`.
 * - LangChain: `initChatModel("openai:gpt-..", { modelProvider })`, `createAgent({ model: "openai:.." })`. The model
 *   classes (`new ChatOpenAI()`) are YAML rules.
 * - OpenAI, Anthropic and LangChain clients whose base URL is not plainly their own vendor (llm-endpoint.ts).
 * A provider lscall has no id for gives a dynamic edge that names it.
 */

/** Provider keys of `@ai-sdk/<key>`, the AI gateway and LangChain -> vendor. */
const PROVIDERS: Record<string, string> = {
  openai: "openai",
  azure: "azure-openai",
  "azure-openai": "azure-openai",
  anthropic: "anthropic",
  google: "gemini",
  "google-genai": "gemini",
  "google-vertex": "vertexai",
  vertex: "vertexai",
  "google-vertexai": "vertexai",
  "google-vertexai-web": "vertexai",
  "amazon-bedrock": "bedrock",
  bedrock: "bedrock",
};
/** Models LangChain accepts without a provider. */
const MODEL_NAMES: [RegExp, string][] = [
  [/^(?:gpt-|o[134](?:-|$))/, "openai"],
  [/^claude/, "anthropic"],
  [/^gemini/, "google-vertexai"],
];
const LABELS: Record<string, string> = { openai: "OpenAI API", "azure-openai": "Azure OpenAI", anthropic: "Anthropic API", gemini: "Google Gemini API", bedrock: "Amazon Bedrock" };
const AI_CALLS = /^(?:generateText|streamText|generateObject|streamObject|embed|embedMany|rerank|(?:experimental_)?(?:generateImage|generateSpeech|transcribe))$/;
const AI_AGENTS = /^(?:ToolLoopAgent|Experimental_Agent)$/;

const UNKNOWN = dynamic("LLM provider not statically known");
function provider(key: string): Name {
  const k = key.toLowerCase().replace(/_/g, "-");
  return Object.hasOwn(PROVIDERS, k) ? exact(PROVIDERS[k]) : dynamic(`unknown LLM provider "${key}"`);
}

export const tsAiExtractor: Extractor = {
  name: "ts-ai",
  extract(ctx: ExtractContext): ExtractResult {
    const out = new Output(ctx);
    const files = tsFiles(ctx);
    // OpenAI, Anthropic and LangChain clients with another base URL; the rest are YAML rules
    for (const f of getTsFacts(ctx).files) {
      for (const c of f.calls) {
        const e = c.isNew ? undefined : customEndpoint(ctx, c.binding.module, c.binding.ctorName, c.binding.ctorArgs);
        if (e?.calls?.test(c.calleePath.join("."))) out.link(f.service, "http_call", target(e.provider), e.provider, c.node);
      }
      for (const c of f.creations) {
        const e = customEndpoint(ctx, c.module, c.ctorName, c.args);
        if (e && !e.calls) out.link(f.service, "http_call", target(e.provider), e.provider, c.node);
      }
    }
    if (!files.some((sf) => /["'](?:ai|langchain(?:\/[\w/]+)?)["']/.test(sf.getFullText()))) return out.result(files.length);
    for (const sf of files) {
      const service = ctx.serviceOf(sf.getFilePath());
      const emit = (names: Name[], at: Node) => {
        for (const n of names) out.link(service, "http_call", target(n), n, at);
      };
      for (const call of [...nodesOfKind(sf, SyntaxKind.CallExpression), ...nodesOfKind(sf, SyntaxKind.NewExpression)]) {
        const callee = unwrap(call.getExpression());
        if (!Node.isIdentifier(callee) && !Node.isPropertyAccessExpression(callee)) continue;
        const ref = packageRef(ctx, callee);
        if (!ref) continue;
        const args = call.getArguments();
        const isNew = Node.isNewExpression(call);
        if (ref.mod === "ai" && (isNew ? AI_AGENTS : AI_CALLS).test(ref.name)) {
          const model = args[0] && optionOf(ctx, args[0], "model");
          emit(model ? modelProviders(ctx, model, "/") : [UNKNOWN], call);
        } else if (/^langchain(?:\/chat_models\/universal)?$/.test(ref.mod) && ref.name === "initChatModel" && !isNew) {
          const given = args[1] && optionOf(ctx, args[1], "modelProvider");
          emit(given ? [named(ctx, given, provider)] : args[0] ? modelProviders(ctx, args[0], ":") : [UNKNOWN], call);
        } else if (ref.mod === "langchain" && ref.name === "createAgent" && !isNew) {
          const model = args[0] && optionOf(ctx, args[0], "model");
          // a model instance is reported where it is created
          if (model && getOrigins(ctx).evaluate(model)?.k === "str") emit(modelProviders(ctx, model, ":"), call);
        }
      }
    }
    return out.result(files.length);
  },
};

function target(n: Name): TargetSpec {
  if (n.text === "vertexai") return { id: cloudId("vertexai"), label: "Vertex AI", kind: "cloud_resource", layer: "cloud", owner: "vertexai" };
  const vendor = n.confidence === "dynamic" ? DYNAMIC : n.text;
  return { id: saasId(vendor), label: LABELS[vendor] ?? vendor, kind: "external_api", layer: "saas", owner: vendor };
}

/** An option of an options object, also when the object is passed in from a caller. */
function optionOf(ctx: ExtractContext, options: Node, name: string): Node | undefined {
  return getOrigins(ctx).option(options, name) ?? sourcesOf(ctx, options).flatMap((s) => propertyOf(s, name) ?? [])[0];
}

/** Resolve a string, map it, and keep the weaker confidence of the two. */
function named(ctx: ExtractContext, expr: Node, map: (s: string) => Name): Name {
  const r = getOrigins(ctx).text(expr);
  // `openai/${model}` still names its provider
  if (/^\$\{/.test(r.text) || !r.text) return UNKNOWN;
  return weaken(map(r.text), r.notes.join("; ") || undefined);
}

function modelString(ctx: ExtractContext, expr: Node, sep: "/" | ":"): Name {
  return named(ctx, expr, (s) => {
    const i = s.indexOf(sep);
    const known = sep === ":" ? MODEL_NAMES.find(([re]) => re.test(s))?.[1] : undefined;
    if (i > 0 && !s.slice(0, i).includes("${")) return provider(s.slice(0, i));
    return known ? weaken(provider(known), `provider derived from the model name ${s}`) : UNKNOWN;
  });
}

/** Providers a model expression may use; `sep` splits `provider/model` strings. */
function modelProviders(ctx: ExtractContext, expr: Node, sep: "/" | ":", depth = 0): Name[] {
  if (depth > 6) return [UNKNOWN];
  const found = sourcesOf(ctx, expr).map((s): Name[] => {
    if (Node.isCallExpression(s)) return fromCall(ctx, s, depth);
    if (Node.isElementAccessExpression(s) || Node.isPropertyAccessExpression(s)) {
      // MODELS[tier]: every model of the table is possible
      const table = follow(ctx, s.getExpression());
      if (Node.isObjectLiteralExpression(table) && Node.isElementAccessExpression(s)) {
        const all = table.getProperties().flatMap((p) => (Node.isPropertyAssignment(p) ? modelProviders(ctx, p.getInitializerOrThrow(), sep, depth + 1) : []));
        if (all.length) return all.map((n) => weaken(n, `one of the models in ${s.getExpression().getText()}`));
      }
    }
    const n = modelString(ctx, s, sep);
    return [s === unwrap(expr) ? n : weaken(n, `model string comes from ${expr.getText().replace(/\s+/g, " ").slice(0, 60)}`)];
  });
  const byVendor = new Map<string, Name>();
  for (const n of found.flat()) {
    const key = n.confidence === "dynamic" ? `? ${n.reason}` : n.text;
    if (byVendor.get(key)?.confidence !== "exact") byVendor.set(key, n);
  }
  return byVendor.size ? [...byVendor.values()] : [UNKNOWN];
}

function fromCall(ctx: ExtractContext, call: Node, depth: number): Name[] {
  if (!Node.isCallExpression(call)) return [UNKNOWN];
  const callee = unwrap(call.getExpression());
  const arg = call.getArguments()[0];
  // openai("gpt") / openai.chat("gpt") / vertex.textEmbeddingModel("..")
  const root = Node.isPropertyAccessExpression(callee) ? callee.getExpression() : callee;
  const direct = packageRef(ctx, root);
  if (direct?.mod === "ai" || direct?.mod === "@ai-sdk/gateway") {
    if (direct.name === "gateway" && arg) return [modelString(ctx, arg, "/")];
    if (/^wrap\w+Model$/.test(direct.name) && arg) {
      const model = optionOf(ctx, arg, "model");
      return model ? modelProviders(ctx, model, "/", depth + 1) : [UNKNOWN];
    }
  }
  const own = direct && sdkProvider(direct.mod);
  if (own) return [own];
  for (const made of sourcesOf(ctx, root)) {
    if (!Node.isCallExpression(made)) continue;
    const factory = packageRef(ctx, made.getExpression());
    if (!factory) continue;
    const options = made.getArguments()[0];
    const p = sdkProvider(factory.mod);
    const base = p && options && optionOf(ctx, options, "baseURL");
    if (p) return [base ? providerAt(ctx, p, base) : p];
    if (factory.name === "createGateway" && arg) return [modelString(ctx, arg, "/")];
    if (factory.mod !== "ai" || !arg || !options) continue;
    const id = getOrigins(ctx).text(arg).text;
    if (/createProviderRegistry$/.test(factory.name)) {
      const key = id.split(":")[0];
      const entry = key && !key.includes("${") ? optionOf(ctx, options, key) : undefined;
      if (!entry) return [UNKNOWN];
      const ref = packageRef(ctx, entry) ?? sourcesOf(ctx, entry).flatMap((s) => (Node.isCallExpression(s) ? (packageRef(ctx, s.getExpression()) ?? []) : []))[0];
      return [(ref && sdkProvider(ref.mod)) ?? UNKNOWN];
    }
    if (/customProvider$/.test(factory.name)) {
      const group = Node.isPropertyAccessExpression(callee) && /mbedding/.test(callee.getName()) ? ["embeddingModels", "textEmbeddingModels"] : ["languageModels"];
      const models = group.flatMap((g) => optionOf(ctx, options, g) ?? [])[0];
      const entry = models && optionOf(ctx, models, id);
      return entry ? modelProviders(ctx, entry, "/", depth + 1) : [UNKNOWN];
    }
  }
  return [UNKNOWN];
}

/** Vendor of an `@ai-sdk/<provider>[/sub]` package. */
function sdkProvider(mod: string): Name | undefined {
  const key = /^@ai-sdk\/([^/]+)/.exec(mod)?.[1];
  return key && key !== "gateway" ? provider(key) : undefined;
}
