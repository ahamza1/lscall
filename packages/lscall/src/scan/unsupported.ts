import type { LanguageId } from "../extractors/languages/ids.js";
import type { MatchFileFacts } from "../extractors/languages/types.js";
import type { RulePack } from "../rules/schema.js";

/**
 * Boundary SDKs lscall recognises but has no rule for. A scan that imports one is missing edges, which must be
 * loud rather than look like a complete graph, so the CLI warns (nothing is added to graph.json).
 *
 * The list is curated: only packages whose sole purpose is talking to another process, so ordinary libraries never
 * warn. An entry goes quiet by itself once a loaded pack (built-in or `--rules`) covers its module; delete it when a
 * language EXTRACTOR starts handling it, since that is not visible in the packs.
 *
 * Prefixes match whole module segments (`/`, `.`, `::` or `\` separated); a trailing `*` matches any suffix.
 */
export const KNOWN: Partial<Record<LanguageId, Record<string, string[]>>> = {
  ts: {
    Cassandra: ["cassandra-driver"],
    Neo4j: ["neo4j-driver"],
    DuckDB: ["@duckdb/node-api", "duckdb"],
    Databricks: ["@databricks/sql"],
    Couchbase: ["couchbase"],
    InfluxDB: ["@influxdata/influxdb-client"],
    Milvus: ["@zilliz/milvus2-sdk-node"],
    Chroma: ["chromadb"],
    Meilisearch: ["meilisearch"],
    Algolia: ["algoliasearch"],
    Typesense: ["typesense"],
    OpenSearch: ["@opensearch-project/opensearch"],
    "Azure Cosmos DB": ["@azure/cosmos"],
    "Azure Event Hubs": ["@azure/event-hubs"],
    Pulsar: ["pulsar-client"],
    MQTT: ["mqtt"],
    "Socket.IO": ["socket.io", "socket.io-client"],
    "Trigger.dev": ["@trigger.dev/sdk"],
    "AWS Step Functions": ["@aws-sdk/client-sfn"],
    Mistral: ["@mistralai/mistralai"],
    Groq: ["groq-sdk"],
    Cohere: ["cohere-ai"],
    Ollama: ["ollama"],
    Shopify: ["@shopify/shopify-api"],
    HubSpot: ["@hubspot/api-client"],
    Salesforce: ["jsforce"],
    Plaid: ["plaid"],
    PayPal: ["@paypal/paypal-server-sdk"],
    Mailgun: ["mailgun.js"],
    Postmark: ["postmark"],
    Segment: ["@segment/analytics-node"],
    Temporal: ["@temporalio/client", "@temporalio/worker", "@temporalio/workflow"],
    Inngest: ["inngest"],
    NATS: ["nats", "nats.ws", "@nats-io"],
    ClickHouse: ["@clickhouse/client", "@clickhouse/client-web"],
    Snowflake: ["snowflake-sdk"],
    Pinecone: ["@pinecone-database/pinecone"],
    Qdrant: ["@qdrant/js-client-rest", "@qdrant/js-client-grpc"],
    Weaviate: ["weaviate-client", "weaviate-ts-client"],
    tRPC: ["@trpc/server", "@trpc/client"],
    MCP: ["@modelcontextprotocol/sdk", "fastmcp"],
    Clerk: ["@clerk/backend", "@clerk/nextjs", "@clerk/express"],
    WorkOS: ["@workos-inc/node"],
    Resend: ["resend"],
    LaunchDarkly: ["@launchdarkly/node-server-sdk", "launchdarkly-node-server-sdk"],
    PostHog: ["posthog-node", "posthog-js"],
    Slack: ["@slack/web-api", "@slack/bolt", "@slack/webhook"],
    GitHub: ["octokit", "@octokit/rest", "@octokit/core", "@octokit/action", "@octokit/app", "@actions/github"],
    "Microsoft Entra ID": ["@azure/msal-node", "@azure/msal-browser"],
    "Vercel AI SDK": ["ai", "@ai-sdk"],
    LangChain: ["langchain", "@langchain/openai", "@langchain/azure-openai", "@langchain/anthropic", "@langchain/google-genai", "@langchain/google-vertexai", "@langchain/google-vertexai-web", "@langchain/aws", "@langchain/community"],
    PlanetScale: ["@planetscale/database"],
    "Valkey GLIDE": ["@valkey/valkey-glide"],
  },
  py: {
    Cassandra: ["cassandra"],
    Neo4j: ["neo4j"],
    DuckDB: ["duckdb"],
    Databricks: ["databricks.sql"],
    Couchbase: ["couchbase"],
    InfluxDB: ["influxdb_client"],
    Milvus: ["pymilvus"],
    Chroma: ["chromadb"],
    OpenSearch: ["opensearchpy"],
    "Azure Cosmos DB": ["azure.cosmos"],
    "Azure Event Hubs": ["azure.eventhub"],
    Pulsar: ["pulsar"],
    MQTT: ["paho.mqtt"],
    Dramatiq: ["dramatiq"],
    Peewee: ["peewee"],
    RQ: ["rq"],
    Airflow: ["airflow"],
    Mistral: ["mistralai"],
    Groq: ["groq"],
    Cohere: ["cohere"],
    Ollama: ["ollama"],
    Salesforce: ["simple_salesforce"],
    Plaid: ["plaid"],
    Temporal: ["temporalio"],
    Inngest: ["inngest"],
    NATS: ["nats"],
    ClickHouse: ["clickhouse_connect", "clickhouse_driver"],
    Snowflake: ["snowflake"],
    Pinecone: ["pinecone"],
    Qdrant: ["qdrant_client"],
    Weaviate: ["weaviate"],
    MCP: ["mcp", "fastmcp"],
    Clerk: ["clerk_backend_api"],
    WorkOS: ["workos"],
    Resend: ["resend"],
    LaunchDarkly: ["ldclient"],
    PostHog: ["posthog"],
    Slack: ["slack_sdk", "slack_bolt"],
    GitHub: ["github"],
    "Microsoft Entra ID": ["msal"],
    LiteLLM: ["litellm", "langchain_litellm"],
    LangChain: ["langchain_openai", "langchain_anthropic", "langchain_aws", "langchain.chat_models", "langchain.llms", "langchain.embeddings", "langchain_community.chat_models", "langchain_community.llms", "langchain_community.embeddings"],
  },
  go: {
    Cassandra: ["github.com/gocql/gocql", "github.com/apache/cassandra-gocql-driver"],
    Neo4j: ["github.com/neo4j/neo4j-go-driver"],
    Milvus: ["github.com/milvus-io/milvus-sdk-go"],
    OpenSearch: ["github.com/opensearch-project/opensearch-go"],
    Pulsar: ["github.com/apache/pulsar-client-go"],
    MQTT: ["github.com/eclipse/paho.mqtt.golang"],
    "Azure Cosmos DB": ["github.com/Azure/azure-sdk-for-go/sdk/data/azcosmos"],
    "Connect RPC": ["connectrpc.com/connect"],
    Twirp: ["github.com/twitchtv/twirp"],
    Dapr: ["github.com/dapr/go-sdk"],
    MCP: ["github.com/mark3labs/mcp-go", "github.com/modelcontextprotocol/go-sdk"],
    Temporal: ["go.temporal.io/sdk"],
    NATS: ["github.com/nats-io/nats.go"],
    Pinecone: ["github.com/pinecone-io/go-pinecone"],
    Qdrant: ["github.com/qdrant/go-client"],
    Weaviate: ["github.com/weaviate/weaviate-go-client"],
    Clerk: ["github.com/clerk/clerk-sdk-go"],
    WorkOS: ["github.com/workos/workos-go"],
    Resend: ["github.com/resend/resend-go"],
    LaunchDarkly: ["github.com/launchdarkly/go-server-sdk"],
    PostHog: ["github.com/posthog/posthog-go"],
    ClickHouse: ["github.com/ClickHouse/clickhouse-go"],
    Snowflake: ["github.com/snowflakedb/gosnowflake"],
    Slack: ["github.com/slack-go/slack"],
    GitHub: ["github.com/google/go-github", "github.com/shurcooL/githubv4"],
  },
  java: {},
  kotlin: {},
  cs: {
    Cassandra: ["Cassandra"],
    Neo4j: ["Neo4j.Driver"],
    "Azure Cosmos DB": ["Microsoft.Azure.Cosmos"],
    "Azure Event Hubs": ["Azure.Messaging.EventHubs"],
    RestSharp: ["RestSharp"],
    Flurl: ["Flurl.Http"],
    Pulsar: ["DotPulsar"],
    MQTT: ["MQTTnet"],
    Hangfire: ["Hangfire"],
    Dapr: ["Dapr.Client"],
    Temporal: ["Temporalio"],
    NATS: ["NATS.Client", "NATS.Net"],
    ClickHouse: ["ClickHouse.Client"],
    Snowflake: ["Snowflake.Data"],
    Pinecone: ["Pinecone"],
    Qdrant: ["Qdrant.Client"],
    Weaviate: ["Weaviate.Client"],
    LaunchDarkly: ["LaunchDarkly.Sdk.Server"],
    PostHog: ["PostHog"],
    Slack: ["SlackNet"],
    GitHub: ["Octokit"],
  },
  rb: {
    Cassandra: ["cassandra"],
    Neo4j: ["neo4j-ruby-driver", "neo4j/driver"],
    Temporal: ["temporalio"],
    NATS: ["nats"],
    ClickHouse: ["click_house"],
    Snowflake: ["rb_snowflake_client"],
    Pinecone: ["pinecone"],
    Qdrant: ["qdrant"],
    Weaviate: ["weaviate"],
    Clerk: ["clerk"],
    WorkOS: ["workos"],
    Resend: ["resend"],
    LaunchDarkly: ["ldclient-rb"],
    PostHog: ["posthog"],
    Slack: ["slack-ruby-client", "slack-notifier"],
    GitHub: ["octokit"],
  },
  rs: {
    Cassandra: ["scylla", "cdrs_tokio"],
    Neo4j: ["neo4rs"],
    Pulsar: ["pulsar"],
    MQTT: ["rumqttc"],
    NATS: ["async_nats"],
    ClickHouse: ["clickhouse"],
    Qdrant: ["qdrant_client"],
    Temporal: ["temporalio_sdk", "temporalio_client"],
    Slack: ["slack_morphism"],
    GitHub: ["octocrab"],
  },
};
const JVM: Record<string, string[]> = {
  Cassandra: ["com.datastax.oss.driver", "org.springframework.data.cassandra"],
  Neo4j: ["org.neo4j.driver", "org.springframework.data.neo4j"],
  Couchbase: ["com.couchbase.client"],
  Milvus: ["io.milvus"],
  OpenSearch: ["org.opensearch.client"],
  "Azure Cosmos DB": ["com.azure.cosmos"],
  "Azure Event Hubs": ["com.azure.messaging.eventhubs"],
  Pulsar: ["org.apache.pulsar.client", "org.springframework.pulsar"],
  MQTT: ["org.eclipse.paho.client", "com.hivemq.client"],
  Retrofit: ["retrofit2"],
  "Spring Cloud Stream": ["org.springframework.cloud.stream"],
  "Kafka Streams": ["org.apache.kafka.streams"],
  jOOQ: ["org.jooq"],
  MyBatis: ["org.apache.ibatis"],
  Dapr: ["io.dapr.client"],
  Temporal: ["io.temporal"],
  NATS: ["io.nats.client"],
  "Vert.x Web": ["io.vertx.ext.web", "io.quarkus.vertx.web"],
};
KNOWN.java = JVM;
KNOWN.kotlin = { ...JVM, Exposed: ["org.jetbrains.exposed"] };

