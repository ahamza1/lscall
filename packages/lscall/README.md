<p align="center">
  <img src="https://raw.githubusercontent.com/ahamza1/lscall/main/assets/logo.svg" alt="lscall" width="340" />
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/lscall"><img src="https://img.shields.io/npm/v/lscall.svg?style=flat" alt="npm version" /></a>&nbsp;
  <a href="https://www.npmjs.com/package/lscall"><img src="https://img.shields.io/npm/dm/lscall.svg?style=flat" alt="npm downloads" /></a>&nbsp;
  <a href="https://github.com/ahamza1/lscall/blob/main/LICENSE"><img src="https://img.shields.io/npm/l/lscall.svg?style=flat" alt="license" /></a>&nbsp;
  <a href="https://github.com/ahamza1/lscall/blob/main/CHANGELOG.md"><img src="https://img.shields.io/badge/changelog-view-2563eb.svg?style=flat" alt="changelog" /></a>
</p>

Deterministic static analysis of cross-boundary calls, with a single-file HTML mindmap viewer.

`lscall` parses source code, without executing it, to build a call graph of the boundaries between components: HTTP, gRPC and GraphQL APIs, message queues, databases, SaaS SDKs and cloud clients. Every edge carries `file:line` evidence and a confidence tier (`exact`, `inferred` or `dynamic`). Unresolved values are reported as `dynamic` edges and are never dropped.

## Install

Requires Node.js 18 or later.

```sh
npm install -g lscall
# or, without installing
npx lscall scan .
```

Python, Go, Java, Rust and TypeScript/JavaScript are supported out of the box. Kotlin, C# and Ruby are provided by optional packs (`@lscall/grammar-kotlin`, `@lscall/grammar-csharp`, `@lscall/grammar-ruby`) installed next to `lscall`; `lscall-full` bundles all three. Packs are discovered automatically. When a scan finds files for a language whose pack is missing, it skips them, counts them as unresolved and prints a warning with the install command.

## Usage

```sh
lscall scan ./apps ./services --out .lscall/graph.json   # build the graph
lscall open                                              # write the viewer and open it
lscall open --focus "kafka:orders.created" --depth 2     # open in focus mode on a node
```

Several paths are scanned as one codebase. Service names default to each root's folder name, and the recorded commit comes from the first path.

## Commands

| Command | Description |
| --- | --- |
| `scan [paths...]` | Scan source paths and write the graph |
| `export` | Write the single-file HTML viewer |
| `open` | Write the viewer and open it in the default browser |
| `focus [target]` | Print the callers and callees of a service or node |
| `endpoints [service]` | List routes, RPC methods, GraphQL operations and topics |
| `merge <graphs...>` | Federate per-repository graphs into one |
| `diff` | Compare two graphs |
| `rules list`, `rules validate <paths...>` | Inspect and validate rule packs |

### scan

| Option | Description |
| --- | --- |
| `--out <file>` | Output graph (default `.lscall/graph.json`) |
| `--lang <langs>` | Comma-separated subset of `ts,py,go,java,cs,rb,rs` (default all; `java` includes Kotlin) |
| `--rules <paths...>` | Additional rule pack files or directories |
| `--no-builtin-rules` | Do not load the built-in rule packs |
| `--env <files...>` | Additional env files for config resolution (highest precedence) |
| `--exclude-layers <layers>` | Drop layers from the graph, for example `telemetry` |
| `--lsp` | Refine unresolved edges with locally installed language servers; warns and continues if none are available |

### export and open

| Option | Description |
| --- | --- |
| `--graph <file>` | Input graph (default `.lscall/graph.json`) |
| `--out <file>` | Output HTML (default `.lscall/graph.html`) |
| `--focus <nodeId>` | Start in focus mode on this node |
| `--depth <k>` | Focus hop radius, 1 to 3 (default 2) |
| `--dim <mode>` | `semantic` (default) or `isolate` |
| `--name <label>` | Project name shown at the centre of the mindmap |
| `--hide-layers <list>` | Layers hidden initially (default `telemetry`; `none` shows all) |
| `--dim-layers <list>` | Layers shown dimmed initially |
| `--no-launch` | `open` only: write the file and print its path |

### focus and endpoints

Both commands read an existing graph, need no network and print text or JSON. They are the terminal counterparts of the viewer's Focus and Endpoints views.

```sh
lscall focus py-orders --depth 3 --impact --format json
lscall endpoints --kind http --orphans
lscall endpoints --unowned --min-confidence inferred
```

