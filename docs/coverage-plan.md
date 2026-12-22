# Coverage plan

Working plan for new technology support in lscall. Work through it one item at a time, top to bottom, unless the user picks something else. `AGENTS.md` holds the rules for ids, confidence and goldens; this file does not repeat them.

Baseline: 2026-12-22, tool version 0.1.0. "Today" notes come from scanning small samples with the built CLI, not from reading the extractor code. Confirm the cause in code before fixing. For a ticked item, "Today" describes the state before it was built.

## How to work an item

1. Take the first unchecked item whose decisions (see "Decisions") are settled. If one is open, ask the user first.
2. Grep `packages/lscall/rules/*.yaml` and `src/core/canonical.ts` for an existing id to reuse.
3. Write a failing test from the item's "Done when" cases. Use original code only.
4. Implement: a YAML rule for SDK calls, extractor code for framework semantics.
5. Add a negative case: a similar call from an unrelated library must produce nothing.
6. Run `npm run build`, `npm test` and `npm run typecheck` from the repo root. Review any golden diff before accepting it.
7. Tick the item, add a line to the log at the bottom, and update `CHANGELOG.md` and the supported-technologies docs if users will notice the change.
8. Stop and report. Do not commit unless asked.

An item is done only when its ids match across languages, unresolved values become `dynamic` edges, and the full suite passes.

These are built on the branch `feat/niche-integrations`, not here: items 3.1 to 3.3, 4.1 to 4.3, 5.1 to 5.3, 6.1, 7.1 to 7.3, 8.1 to 8.4, `@planetscale/database` from 6.5, Valkey GLIDE, Upstash stream consumers, pandas SQL, and Vert.x and Quarkus `@Route` methods.

## Decisions

Adopted from the recommendations on 2026-12-22 when the user asked for every item to be built. Reversible until released.

| # | Question | Decision |
|---|---|---|
| D1 | ActiveMQ id | `queue:jms:<name>` for every client; STOMP `/queue/` and `/topic/` prefixes and JMS `queue://`, `topic://` are stripped. |
| D2 | DB2 and SQL Server id | `db:sql:<table>`. |
| D3 | Default schema | Only SQL Server's `dbo` (and the database before it) is dropped, in `canonicalSqlName`. Other schemas, including `public`, are kept. |
| D4 | Stored procedure id | `db:sql:proc:<name>` (`sqlProcId`, capture transform `sqlProc`). |
| D5 | Workflow ids | `queue:temporal:<workflow or activity>`, `queue:inngest:<event>`. |
| D6 | Mount prefix that cannot be resolved | Route is `inferred` with an `ambiguityReason`, never `exact`. |
| D7 | Terraform event-source mappings and SNS subscriptions | **Open.** Still data only; needs the user's call. |

Other ids fixed for this round: `trpc:<router.path>`, `mcp:<server>/<tool>`, `queue:nats:<subject>`, `queue:cloudflare:<queue>`, `cloud:r2:<bucket>`, `cloud:kv:<namespace>`, `db:<clickhouse|snowflake|pinecone|qdrant|weaviate>:<name>`, `saas:<clerk|workos|entra|resend|slack|github|launchdarkly|posthog>`.

## Step 1: Accuracy

Do this first. Later framework work inherits these problems.

- [x] **1.1 Detect routers by origin, not variable name (TS).**
  - Today: `const items = Router(); items.get("/x")` and `const f = Fastify(); f.get("/x")` are missed. The same calls on `router`, `app` or `fastify` work.
  - Done when: both are found under any variable name, and `cache.get("/x")` on an unrelated object is not a route.
- [x] **1.2 Apply mount prefixes (TS), including across files.**
  - Today: all of these drop the prefix but are marked `exact`.
  - Done when each gives the full path:
    - Express: `app.use("/mount", router)` with `router.get("/a/:id")` gives `http:GET:/mount/a/{id}`
    - Fastify: `register(plugin, { prefix: "/v1" })`
    - Hono: `.basePath("/api")`, and `app.route("/v1", api)`; combined they give `/v1/api/...`
    - Koa: `new Router({ prefix: "/koa" })`
  - Also cover nested mounts, and one router mounted twice.
- [x] **1.3 Apply FastAPI and Flask prefixes across files.**
  - Today: `include_router(router, prefix="/api")` works only when the router is in the same file. Flask's `register_blueprint` is documented with the same limit; it was not probed.
  - Done when: a router with `prefix="/items"` included from `main.py` gives `/api/items/{id}`.
- [x] **1.4 Go prefixes through function calls.**
  - Today: known gap noted in `go.ts`: a `*gin.RouterGroup` parameter has an unknown prefix, and chi `Mount` is not modelled.
  - Done when: a group passed to a function in the same module keeps its prefix, and `Mount` works.
