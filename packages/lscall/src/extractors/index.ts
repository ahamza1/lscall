import type { Extractor } from "./types.js";
import { openapiExtractor } from "./openapi.js";
import { graphqlExtractor } from "./graphql.js";
import { protoExtractor } from "./proto.js";
import { asyncapiExtractor } from "./asyncapi.js";
import { prismaSqlExtractor } from "./prisma-sql.js";
import { tsAiExtractor } from "./ts-ai.js";
import { tsHttpExtractor } from "./ts-http.js";
import { tsJmsExtractor } from "./ts-jms.js";
import { tsKafkaExtractor } from "./ts-kafka.js";
import { tsNestExtractor } from "./ts-nest.js";
import { tsNextjsExtractor } from "./ts-nextjs.js";
import { polyglotExtractor } from "./languages/index.js";
import { rulesExtractor } from "./rules.js";
import { iacServerlessExtractor } from "./iac-serverless.js";
import { iacCloudformationExtractor } from "./iac-cloudformation.js";
import { iacIngressExtractor } from "./iac-ingress.js";

/**
 * Registered extractors, in deterministic order: contract/schema extractors first so spec-declared
 * owners win node merges, then the hardcoded TS extractors, then the Phase 3 polyglot
 * (tree-sitter) extractor — which also caches the language facts — then the rule-pack engine (over TS + language facts).
 */
export const extractors: Extractor[] = [
  openapiExtractor,
  graphqlExtractor,
  protoExtractor,
  asyncapiExtractor,
  prismaSqlExtractor,
  tsHttpExtractor,
  tsKafkaExtractor,
  tsNestExtractor,
  tsNextjsExtractor,
  tsJmsExtractor,
  tsAiExtractor,
  polyglotExtractor,
  rulesExtractor,
  iacServerlessExtractor,
  iacCloudformationExtractor,
  iacIngressExtractor,
];

/** Extractors that only examine TypeScript/JavaScript; skipped when `scan --lang` excludes `ts`. */
export const TS_ONLY_EXTRACTORS: ReadonlySet<string> = new Set(["ts-http", "ts-kafka", "ts-nest", "ts-nextjs", "ts-jms", "ts-ai"]);

/** Extractors to run for the given enabled languages (undefined => all languages). */
export function extractorsFor(languages: readonly string[] | undefined): Extractor[] {
  if (!languages || languages.includes("ts")) return extractors;
  return extractors.filter((e) => !TS_ONLY_EXTRACTORS.has(e.name));
}
