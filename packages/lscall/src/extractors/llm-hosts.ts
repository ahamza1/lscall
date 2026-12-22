/**
 * LLM provider behind the host of a base URL. Shared by the TypeScript (llm-endpoint.ts) and Python extractors, so it
 * has no imports. Providers are `saas:` vendors, except `vertexai`, which is `cloud:vertexai`.
 */
const HOSTS: [RegExp, string][] = [
  [/^(?:[\w-]+\.)?api\.openai\.com$/, "openai"],
  [/\.(?:openai\.azure|cognitiveservices\.azure|services\.ai\.azure)\.com$/, "azure-openai"],
  [/^api\.anthropic\.com$/, "anthropic"],
  [/^generativelanguage\.googleapis\.com$/, "gemini"],
  [/^(?:.+-)?aiplatform\.googleapis\.com$/, "vertexai"],
  [/^bedrock-runtime\..+\.amazonaws\.com$/, "bedrock"],
];

/** Host of an absolute URL, lower case, without credentials and port; it may contain `${...}` placeholders. */
export function hostOf(url: string): string | undefined {
  return /^(?:[a-z][a-z0-9+.-]*:)?\/\/(?:[^/?#@]*@)?([^/?#]+)/i.exec(url)?.[1].replace(/:\d*$/, "").toLowerCase();
}

/** Provider that serves a host (as returned by `hostOf`); undefined for every other host. */
export function providerOfHost(host: string): string | undefined {
  return HOSTS.find(([re]) => re.test(host))?.[1];
}
