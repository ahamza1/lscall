# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.2.0] - 2026-12-22

### Added

- Agent skill `skills/lscall/SKILL.md`, which teaches coding agents to answer cross-service questions with the CLI. It covers:
  - choosing a topology: `scan .` for a single repo or monorepo, and per-repo `scan` followed by `merge` for several repos, with `--graph` on every query after a merge;
  - a question-to-command table for `focus` and `endpoints` (`--impact`, `--orphans`, `--unowned`, `--kind`, `--called-by`, `--min-confidence`, `--limit`, `--evidence`, `--hide-layers`);
  - comparing a pull request with `diff` using a `git worktree`;
  - reading results: confidence tiers, caller/callee direction, impact, truncation and exit codes;
  - handling missing grammar packs, custom rules and `--env` files;
  - how to cite `file:line` evidence in an answer, with a worked example.
- Claude Code plugin manifest and marketplace entry (`.claude-plugin/`).
- Codex plugin manifest and marketplace entry (`.codex-plugin/`, `.agents/plugins/marketplace.json`).
- `tests/plugin-manifests.test.ts` checks that plugin versions match the `lscall` package, that skill frontmatter matches its folder, that manifest paths exist, that the skill documents every command.
- "Agent plugins" install section in the README.
- **Quarkus and JAX-RS:** routes, MicroProfile REST clients, Reactive Messaging channels, Panache, and services whose REST interface is generated from an OpenAPI file.
- **ActiveMQ and JMS** as `queue:jms:<name>`: plain JMS, message-driven beans and Camel in Java and Kotlin, Apache.NMS in C#, and STOMP clients in TypeScript, Python and Ruby.
- **SQL Server and DB2** drivers in every language, and stored procedures as `db:sql:proc:<name>`.
- **AI:** OpenAI and Anthropic clients with a custom base URL are resolved to the provider behind it.
- **TypeScript:** Hono, Koa, Drizzle queries, `ky`, `got`, `iovalkey`, and SDK clients that are created and called in one expression.
- **Python:** Django REST Framework routers, `aiohttp`, SQLModel, and reads and writes through the SQLAlchemy ORM.
- **Go, Kotlin, Ruby and Rust:** Fiber, Ktor, and wider route, messaging and SDK support.
- Elasticsearch, Twilio and SendGrid in more languages.
- The HTML viewer shows the lscall logo in its header and has a favicon.
- `scan` warns about known SDKs without a rule, files that could not be analysed, skipped minified bundles, and `.vue` and `.svelte` files.

### Changed

- Added npm `keywords` to `lscall` and `lscall-full`.
- **Upgrading:** re-scan the base before running `diff` or `merge` against a graph written by 0.1.0. Many route and table ids are now more complete, so an old graph shows them as removed and added.
- Route ids include the prefix of the router they are mounted on, including across files. When the prefix cannot be resolved the route is `inferred` with a reason; it used to be `exact` without the prefix.
- SQL names are canonical: `[dbo].[orders]`, `"dbo"."orders"` and `dbo.orders` are all `db:sql:orders`. Schemas other than `dbo` are kept.
- Inferred edges from rules state the constant, environment variable or config value they came from.

### Fixed

- The table of a SQL statement is no longer taken from comments, string literals, `extract(... FROM ...)` or CTE names.
- A half-written `import x from ;` no longer aborts a scan.
- One very long expression (thousands of chained calls or joined strings) no longer aborts a scan: only that expression is skipped, with a warning.
- Dangling and self-referencing symlinks no longer stop a scan. Python virtual environments are skipped.
- Large graphs merge much faster: a node's locations are sorted once instead of on every merge.

## [0.1.0] - 2026-12-21

### Added

- `lscall scan` writes a deterministic call graph (`graph.json`, `schemaVersion` 2). Every node and edge carries a layer, and every edge carries a `file:line` citation and a confidence tier (`exact`, `inferred`, `dynamic`).
- Language support: TypeScript/JavaScript (ts-morph), Python, Go, Java, Kotlin, C#, Ruby and Rust (tree-sitter), selectable with `--lang`.
- Contract file support: OpenAPI 3.x, Swagger 2.0 (including `servers`, `basePath` and webhooks), protobuf, AsyncAPI v2/v3, GraphQL SDL and client documents, Prisma, SQL migrations, ORM entities and Terraform resources.
- Built-in YAML rule packs for AI providers, SaaS, AWS, GCP, Azure, databases, ORMs and messaging (Kafka, RabbitMQ, BullMQ, Redis). Custom packs load with `--rules` or `.lscallrc.json`.
- Configuration resolution for `process.env.X` and `config.get("X")` from `--env` files, `.env*`, docker-compose, Kubernetes manifests and Terraform, scoped to the owning workload.
- Single-file offline HTML viewer with Mindmap, Flow and Endpoints views, layer filters and animated transitions. Commands: `export`, `open`.
- `lscall focus [target]` for callers, callees and evidence, with optional `--impact`.
- `lscall endpoints [service]` for routes, gRPC methods, GraphQL operations and topics with owners, callers and flags (`unowned`, `uncalled`).
- JSON output schemas `lscall.focus/1` and `lscall.endpoints/1`; both commands report truncation explicitly.
- `lscall merge` to stitch graphs from separate repositories.
- `lscall diff` to mark added, removed and modified edges, with blast radius and an HTML report.
- Opt-in `--lsp` refinement of unresolved edges, with a warning and fallback when no language server is installed.
- npm workspaces monorepo: `lscall`, `lscall-full`, and the optional grammar packs `@lscall/grammar-kotlin`, `@lscall/grammar-csharp` and `@lscall/grammar-ruby`.
- Python, Go, Java and Rust grammars bundled with `lscall`.
- Missing grammar packs are reported: affected files are skipped, counted as unresolved, and the warning includes the install command.

### Changed

- `TOOL_VERSION` is read from `packages/lscall/package.json`.
- Service names default to the root folder name (nearest folder with a manifest or marker file). Set `"serviceNaming": "manifest"` in `.lscallrc.json` to use manifest names.
- Grammars are vendored from a pinned `tree-sitter-wasms@0.1.13`, verified by sha256, instead of depending on the full package.

[0.2.0]: https://github.com/ahamza1/lscall/releases/tag/v0.2.0
[0.1.0]: https://github.com/ahamza1/lscall/releases/tag/v0.1.0
