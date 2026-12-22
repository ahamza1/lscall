import { hostOf, providerOfHost } from "./llm-hosts.js";
import { getOrigins } from "./ts-routers.js";
import { exact, follow, weaken, type Name } from "./ts-sdk.js";
import { Node } from "./ts-shared.js";
import type { ExtractContext } from "./types.js";

/**
 * LLM SDK clients pointed at another server. Many providers speak the OpenAI protocol, so `new OpenAI({ baseURL })` is
 * not necessarily OpenAI: the host decides. A known host gives its provider; any other or unresolvable one keeps the
 * vendor of the SDK, inferred with a reason. The host table is in llm-hosts.ts, shared with Python.
 */

/** Provider behind `base`; `own` is the vendor of the SDK. */
export function providerAt(ctx: ExtractContext, own: Name, base: Node, required = false): Name {
  if (base.getText() === "undefined") return own;
  const r = getOrigins(ctx).text(base);
  const host = hostOf(r.text);
  // `https://${resource}.openai.azure.com` names its provider although a part is unknown
  const known = host && providerOfHost(host);
  if (known) return weaken(exact(known), r.notes.join("; ") || undefined);
  if (!host || r.problems.length) return required ? own : weaken(own, `the base URL is not statically known; ${own.text} is assumed`);
  return weaken(own, `custom base URL ${r.text}; the provider behind it is unknown`);
}

interface Client {
  module: RegExp;
  ctor?: RegExp;
  vendor: string;
  /** Option paths that hold the URL. */
  options: string[];
  /** The URL is a mandatory setting of the client, so an unknown one says nothing. */
  required?: boolean;
  /** Request methods, as in rules/saas.yaml; without it, creating the client counts. */
  calls?: RegExp;
}
const OPENAI_CALLS = /^(?:(?:beta\.)?chat\.completions\.(?:create|stream|parse)|responses\.(?:create|stream|parse)|(?:embeddings|audio\.\w+|moderations|files|batches)\.create|images\.(?:generate|edit|createVariation))$/;
const CLIENTS: Client[] = [
  { module: /^openai(?:\/|$)/, ctor: /^AzureOpenAI$/, vendor: "azure-openai", options: ["endpoint", "baseURL"], required: true, calls: OPENAI_CALLS },
  { module: /^openai(?:\/|$)/, vendor: "openai", options: ["baseURL"], calls: OPENAI_CALLS },
  { module: /^@anthropic-ai\/sdk(?:\/|$)/, vendor: "anthropic", options: ["baseURL"], calls: /^(?:(?:beta\.)?messages\.(?:create|stream|countTokens)|messages\.batches\.create|completions\.create)$/ },
  { module: /^(?:@langchain\/(?:openai|community)|langchain)(?:\/|$)/, ctor: /^(?:ChatOpenAI|OpenAI|OpenAIEmbeddings|OpenAIChat)$/, vendor: "openai", options: ["configuration.baseURL"] },
  { module: /^(?:@langchain\/(?:anthropic|community)|langchain)(?:\/|$)/, ctor: /^ChatAnthropic(?:Messages)?$/, vendor: "anthropic", options: ["anthropicApiUrl", "clientOptions.baseURL"] },
];

/** Provider and request methods of a client whose base URL makes it other than exactly its SDK's vendor. */
export function customEndpoint(ctx: ExtractContext, module: string, ctorName: string | undefined, args: Node[]): { provider: Name; calls?: RegExp } | undefined {
  const c = CLIENTS.find((x) => x.module.test(module) && (!x.ctor || x.ctor.test(ctorName ?? "")));
  if (!c || !args[0]) return undefined;
  for (const path of c.options) {
    let n: Node | undefined = args[0];
    for (const key of path.split(".")) n = n && getOrigins(ctx).option(follow(ctx, n), key);
    if (!n) continue;
    const provider = providerAt(ctx, exact(c.vendor), n, c.required);
    return provider.confidence === "exact" && provider.text === c.vendor ? undefined : { provider, calls: c.calls };
  }
  return undefined;
}