- [x] **1.5 Parse bracketed and quoted SQL names.**
  - Today: `SELECT * FROM [dbo].[orders]` gives a table named `dbo`, marked `exact`, so unrelated services share a false node. Seen in Java and Node.
  - Done when: `[dbo].[orders]`, `"dbo"."orders"` and `dbo.orders` give the same id in every language. Include three-part names such as `[db].[dbo].[orders]`.
- [x] **1.6 Warn about unsupported SDKs.**
  - Today: scans full of unsupported SDKs report 0 unresolved.
  - Done when: importing a known boundary SDK that has no rule prints a sorted, deterministic warning with file counts. Use a curated list so ordinary libraries stay quiet. Agree with the user before adding anything to `graph.json`.

## Step 2: Enterprise pack

### Quarkus

Cover Java and Kotlin together.

- [x] **2.1 JAX-RS routes.** Needs D6.
  - Today: no routes found.
  - Done when: class and method `@Path` combine for `jakarta.ws.rs` and `javax.ws.rs`; `@ApplicationPath` and `quarkus.http.root-path` are applied; `{id: \\d+}` becomes `{id}`.
- [x] **2.2 MicroProfile REST clients.**
  - Today: `@RegisterRestClient` interfaces produce nothing.
  - Done when: calls become outgoing HTTP edges and the interface is never reported as a server route. Resolve `configKey` and `quarkus.rest-client.<key>.url` from `application.properties` or YAML, including `%dev.` and `%prod.` profiles.
- [x] **2.3 Reactive Messaging.**
  - Today: `@Incoming`, `@Outgoing` and `@Channel` with `Emitter` produce nothing.
  - Done when: channels resolve through `mp.messaging.*` to the real topic and connector, for example `kafka:orders-topic`. With no topic configured, use the channel name as `inferred`.
- [x] **2.4 Panache.**
  - Today: one entity-table edge appears, marked `inferred` despite an explicit `@Table(name=...)`. Find out why.
  - Done when: active-record and repository calls give read and write edges to the entity's table.

### ActiveMQ and JMS

Needs D1. Spring `JmsTemplate` and `@JmsListener` already work and must not change.

- [x] **2.5 Plain JMS, `javax` and `jakarta`.** `createQueue` and `createTopic` flowing into `createProducer`, `createConsumer` and `JMSContext`.
- [x] **2.6 `@MessageDriven` beans.** Read `destinationLookup` and `destination`. JNDI names are `inferred`.
- [x] **2.7 Camel routes.** `from("activemq:queue:x")` and `.to("jms:queue:y")`. Handle `activemq:`, `jms:` and `amqp:` first; other Camel components are a separate item.
- [x] **2.8 Other clients.** C# Apache.NMS, Node `@stomp/stompjs` and `stompit`, Python `stomp.py`.

### SQL Server and DB2

Needs D2 and D3. Java JDBC and Go already work for both; C# `SqlCommand` and Node `mssql` work for SQL Server.

- [x] **2.9 SQL Server drivers.** Python `pyodbc` and `pymssql`, Node `tedious`.
- [x] **2.10 DB2 drivers.** C# `DB2Command`, Node `ibm_db`, Python `ibm_db` and `ibm_db_dbi`.
- [x] **2.11 Stored procedures.** Needs D4. JDBC `prepareCall("{call X(?)}")`, Node `request.execute("sp")`, C# `CommandType.StoredProcedure`, and `EXEC` or `CALL` in SQL text.

## Step 3: Workflows

Needs D5.

- [ ] **3.1 Temporal.** Workflow starts, signals, activities and workers. TS, Go, Java and Python.
- [ ] **3.2 Inngest.** `inngest.send` and `createFunction` triggers. TS first.
- [ ] **3.3 NATS.** Today only the NestJS transport is handled. Core and JetStream in TS, Go, Python and Java.

## Step 4: Cloudflare

- [ ] **4.1 Read bindings** from `wrangler.toml` and `wrangler.jsonc`, including per-environment sections.
- [ ] **4.2 Resolve `env.X` calls** for Queues, R2, D1, KV and service bindings.
- [ ] **4.3 Worker routes** from the config file.

## Step 5: AI and vector stores

- [ ] **5.1 Vector databases.** Pinecone, Qdrant and Weaviate. TS and Python.
- [ ] **5.2 AI wrappers.** Vercel AI SDK, LangChain and LiteLLM, resolved to the provider's existing id (`saas:openai`), never a second id for the wrapper.
- [ ] **5.3 MCP.** Servers, tools and client connections. Propose an id scheme first.

## Step 6: TypeScript and Python gaps

