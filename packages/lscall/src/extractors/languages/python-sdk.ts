import type { Confidence } from "../../core/types.js";
import type { ExtractContext } from "../types.js";
import { hostOf, providerOfHost } from "../llm-hosts.js";
import type { ArgView, LangFileFacts } from "./index.js";
import { LiteralView, type PyModule, type PyProject, type PyVal } from "./python-project.js";
import { type CallInfo, type SyntaxNode } from "./sitter.js";

/**
 * SDKs whose facts need more than one call expression (class decorators, names defined in other modules, value
 * mapping), so they cannot be YAML rules:
 *   stomp.py   `conn.send("/queue/orders", body)` / `conn.subscribe("/topic/x", id=)` -> queue:jms:<name>
 *   LiteLLM    `completion(model="anthropic/claude-...")`, `Router(model_list=)`, LangChain `init_chat_model`
 *              -> synthetic creation `__llm_saas__` (vendor) / `__llm_vertex__`, rules `llm-provider*`
 *              (a base URL can name another provider, also for the OpenAI and Anthropic SDKs: llmEndpoint)
 */

export interface NamedValue {
  topic: string | null;
  confidence: Confidence;
  reason?: string;
  evidence?: string[];
}

/**
 * Vendor behind the base URL of an LLM client (as llm-endpoint.ts for TypeScript): the provider of a known host, else
 * `own`, the vendor of the SDK, with a reason. `required`: the URL is a mandatory setting, so an unknown one says nothing.
 * Undefined when the URL changes nothing.
 */
export function llmEndpoint(ctx: ExtractContext, own: string, base: ArgView | undefined, required = false): LiteralView | undefined {
  if (!base || base.bareText === "None") return undefined;
  const r = base.resolveString(ctx);
  const host = hostOf(r.text);
  const known = host && providerOfHost(host);
  if (known) return known === own && !r.notes.length ? undefined : new LiteralView(known, r.notes);
  if (!host || r.problems.length) return required ? undefined : new LiteralView(own, [`the base URL is not statically known; ${own} is assumed`]);
  return new LiteralView(own, [`custom base URL ${r.text}; the provider behind it is unknown`]);
}

interface LlmClient {
  module: RegExp;
  ctor: RegExp;
  vendor: string;
  /** Keywords that hold the URL. */
  base: string[];
  required?: boolean;
}
const SDK_CLIENTS: LlmClient[] = [
  { module: /^openai$/, ctor: /^(?:Async)?OpenAI$/, vendor: "openai", base: ["base_url"] },
  { module: /^openai$/, ctor: /^(?:Async)?AzureOpenAI$/, vendor: "azure-openai", base: ["azure_endpoint", "base_url"], required: true },
  { module: /^anthropic$/, ctor: /^(?:Async)?Anthropic$/, vendor: "anthropic", base: ["base_url"] },
];
const LANGCHAIN_CLIENTS: LlmClient[] = [
  { module: /^langchain(?:$|[._])/, ctor: /^(?:ChatOpenAI|OpenAI|OpenAIEmbeddings)$/, vendor: "openai", base: ["base_url", "openai_api_base"] },
  { module: /^langchain(?:$|[._])/, ctor: /^(?:AzureChatOpenAI|AzureOpenAI|AzureOpenAIEmbeddings)$/, vendor: "azure-openai", base: ["azure_endpoint", "base_url"], required: true },
  { module: /^langchain(?:$|[._])/, ctor: /^(?:ChatAnthropic|AnthropicLLM)$/, vendor: "anthropic", base: ["base_url", "anthropic_api_url"] },
];
const MODULE_CALLS = /^(?:a?create|stream|parse|generate|edit|create_variation)$/;
/**
 * Facts of LLM clients whose base URL makes them other than exactly their SDK's vendor: SDK clients become
 * `__llm_endpoint__` / `__llm_endpoint_vertex__` (ctorArg0 = vendor, rules `*-python-endpoint*`), LangChain classes
 * `__llm_saas__` / `__llm_vertex__` creations. `openai.base_url = ...` counts for the module's own calls.
 */
