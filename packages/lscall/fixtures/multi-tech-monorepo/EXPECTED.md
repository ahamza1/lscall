# multi-tech-monorepo: expected scan output

What a correct `lscall scan fixtures/multi-tech-monorepo` (built-in rule packs + config/IaC resolver
+ contract extractors + Phase 1 HTTP/Kafka) should produce. Paths are relative to the fixture root.
Services are package names with the `@acme/` scope removed.

Checked on 2026-12-19 against the in-tree engine. All extractors in `src/extractors/index.ts` ran,
with `rulesExtractor` added at the end, because at that time it wasn't yet in the registry. The graph
matched this file exactly: **29 nodes, 29 edges, unresolvedCount 1, filesScanned 10**.

## Nodes (29)

| id | kind | layer | confidence | service |
|---|---|---|---|---|
| `cloud:s3:acme-invoices` | cloud_resource | cloud | exact | s3 |
| `cloud:s3:acme-reports-prod` | cloud_resource | cloud | exact | s3 |
| `cloud:s3:acme-uploads-dev` | cloud_resource | cloud | inferred | s3 |
| `cloud:secretsmanager:prod/files-svc/signing-key` | cloud_resource | telemetry | exact | secretsmanager |
| `db:prisma:customer` | table | data | exact | orders-api |
| `db:prisma:order` | table | data | exact | orders-api |
| `db:prisma:orderitem` | table | data | exact | orders-api |
| `db:redis` | datastore | data | exact | redis |
| `db:sql:invoices` | table | data | exact | files-svc |
| `graphql:Mutation.updateStock` | graphql_op | domain | exact | catalog-graphql |
| `graphql:Query.product` | graphql_op | domain | exact | catalog-graphql |
| `graphql:Query.products` | graphql_op | domain | exact | catalog-graphql |
| `grpc:acme.inventory.v1.InventoryService/GetStock` | rpc | domain | exact | inventory-svc |
| `grpc:acme.inventory.v1.InventoryService/ReserveStock` | rpc | domain | exact | inventory-svc |
| `http:ANY:<dynamic>` | route | domain | dynamic | unknown |
| `http:GET:/orders` | route | domain | exact | orders-api |
| `http:GET:/orders/summary` | route | domain | exact | orders-api |
| `http:POST:/orders` | route | domain | exact | orders-api |
| `kafka:orders.created` | queue | messaging | exact | kafka |
| `queue:bullmq:emails` | queue | messaging | exact | bullmq |
| `saas:stripe` | external_api | saas | exact | stripe |
| `service:catalog-graphql` | service | domain | exact | catalog-graphql |
| `service:files-svc` | service | domain | exact | files-svc |
| `service:inventory-svc` | service | domain | exact | inventory-svc |
| `service:notifications-worker` | service | domain | exact | notifications-worker |
| `service:orders-api` | service | domain | exact | orders-api |
| `service:web` | service | domain | exact | web |
| `telemetry:datadog` | telemetry | telemetry | exact | datadog |
| `telemetry:sentry` | telemetry | telemetry | exact | sentry |

Where each node comes from:
- The Prisma models come from `packages/orders-api/prisma/schema.prisma`, merged with the client calls.
  `prisma.orderItem` lower-cases to `orderitem`.
- `db:sql:invoices` merges the node from `packages/files-svc/migrations/001_create_invoices.sql` with
  the `pg` queries.
- `graphql:*` comes from `packages/catalog-graphql/schema.graphql`.
- `grpc:*` comes from `packages/inventory-svc/proto/inventory.proto`.
- `kafka:orders.created` merges the kafkajs producer and consumer with `packages/orders-api/asyncapi.yaml`.
  That file is AsyncAPI v2 with protocol `kafka`, and its `subscribe` means the app publishes.

## Edges (29), `source|kind|target`