`focus [target]` accepts a service name, a node id or a unique substring. Without a target it lists every service and node. `--impact` adds the services that break if the target fails.

`endpoints [service]` reports each operation with its owner, callers and flags (`unowned`, `uncalled`, `no-producer`, `no-consumer`).

| Option | Command | Description |
| --- | --- | --- |
| `--graph <file>` | both | Input graph (default `.lscall/graph.json`) |
| `--format <fmt>` | both | `text` (default) or `json` |
| `--hide-layers <list>` | both | Layers to hide (default `telemetry`; `none` shows all) |
| `--limit <n>` | both | Maximum rows (`focus`: 25, `endpoints`: 100); truncation is reported |
| `--evidence <n>` | both | `file:line` citations per edge (default 3) |
| `--depth <k>` | focus | Hop radius, 1 to 3 (default 2) |
| `--impact` | focus | List services that break if the target fails |
| `--kind <kind>` | endpoints | `http`, `grpc`, `graphql` or `topic` |
| `--called-by <service>` | endpoints | Only operations this service calls |
| `--orphans` | endpoints | Only operations nobody calls, and topics missing a producer or consumer |
| `--unowned` | endpoints | Only operations called but not served by a scanned service |
| `--min-confidence <tier>` | endpoints | Hide anything less certain than `exact`, `inferred` or `dynamic` |

JSON output includes a `schema` field (`lscall.focus/1`, `lscall.endpoints/1`) and the graph's `contentDigest`. Exit codes: `0` success, `1` error, `2` target not found or ambiguous (candidates are printed).

### merge

Combines graphs from separate repositories or pipelines. Nodes and edges are joined on canonical id; the higher confidence tier wins, and `locations[]` and `repos[]` are merged. Mismatched auth, method, kind or owner is recorded in `meta.federation.conflicts`.

```sh
lscall merge orders.json billing.json web.json --out .lscall/federated.json --report
```

| Option | Description |
| --- | --- |
| `--out <file>` | Output graph (default `.lscall/federated.json`) |
| `--report` | Print cross-repository stitch statistics and orphan diagnostics |
| `--strict-conflicts` | Exit with code 2 if conflicts exist; the output is still written |

### diff

Tags every node and edge of the head graph as `added`, `removed`, `modified` or `unchanged`, and marks neighbours of changes with `blastRadius`. `modified` compares kind, label, service, confidence, method, auth and ambiguity only.

```sh
lscall diff --base base.json --head head.json --html .lscall/diff.html
```

| Option | Description |
| --- | --- |
| `--base <file>`, `--head <file>` | Graphs to compare (required) |
| `--out <file>` | Output diff graph (default `.lscall/diff.json`) |
| `--html <file>` | Also write the HTML viewer with the diff highlighted |
| `--radius <n>` | Blast radius in hops, 0 to 10 (default 1) |
| `--no-focus` | Open the viewer with Diff Focus off |

## Output

| File | Produced by | Content |
| --- | --- | --- |
| `.lscall/graph.json` | `scan` | Nodes and edges (`schemaVersion` 2), coverage and unresolved entries |
| `.lscall/graph.html` | `export`, `open` | Single-file interactive viewer |
| `.lscall/federated.json` | `merge` | Federated graph |
| `.lscall/diff.json` | `diff` | Diff graph |

Every node and edge belongs to a layer: `domain`, `data`, `messaging`, `saas`, `cloud` or `telemetry`. Each edge records the rule that produced it (`rule`) and the sources that resolved its values (`resolvedFrom`). Node ids follow a fixed scheme shared by all languages, so one service's route and another's client call meet on the same id:

| Id | Example |
| --- | --- |
| `http:<METHOD>:<path>` | `http:POST:/orders` |
| `grpc:<pkg.Service>/<Method>` | `grpc:shop.Cart/AddItem` |
| `graphql:<Type>.<field>` | `graphql:Query.user` |
| `kafka:<topic>` | `kafka:orders.created` |
| `queue:<system>:<name>` | `queue:redis:jobs`, `queue:jms:orders` |
| `db:<system>:<name>` | `db:sql:orders`, `db:mongo:events` |
| `db:sql:proc:<name>` | `db:sql:proc:close_month` |
| `saas:<vendor>`, `cloud:<service>[:<name>]` | `saas:stripe`, `cloud:lambda:resize` |

## Configuration

Settings can be placed in `.lscallrc.json` in the working directory. Values given on the command line are added to it.

