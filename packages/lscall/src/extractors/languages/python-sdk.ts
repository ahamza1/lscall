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
 *   openai, anthropic   a base URL can name another provider: llmEndpoint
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
const MODULE_CALLS = /^(?:a?create|stream|parse|generate|edit|create_variation)$/;
/**
 * Facts of LLM clients whose base URL makes them other than exactly their SDK's vendor: SDK clients become
 * `__llm_endpoint__` / `__llm_endpoint_vertex__` (ctorArg0 = vendor, rules `*-python-endpoint*`).
 * `openai.base_url = ...` counts for the module's own calls: `__llm_saas__` / `__llm_vertex__` creations.
 */
export function endpointFacts(project: PyProject, mod: PyModule, facts: LangFileFacts): void {
  if (!project.imports("openai") && !project.imports("anthropic")) return;
  const { ctx } = project;
  const at = (module: string, ctor: string | undefined, kwargs: Record<string, ArgView> | undefined) => {
    const c = SDK_CLIENTS.find((x) => x.module.test(module) && x.ctor.test(ctor ?? ""));
    const key = c?.base.find((k) => kwargs && Object.hasOwn(kwargs, k));
    return c && key ? llmEndpoint(ctx, c.vendor, kwargs![key], c.required) : undefined;
  };
  for (const f of facts.calls) {
    const { binding: b } = f;
    const vendor = b.origin === "import" ? undefined : at(b.module, b.ctorName, b.ctorKwargs);
    if (vendor) f.binding = { ...b, ctorName: vendor.text === "vertexai" ? "__llm_endpoint_vertex__" : "__llm_endpoint__", ctorArgs: [vendor] };
  }
  const global = globalBase(mod, "openai");
  for (const f of facts.creations) {
    const vendor = f.module === "openai" && MODULE_CALLS.test(f.ctorName ?? "") ? llmEndpoint(ctx, "openai", f.kwargs?.api_base ?? global) : undefined;
    if (vendor) Object.assign(f, llmCreation(vendor));
  }
}
/** Synthetic creation for the rules `openai-python-module-endpoint*`. */
const llmCreation = (vendor: LiteralView) => {
  const name = vendor.text === "vertexai" ? "__llm_vertex__" : "__llm_saas__";
  return { module: "openai", importedName: name, ctorName: name, args: [vendor] };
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
  if (!project.imports("stomp")) return;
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
  /** A value given as a function is emitted once per value that branches allow. */
  const emit = (kind: "producers" | "consumers", system: string, value: NamedValue | (() => NamedValue), at: SyntaxNode, framework: string) => {
    for (const v of typeof value === "function" ? project.alternatives(value).map((a) => a.value) : [value]) {
      facts[kind].push({ system, topic: v.topic, confidence: v.confidence, reason: v.reason, evidence: v.evidence, loc: file.loc(at), framework });
    }
  };
  stomp();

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
}