| edge id | conf | layer | count | rule / producer | resolvedFrom |
|---|---|---|---|---|---|
| `graphql:Mutation.updateStock\|http_call\|service:catalog-graphql` | exact | domain | 1 | graphql (SDL) | |
| `graphql:Query.product\|http_call\|service:catalog-graphql` | exact | domain | 1 | graphql (SDL) | |
| `graphql:Query.products\|http_call\|service:catalog-graphql` | exact | domain | 1 | graphql (SDL) | |
| `grpc:acme.inventory.v1.InventoryService/GetStock\|rpc_call\|service:inventory-svc` | exact | domain | 1 | proto | |
| `grpc:acme.inventory.v1.InventoryService/ReserveStock\|rpc_call\|service:inventory-svc` | exact | domain | 1 | proto | |
| `http:GET:/orders\|http_call\|service:orders-api` | exact | domain | 1 | ts-http (Express) | |
| `http:GET:/orders/summary\|http_call\|service:orders-api` | exact | domain | 1 | ts-http (Express) | |
| `http:POST:/orders\|http_call\|service:orders-api` | exact | domain | 1 | ts-http (Express) | |
| `kafka:orders.created\|consumes\|service:notifications-worker` | exact | messaging | 1 | ts-kafka | |
| `queue:bullmq:emails\|consumes\|service:notifications-worker` | exact | messaging | 1 | messaging/bullmq-worker-new | |
| `service:files-svc\|queries\|db:sql:invoices` | exact | data | 2 | data/pg-query (SELECT + INSERT) | |
| `service:files-svc\|reads_from\|cloud:s3:acme-uploads-dev` | **inferred** | cloud | 1 | cloud-telemetry/aws-s3-read | `packages/files-svc/.env.example:2` |
| `service:files-svc\|uses\|cloud:secretsmanager:prod/files-svc/signing-key` | exact | telemetry | 1 | cloud-telemetry/aws-secretsmanager-get | `deploy/k8s/files-svc-configmap.yaml:6` |
| `service:files-svc\|uses\|telemetry:datadog` | exact | telemetry | 1 | cloud-telemetry/datadog-import | |
| `service:files-svc\|writes_to\|cloud:s3:acme-invoices` | exact | cloud | 1 | cloud-telemetry/aws-s3-write (literal) | |
| `service:files-svc\|writes_to\|cloud:s3:acme-reports-prod` | exact | cloud | 1 | cloud-telemetry/aws-s3-write (terraform) | `infra/terraform/main.tf:3` |
| `service:notifications-worker\|http_call\|http:GET:/orders/summary` | **inferred** | domain | 1 | ts-http (fetch, compose env) | `docker-compose.yml:12` |
| `service:notifications-worker\|uses\|telemetry:sentry` | exact | telemetry | 1 | cloud-telemetry/sentry-import | |
| `service:orders-api\|http_call\|http:ANY:<dynamic>` | **dynamic** | domain | 1 | ts-http (fetch) | |
| `service:orders-api\|http_call\|saas:stripe` | exact | saas | 1 | saas/stripe-api | |
| `service:orders-api\|publishes\|kafka:orders.created` | exact | messaging | 2 | ts-kafka + asyncapi | |
| `service:orders-api\|publishes\|queue:bullmq:emails` | exact | messaging | 2 | messaging/bullmq-queue-new (inferred) merged with bullmq-queue-add (exact) | |
| `service:orders-api\|queries\|db:redis` | exact | data | 2 | data/ioredis-command (get + set) | |
| `service:orders-api\|reads_from\|db:prisma:customer` | exact | data | 1 | data/prisma-read | |
| `service:orders-api\|reads_from\|db:prisma:order` | exact | data | 2 | data/prisma-read (findMany + count) | |
| `service:orders-api\|uses\|telemetry:sentry` | exact | telemetry | 1 | cloud-telemetry/sentry-import | |
| `service:orders-api\|writes_to\|db:prisma:order` | exact | data | 1 | data/prisma-write | |
| `service:orders-api\|writes_to\|db:prisma:orderitem` | exact | data | 1 | data/prisma-write | |
| `service:web\|http_call\|graphql:Query.product` | exact | domain | 1 | graphql (client gql`` in `packages/web/src/queries.ts`) | |

How the config and IaC values resolve:
- `UPLOADS_BUCKET` is only in `.env.example`, so the edge is `inferred` (env tier).
- `REPORTS_BUCKET` is only in the terraform `variable "reports_bucket"` default, so the edge is `exact` (IaC).
- `SIGNING_KEY_SECRET_ID` is only in the k8s ConfigMap, so the edge is `exact` (IaC).
- `ORDERS_API_URL` is only in docker-compose `environment`, so the edge is `inferred`. Its
  ambiguityReason is `process.env.ORDERS_API_URL from docker-compose.yml`.

## Unresolved (1)

| file | line | reason |
|---|---|---|
| `packages/orders-api/src/webhooks.ts` | 4 | `URL is not statically resolvable: process.env.STRIPE_WEBHOOK_URL!` |

The matching edge `service:orders-api|http_call|http:ANY:<dynamic>` has this ambiguityReason:
`URL is not statically resolvable: process.env.STRIPE_WEBHOOK_URL!; unresolved env var: STRIPE_WEBHOOK_URL`.
`STRIPE_WEBHOOK_URL` is deliberately missing from every `.env*`, compose, k8s and `*.tf` file.

## What must NOT appear

- No `db:sql:<dynamic>`, `cloud:s3` (bucket-less fallback) or other `<dynamic>` rule nodes.
- No edges from `Sentry.init`, `tracer.init`, `new Stripe(...)`, `new Redis(...)` or `new PrismaClient()`.
  Construction has an empty calleePath, and none of those rules use `**`.
- No HTTP routes from `redis.get` or `redis.set`. The receiver is not a server receiver.
- No service nodes for `docker-compose.yml`, `deploy/` or `infra/`. They contain no TS code.