export function endpointFacts(project: PyProject, mod: PyModule, facts: LangFileFacts): void {
  if (!project.imports("openai") && !project.imports("anthropic") && !project.imports("langchain\\w*")) return;
  const { ctx } = project;
  const at = (clients: LlmClient[], module: string, ctor: string | undefined, kwargs: Record<string, ArgView> | undefined) => {
    const c = clients.find((x) => x.module.test(module) && x.ctor.test(ctor ?? ""));
    const key = c?.base.find((k) => kwargs && Object.hasOwn(kwargs, k));
    return c && key ? llmEndpoint(ctx, c.vendor, kwargs![key], c.required) : undefined;
  };
  for (const f of facts.calls) {
    const { binding: b } = f;
    const vendor = b.origin === "import" ? undefined : at(SDK_CLIENTS, b.module, b.ctorName, b.ctorKwargs);
    if (vendor) f.binding = { ...b, ctorName: vendor.text === "vertexai" ? "__llm_endpoint_vertex__" : "__llm_endpoint__", ctorArgs: [vendor] };
  }
  const global = globalBase(mod, "openai");
  for (const f of facts.creations) {
    const vendor = f.module === "openai" && MODULE_CALLS.test(f.ctorName ?? "") ? llmEndpoint(ctx, "openai", f.kwargs?.api_base ?? global) : at(LANGCHAIN_CLIENTS, f.module, f.ctorName, f.kwargs);
    if (vendor) Object.assign(f, llmCreation(vendor));
  }
}
/** Synthetic creation for the rules `llm-provider*`. */
const llmCreation = (vendor: LiteralView) => {
  const name = vendor.text === "vertexai" ? "__llm_vertex__" : "__llm_saas__";
  return { module: "litellm", importedName: name, ctorName: name, args: [vendor] };
};
/** The last `<package>.api_base = ...` / `.base_url = ...` of the file. */
function globalBase(mod: PyModule, pkg: string): ArgView | undefined {
  if (!/\.(?:api_base|base_url)\s*=[^=]/.test(mod.file.source)) return undefined;
  const set = mod.binders.filter((b) => b.type === "assignment" && [`${pkg}.api_base`, `${pkg}.base_url`].includes(b.childForFieldName("left")?.text ?? "")).pop();
  const value = set?.childForFieldName("right");
  return value ? mod.file.view(value) : undefined;
}

const kwOf = (c: CallInfo, name: string) => c.kwargs.find(([k]) => k === name)?.[1];

/** A name-like expression: literal = exact, via const / env / config = inferred, else dynamic. */
export function valueOf(mod: PyModule, node: SyntaxNode, what = "topic"): NamedValue {
  const r = mod.file.resolve(node);
  const dyn = r.problems.length > 0 || r.text.includes("${") || r.text === "";
  const reasons = [...r.notes, ...r.problems];
  return {
    topic: dyn ? null : r.text,
    confidence: dyn ? "dynamic" : r.notes.length ? "inferred" : "exact",
    reason: dyn ? `${what} not statically resolvable: ${node.text.slice(0, 80)}${reasons.length ? ` (${reasons.join("; ")})` : ""}` : reasons.join("; ") || undefined,
    evidence: r.evidence && r.evidence.length ? r.evidence : undefined,
  };
}

