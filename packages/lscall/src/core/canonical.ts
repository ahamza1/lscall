import type { Layer } from "./types.js";
const METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]);

/** Normalize a URL path: strip origin/query/hash, `:id` and `${x}` -> `{id}`/`{x}`, collapse slashes, drop trailing slash. */
export function normalizePath(raw: string): string {
  let p = raw.trim();
  p = p.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]+/i, ""); // origin
  p = p.replace(/[?#].*$/, "");
  p = p.replace(/\$\{\s*([^}]*?)\s*\}/g, (_m, name: string) => `{${/^[A-Za-z_]\w*$/.test(name) ? name : "param"}}`);
  p = p.replace(/(^|\/):([A-Za-z_]\w*)\??/g, (_m, pre: string, name: string) => `${pre}{${name}}`);
  p = p.replace(/\/{2,}/g, "/");
  if (!p.startsWith("/")) p = "/" + p;
  if (p.length > 1) p = p.replace(/\/+$/, "");
  return p;
}

export function normalizeMethod(m: string): string {
  const u = m.trim().toUpperCase();
  return METHODS.has(u) ? u : "ANY";
}

export function httpId(method: string, path: string): string {
  return `http:${normalizeMethod(method)}:${normalizePath(path)}`;
}

export function kafkaId(topic: string): string {
  return `kafka:${topic.trim()}`;
}

export function serviceId(name: string): string {
  return `service:${name}`;
}

export function externalApiId(host: string): string {
  return `external:${host.toLowerCase()}`;
}

export function edgeId(source: string, kind: string, target: string): string {
  return `${source}|${kind}|${target}`;
}

// ------------------------------------------------------------------ Phase 2 canonical ids
//
// Prefix scheme (the stitcher merges on exact id equality, so every producer MUST use these):
//   db:<system>:<name>         data      system ∈ sql|prisma|mongo|redis|elastic|dynamodb|firestore|...
//                                         relational tables from SQL/drizzle/typeorm/pg -> db:sql:<table>
//                                         Prisma models (schema + client) -> db:prisma:<model>
//   queue:<system>:<name>      messaging system ∈ sqs|sns|rabbitmq|bullmq|asyncapi|pubsub|servicebus
//   kafka:<topic>              messaging (Phase 1, unchanged)
//   saas:<vendor>              saas      e.g. saas:stripe, saas:openai
//   cloud:<service>[:<name>]   cloud     e.g. cloud:s3:invoices, cloud:s3
//   telemetry:<vendor>         telemetry e.g. telemetry:sentry; secrets: cloud:secretsmanager[:name] tagged layer telemetry
//   graphql:<Type>.<field>     domain    Type ∈ Query|Mutation|Subscription
//   grpc:<pkg.Service>/<Method> domain
// Name segments are trimmed; db/queue names are lower-cased (SQL & ORM identifiers are case-insensitive
// in practice and Prisma clients expose `prisma.orderItem` for `model OrderItem`).

const seg = (s: string) => s.trim();

export function dbId(system: string, name: string): string {
  return `db:${seg(system).toLowerCase()}:${seg(name).toLowerCase()}`;
}

export function queueId(system: string, name: string): string {
  return `queue:${seg(system).toLowerCase()}:${seg(name)}`;
}

export function saasId(vendor: string): string {
  return `saas:${seg(vendor).toLowerCase()}`;
}

export function cloudId(service: string, name?: string): string {
  return name === undefined || name === "" ? `cloud:${seg(service).toLowerCase()}` : `cloud:${seg(service).toLowerCase()}:${seg(name)}`;
}

export function graphqlId(type: string, field: string): string {
  return `graphql:${seg(type)}.${seg(field)}`;
}

export function grpcId(serviceFqn: string, method: string): string {
  return `grpc:${seg(serviceFqn)}/${seg(method)}`;
}

/** Default layer of a node from its canonical id (used when an extractor/rule did not set one). */
export function layerOfId(id: string): Layer {
  const p = id.slice(0, id.indexOf(":") + 1);
  switch (p) {
    case "db:":
      return "data";
    case "queue:":
    case "kafka:":
      return "messaging";
    case "saas:":
    case "external:":
      return "saas";
    case "cloud:":
      return id.startsWith("cloud:secretsmanager") || id.startsWith("cloud:secretmanager") || id.startsWith("cloud:keyvault") ? "telemetry" : "cloud";
    case "telemetry:":
      return "telemetry";
    default:
      return "domain"; // service:, http:, graphql:, grpc:, unknown
  }
}

const LAYER_PRIORITY: Record<Layer, number> = { domain: 0, data: 1, messaging: 2, saas: 3, cloud: 4, telemetry: 5 };

/** Edge layer = the "most peripheral" endpoint layer (domain<data<messaging<saas<cloud<telemetry). */
export function edgeLayer(source: Layer, target: Layer): Layer {
  return LAYER_PRIORITY[source] >= LAYER_PRIORITY[target] ? source : target;
}

/**
 * Phase 3: normalize framework route-template syntax to the `{name}` form BEFORE httpId/normalizePath:
 *   Flask/Django `<int:id>` / `<id>` -> `{id}`; Django regex groups `(?P<pk>\d+)` -> `{pk}` (and `^`/`$`
 *   anchors dropped); Spring `{id:[0-9]+}` / ASP.NET `{id:int}`, `{id:int:min(1)}`, `{id?}`, `{id=5}`,
 *   `{*slug}`, `{**slug}` -> `{id}` / `{slug}`; catch-alls `/*path` -> `/{path}`, bare `*` / `**`
 *   segments -> `{wildcard}`. `:id` (gin/chi/echo/Express) is left to normalizePath. Idempotent.
 */
export function normalizeRouteTemplate(raw: string): string {
  let p = raw.trim();
  // Django regex routes
  if (/\(\?P<\w+>/.test(p) || /^\^/.test(p)) {
    p = p.replace(/\(\?P<(\w+)>[^)]*\)/g, (_m, n: string) => `{${n}}`).replace(/^\^/, "").replace(/\$$/, "");
  }
  // Flask / Django converters
  p = p.replace(/<(?:[A-Za-z_]\w*(?:\([^)]*\))?:)?([A-Za-z_]\w*)>/g, (_m, n: string) => `{${n}}`);
  // brace templates with constraints / defaults / optional / catch-all markers (nested braces in regexes)
  let out = "";
  for (let i = 0; i < p.length; i++) {
    if (p[i] !== "{" || p[i + 1] === "{") {
      out += p[i];
      continue;
    }
    let depth = 0;
    let j = i;
    for (; j < p.length; j++) {
      if (p[j] === "{") depth++;
      else if (p[j] === "}" && --depth === 0) break;
    }
    if (j >= p.length) {
      out += p.slice(i);
      break;
    }
    const inner = p.slice(i + 1, j);
    const m = /^\s*\**\s*([A-Za-z_]\w*)/.exec(inner);
    out += m ? `{${m[1]}}` : p.slice(i, j + 1);
    i = j;
  }
  p = out;
  // catch-alls
  p = p.replace(/(^|\/)\*{1,2}([A-Za-z_]\w*)(?=\/|$)/g, (_m, pre: string, n: string) => `${pre}{${n}}`);
  p = p.replace(/(^|\/)\*{1,2}(?=\/|$)/g, (_m, pre: string) => `${pre}{wildcard}`);
  return p;
}