```json
{
  "rules": ["./lscall-rules"],
  "env": [".env.staging"],
  "excludeLayers": ["telemetry"],
  "serviceNaming": "dir"
}
```

`serviceNaming` is `dir` (default) or `manifest`. With `dir`, a service is named after the nearest folder containing a manifest (`package.json`, `go.mod`, `pyproject.toml`, `pom.xml`, `*.csproj`, ...) or marker (`Dockerfile`, `requirements.txt`, ...); generic folders such as `src` or `app` defer to their parent. With `manifest`, the declared name is used (`package.json` name, `go.mod` module, `rootProject.name`).

### Config value resolution

`process.env.X` and `config.get("X")` are resolved from these sources, highest precedence first:

1. `--env` files
2. `.env*` files
3. docker-compose `environment`
4. Kubernetes ConfigMaps and Deployment env
5. Terraform variables, outputs, locals and resource attributes

Values from `.env` and compose files produce `inferred` edges; Kubernetes and Terraform values produce `exact` edges. Workload environments are scoped to the matching service. Template placeholders such as `CHANGEME` or `<your-key>` are never treated as values. An unresolved value becomes a `dynamic` edge with an `ambiguityReason`, for example `unresolved env var: STRIPE_WEBHOOK_URL`.

### Rule packs

SDK support is declared in YAML rule packs. Built-in packs live in [`rules/`](rules): `saas`, `cloud-telemetry`, `data` and `messaging` for TypeScript and JavaScript, plus `python`, `go`, `jvm`, `dotnet`, `ruby` and `rust`. A custom pack with the same `pack` name replaces the built-in one. The rule grammar is defined in [`src/rules/schema.ts`](src/rules/schema.ts); validate packs with `lscall rules validate <paths...>`.

## Supported languages

| Language | Parser | Frameworks and clients |
| --- | --- | --- |
| TypeScript, JavaScript | ts-morph | Express, Fastify, NestJS, Next.js route handlers, Hono, Koa, fetch, axios, ky, got, kafkajs, Drizzle, `@grpc/grpc-js` |
| Python | tree-sitter | FastAPI, Flask, Django, Django REST Framework, requests, httpx, aiohttp, Celery, confluent-kafka, aiokafka, pika, grpcio, SQLAlchemy, SQLModel |
| Go | tree-sitter | net/http, gin, chi, echo, fiber, gorilla/mux, gRPC, kafka-go, sarama, database/sql, GORM |
| Java, Kotlin | tree-sitter | Spring Boot, Quarkus, JAX-RS, MicroProfile REST Client and Reactive Messaging, Ktor, JMS, Camel (JMS endpoints), `@KafkaListener`, RestTemplate, WebClient, JPA, Panache, JDBC, gRPC |
| C# | tree-sitter | ASP.NET Core, HttpClient, Confluent.Kafka, MassTransit, Apache.NMS, EF Core, ADO.NET, gRPC |
| Ruby | tree-sitter | Rails, Sinatra, Net::HTTP, Faraday, ActiveRecord, Sidekiq, Karafka |
| Rust | tree-sitter | axum, actix-web, Rocket, reqwest, tonic, rdkafka, sqlx |

The built-in rule packs also cover AI providers (OpenAI, Anthropic, Gemini, AWS Bedrock), SaaS SDKs (Stripe, Twilio, SendGrid, Auth0, Entra, Slack, GitHub), AWS, GCP and Azure services, and common ORMs, databases, caches and brokers (Prisma, TypeORM, MongoDB, Redis, RabbitMQ and others). Run `lscall rules list` for the complete list.

Contract files are also read: OpenAPI 3.x and Swagger 2.0, `.proto`, GraphQL SDL, AsyncAPI v2 and v3, Prisma schemas and SQL migrations, and so are deployment files: Terraform, Kubernetes manifests and Ingress, Serverless Framework, AWS SAM and CloudFormation.

### What a scan skips

`scan` prints a warning, and never skips silently, when it finds a known SDK that no rule covers, a minified bundle, `.vue` or `.svelte` components, or a language whose grammar pack is missing.

A route whose mount prefix cannot be resolved is `inferred` with an `ambiguityReason`, never `exact`.

## Determinism

The same commit produces byte-identical output. Nothing that reaches `graph.json` depends on random values, unsorted iteration or the wall clock. The `generatedAt` timestamp is taken from `SOURCE_DATE_EPOCH` if set, otherwise from the HEAD commit time of the first scanned path, otherwise a fixed epoch.

## License

MIT. Bundled tree-sitter grammars are covered by [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