/** Rule prefixes spanning a family of products: matching one does not mean the product is supported. */
const FAMILY = new Set(["org.springframework.data*"]);

function covers(prefix: string, module: string): boolean {
  if (prefix.endsWith("*")) return module.startsWith(prefix.slice(0, -1));
  return module === prefix || (module.startsWith(prefix) && /^(?:[/.\\]|::)/.test(module.slice(prefix.length))) || (/[/.]$/.test(prefix) && module.startsWith(prefix));
}

const rulePrefixes = (r: RulePack["rules"][number]) => [r.match.importPrefix].flat().filter((x) => !FAMILY.has(x));

export interface UnsupportedSdk {
  name: string;
  language: LanguageId;
  /** Number of distinct files importing it. */
  files: number;
  /** First importing file (sorted), as `file:line`. */
  example: string;
}

/** Whether a built-in or custom rule of `packs` can match imports of `module` in `language`. */
export function isRuled(language: LanguageId, module: string, packs: readonly RulePack[]): boolean {
  return packs.some((p) => (p.languages ?? ["ts"]).includes(language) && p.rules.some((r) => rulePrefixes(r).some((x) => covers(x, module))));
}

/** Known SDKs imported by `files` that no rule of `packs` can match, sorted by (name, language). */
export function unsupportedSdks(files: readonly MatchFileFacts[], packs: readonly RulePack[]): UnsupportedSdk[] {
  const prefixes = new Map<LanguageId, string[]>();
  for (const p of packs) {
    for (const l of p.languages ?? (["ts"] as LanguageId[])) {
      const list = prefixes.get(l) ?? [];
      for (const r of p.rules) list.push(...rulePrefixes(r));
      prefixes.set(l, list);
    }
  }
  const hits = new Map<string, { name: string; language: LanguageId; at: Map<string, number> }>();
  for (const f of files) {
    const known = Object.entries(KNOWN[f.language] ?? {});
    if (!known.length) continue;
    const ruled = prefixes.get(f.language) ?? [];
    for (const imp of f.imports) {
      // `from google.cloud import x` / `import com.acme.X` may name the SDK only together with the symbol
      const mods = [imp.module, `${imp.module}.${imp.importedName}`];
      for (const [name, list] of known) {
        if (!mods.some((m) => list.some((k) => covers(k, m))) || mods.some((m) => ruled.some((r) => covers(r, m)))) continue;
        const key = `${name}\u0000${f.language}`;
        let h = hits.get(key);
        if (!h) hits.set(key, (h = { name, language: f.language, at: new Map() }));
        if (!h.at.has(f.rel)) h.at.set(f.rel, imp.loc.line);
      }
    }
  }
  return [...hits.keys()].sort().map((k) => {
    const h = hits.get(k)!;
    const first = [...h.at.keys()].sort()[0];
    return { name: h.name, language: h.language, files: h.at.size, example: `${first}:${h.at.get(first)}` };
  });
}

export function unsupportedWarning(s: UnsupportedSdk): string {
  return `warning: ${s.name} is imported in ${s.files} ${s.language} file(s) but has no rule, so its calls are missing from the graph (${s.example}); add one with --rules`;
}