export function sdkFacts(project: PyProject, mod: PyModule, facts: LangFileFacts, callNodes: SyntaxNode[]): void {
  const uses = (pkg: string) => project.imports(pkg);
  const wanted = { stomp: uses("stomp"), llm: uses("litellm") || uses("langchain\\w*") };
  if (!Object.values(wanted).some(Boolean)) return;
  const { file } = mod;
  const calls = callNodes.flatMap((n) => {
    const c = file.call(n);
    const fn = n.childForFieldName("function");
    if (!c || !fn) return [];
    return [{ n, c, fn, method: fn.type === "attribute" ? (fn.childForFieldName("attribute")?.text ?? "") : fn.text }];
  });
  type Call = (typeof calls)[number];
  const receiver = (x: Call): PyVal[] => (x.fn.type === "attribute" ? project.evalAll(mod, x.fn.childForFieldName("object")!) : []);
  const isA = (v: PyVal, re: RegExp) => project.typeNames(v).some((t) => re.test(t));
  const extFn = (fn: SyntaxNode): string => {
    const v = project.eval(mod, fn);
    return v?.k === "ext" ? v.fq : "";
  };
  /** A value given as a function is emitted once per value that branches allow. */
  const emit = (kind: "producers" | "consumers", system: string, value: NamedValue | (() => NamedValue), at: SyntaxNode, framework: string) => {
    for (const v of typeof value === "function" ? project.alternatives(value).map((a) => a.value) : [value]) {
      facts[kind].push({ system, topic: v.topic, confidence: v.confidence, reason: v.reason, evidence: v.evidence, loc: file.loc(at), framework });
    }
  };
  const creation = (module: string, ctorName: string, args: LiteralView[], at: SyntaxNode) =>
    facts.creations.push({ module, importedName: ctorName, ctorName, args, isNew: false, loc: file.loc(at) });

  if (wanted.stomp) stomp();
  if (wanted.llm) llm();

  // ---------------------------------------------------------------- stomp.py
  function stomp(): void {
    for (const x of calls) {
      if (x.method !== "send" && x.method !== "subscribe") continue;
      if (!receiver(x).some((v) => isA(v, /^stomp\.(?:\w+\.)*\w*Connection\d*$/))) continue;
      const node = x.c.args[0] ?? kwOf(x.c, "destination");
      const destination = (): NamedValue => {
        const v: NamedValue = node ? valueOf(mod, node, "destination") : { topic: null, confidence: "dynamic", reason: "stomp destination missing" };
        return v.topic ? { ...v, topic: v.topic.replace(/^\/(?:queue|topic)\/|^(?:queue|topic):\/\//, "").replace(/\?.*$/, "") } : v;
      };
      emit(x.method === "send" ? "producers" : "consumers", "jms", destination, x.n, "stomp.py");
    }
  }

  // ---------------------------------------------------------------- LiteLLM / LangChain init_chat_model
  function llm(): void {
    const globalLiteLlm = globalBase(mod, "litellm");
    const baseOf = (c: CallInfo) => kwOf(c, "api_base") ?? kwOf(c, "base_url");
    const push = (m: PyModule, modelNode: SyntaxNode | undefined, providerNode: SyntaxNode | undefined, sep: "/" | ":", at: SyntaxNode, baseNode?: SyntaxNode) => {
      const model = modelNode && modelNode.type !== "none" ? m.file.resolve(modelNode) : undefined;
      const prov = providerNode && providerNode.type !== "none" ? m.file.resolve(providerNode) : undefined;
      const notes = [...(model?.notes ?? []), ...(prov?.notes ?? [])];
      const prefix = prov ? prov.text : model?.text.includes(sep) ? model.text.slice(0, model.text.indexOf(sep)) : undefined;
      let vendor = prefix !== undefined ? LLM_PROVIDERS[prefix.toLowerCase()] : undefined;
      if (!vendor && prefix === undefined && model) {
        vendor = LLM_MODELS.find(([re]) => re.test(model.text))?.[1];
        if (vendor) notes.push(`provider derived from the model name ${model.text}`);
      }
      const base = baseNode ? m.file.view(baseNode) : sep === "/" ? globalLiteLlm : undefined;
      const endpoint = vendor ? llmEndpoint(project.ctx, vendor, base, vendor === "azure-openai") : undefined;
      if (endpoint) {
        const { ctorName, args } = llmCreation(new LiteralView(endpoint.text, [...endpoint.notes, ...notes]));
        creation("litellm", ctorName, args, at);
      }
      else if (vendor === "vertexai") creation("litellm", "__llm_vertex__", [], at);
      else if (vendor) creation("litellm", "__llm_saas__", [new LiteralView(vendor, notes)], at);
      else creation("litellm", "__llm_saas__", [new LiteralView(modelNode?.text ?? "model", [], [prefix !== undefined && !prefix.includes("${") ? `unknown LLM provider "${prefix}"` : "LLM provider not statically known"])], at);
    };
    for (const x of calls) {
      // a plain name may be an alias (`from litellm import completion as ask`), so it is always looked up
      if (x.fn.type !== "identifier" && !/^(?:a?(?:text_)?completion|a?embedding|a?image_generation|a?responses|a?moderation|a?transcription|a?speech|Router|init_chat_model|ChatLiteLLM)$/.test(x.method)) continue;
      const fq = extFn(x.fn);
      const model = x.c.args[0] ?? kwOf(x.c, "model");
      if (/^langchain\.(?:\w+\.)*init_chat_model$/.test(fq)) push(mod, model, kwOf(x.c, "model_provider"), ":", x.n, baseOf(x.c));
      else if (/^langchain_(?:litellm|community)\.(?:\w+\.)*ChatLiteLLM$/.test(fq)) push(mod, kwOf(x.c, "model") ?? kwOf(x.c, "model_name"), undefined, "/", x.n, baseOf(x.c));
      else if (/^litellm\.(?:\w+\.)*Router$/.test(fq)) {
        const list = kwOf(x.c, "model_list") ?? x.c.args[0];
        const items = list ? project.listItems(mod, list) : undefined;
        if (!items) push(mod, list, undefined, "/", x.n);
        for (const i of items ?? []) {
          const params = i.mod.file.objectEntries(i.node)?.entries.get("litellm_params");
          const entries = params ? i.mod.file.objectEntries(params)?.entries : undefined;
          push(i.mod, entries?.get("model"), entries?.get("custom_llm_provider"), "/", i.mod === mod ? i.node : x.n, entries?.get("api_base") ?? entries?.get("base_url"));
        }
      } else if (/^litellm\.(?:main\.)?a?(?:text_completion|completion|embedding|image_generation|responses|moderation|transcription|speech)$/.test(fq)) {
        // the input / prompt comes first in these
        push(mod, /(?:responses|moderation|image_generation|text_completion)$/.test(fq) ? (kwOf(x.c, "model") ?? x.c.args[1]) : model, kwOf(x.c, "custom_llm_provider"), "/", x.n, baseOf(x.c));
      }
    }
  }
}

/** LiteLLM / LangChain provider keys -> existing `saas:` vendor (`vertexai` = cloud:vertexai). */
const LLM_PROVIDERS: Record<string, string | undefined> = Object.assign(Object.create(null) as Record<string, string>, {
  openai: "openai",
  "text-completion-openai": "openai",
  azure: "azure-openai",
  azure_openai: "azure-openai",
  azure_text: "azure-openai",
  anthropic: "anthropic",
  gemini: "gemini",
  google_genai: "gemini",
  bedrock: "bedrock",
  bedrock_converse: "bedrock",
  vertex_ai: "vertexai",
  vertex_ai_beta: "vertexai",
  google_vertexai: "vertexai",
});
/** Models that LiteLLM and LangChain accept without a provider prefix. */
const LLM_MODELS: [RegExp, string][] = [
  [/^(?:gpt-|chatgpt-|o[1345](?:-|$)|text-embedding-(?:3|ada)|dall-e|whisper-|tts-|omni-moderation|text-moderation)/, "openai"],
  [/^claude/, "anthropic"],
  [/^gemini-/, "vertexai"],
];