- [ ] **6.1 tRPC** routers and typed clients. Propose an id scheme first.
- [x] **6.2 Drizzle queries.** Today `pgTable` gives a table, but `db.select().from(users)` gives no edge.
- [x] **6.3 HTTP clients.** `ky`, `got` and Python `aiohttp`.
- [x] **6.4 Django REST Framework** `router.register`, including nested `include()`.
- [ ] **6.5 Drop-in database clients.** `iovalkey` as `db:redis` (built), `@planetscale/database` as SQL.

## Step 7: Deployment files

Settle D7 first.

- [ ] **7.1 Serverless Framework.** HTTP routes and queue triggers.
- [ ] **7.2 AWS SAM and CloudFormation.** The same, plus queues, topics and tables.
- [ ] **7.3 Kubernetes Ingress.** Host and path to service, joined to existing routes.

## Step 8: Analytics, SaaS and remaining frameworks

Mostly independent YAML rules, so these can be done in parallel.

- [ ] **8.1 Analytics.** ClickHouse and Snowflake.
- [ ] **8.2 Identity.** Clerk, WorkOS and Entra.
- [ ] **8.3 Messaging SaaS.** Resend and Slack.
- [ ] **8.4 Developer and product tools.** GitHub, LaunchDarkly and PostHog.
- [ ] **8.5 Language parity.** Elasticsearch has a rule only in TS. Auth0, Okta, Twilio and SendGrid are missing in several languages.
  - Built: Elasticsearch in every language; Twilio and SendGrid in every language except Rust.
  - Open: Auth0 and Okta are still TypeScript only, and other languages skip them without a warning.
- [x] **8.6 Ktor** routes and client.
- [x] **8.7 Fiber** routes.

## Step 9: Found while building steps 1 to 8

- [ ] **9.1 TypeORM by entity class.**
  - Today: only `getRepository("user")` with a string gives an edge. `getRepository(User)`, `manager.find(User)` and NestJS `@InjectRepository(User)` are missed without a warning.
  - Done when: they give read and write edges to the entity's table, with its schema. Confirm the default naming strategy for `@Entity()` without a name; today it is the lower-cased class name.
- [ ] **9.2 RestSharp and Flurl (C#).** Today: skipped with a warning.
- [ ] **9.3 Vue and Svelte components.** Today: skipped with a warning. Done when: calls in `<script>` blocks are found with correct line numbers.

## Not planned

New languages, including PHP/Laravel. Revisit after step 2.

## Log

Newest first: date, item, what changed, anything left open.

- 2026-12-22: Entra, GitHub, Slack, LangChain, LiteLLM, the Vercel AI SDK, pandas SQL, Serverless, SAM, CloudFormation, Ingress, Valkey GLIDE, Upstash stream consumers and PlanetScale moved to `feat/niche-integrations`, to keep the first version focused. A scan warns when it finds one of these SDKs, except `azure-identity`, pandas and Upstash; deployment files give no warning.
- 2026-12-22: steps 1 to 8 built (part of them on `feat/niche-integrations`), each with positive and negative tests, and reviewed in three passes by an agent that did not write the code. Real projects scanned: Quarkus Super Heroes, eShop, the FastAPI full-stack template.
  - Goldens changed on purpose: rule edges state why they are inferred (`multi-tech-monorepo`); SQLAlchemy ORM reads and writes (`polyglot-estate`, `query`); a Nest controller with no visible application is inferred (`sample-monorepo`).
  - 1.6 stays out of `graph.json`: the warning is CLI output only.
  - 7.x (on `feat/niche-integrations`) reads Serverless, SAM, CloudFormation and Ingress. Terraform triggers wait for D7.
  - Known gaps:
    - Go and Rust STOMP clients are not covered and are skipped without a warning.
    - More than 16 (Python, Ruby, Rust), 32 (Go) or 64 (C#) possible values for one name are not listed one by one.
    - TypeScript gives one dynamic edge, not one per value, when a variable has several values.
    - Text inside Postgres `$$` strings can be read as SQL.
    - The Rust framework warp is not covered, nor are Mongoid, Sequel models, Cloudflare Durable Objects and Python `sqlite3`.
    - Celery: `send_task("billing.charge")` is shortened to `charge` (inferred), so it misses a task explicitly named `billing.charge` in a repo that was scanned separately and merged.
    - Nest routes inherited from a base class in an external package are missing without a report.
    - Spring `addPathPrefix` and C# `MapGroup(..).MapControllers()` are only applied within one service.
    - Ruby: `q = Order.where(..); q.from("t")` reports the model's table as well as `t`.
    - Two Cloudflare D1 databases with the same table name share a node, like every `db:sql` table.
    - OpenAI-compatible servers on localhost or an unknown host are `saas:openai`, inferred.
- 2026-12-22: plan created from CLI probes. No items started.
