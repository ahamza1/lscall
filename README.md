<p align="center">
  <img src="assets/logo.svg" alt="lscall" width="340" />
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/lscall"><img src="https://img.shields.io/npm/v/lscall.svg?style=flat" alt="npm version" /></a>&nbsp;
  <a href="https://www.npmjs.com/package/lscall"><img src="https://img.shields.io/npm/dm/lscall.svg?style=flat" alt="npm downloads" /></a>&nbsp;
  <a href="LICENSE"><img src="https://img.shields.io/npm/l/lscall.svg?style=flat" alt="license" /></a>&nbsp;
  <a href="CHANGELOG.md"><img src="https://img.shields.io/badge/changelog-view-2563eb.svg?style=flat" alt="changelog" /></a>
</p>

Deterministic static analysis of cross-boundary calls, with a single-file HTML mindmap viewer.

`lscall` scans one or more codebases and maps how services communicate: HTTP, gRPC and GraphQL APIs, databases, message queues, SaaS SDKs and cloud clients. It requires no execution and no runtime instrumentation. Every edge carries a `file:line` citation and a confidence tier, and the same commit always produces byte-identical output.

## Features

- **Evidence-based.** Edges are derived from AST parsing, contract files and declarative rule packs, each with a `file:line` citation.
- **Explicit confidence.** Each edge is `exact`, `inferred` or `dynamic`. Unresolved values are reported, never dropped.
- **Deterministic.** Output is reproducible for a given commit.
- **Polyglot.** TypeScript/JavaScript, Python, Go, Java and Rust, plus contract and infrastructure files.
- **Multi-repository.** Scan several checkouts in one run, or scan each repository separately and merge the graphs.
- **Queryable.** Interactive viewer, terminal queries (`focus`, `endpoints`) and graph diffs for pull requests.

## Requirements

Node.js 18 or newer.

## Installation

```sh
npm install -g lscall
```

Or run without installing:

```sh
npx lscall --version
```

## Quick start

```sh
# Scan one or more paths into a call graph
lscall scan ./apps ./services --out .lscall/graph.json

# Open the interactive viewer
lscall open

# Query the graph from the terminal
lscall focus orders-service
lscall endpoints --orphans
```

## Commands

| Command | Description |
|---|---|
| `lscall scan [paths...]` | Analyze source and write `graph.json`. |
| `lscall open` | Write the HTML viewer and open it in the default browser. |
| `lscall export` | Write the single-file HTML viewer. |
| `lscall focus [target]` | Show callers and callees of a service or node. |
| `lscall endpoints [service]` | List routes, gRPC methods, GraphQL operations and topics. |
| `lscall merge <graphs...>` | Merge per-repository graphs into one federated graph. |
| `lscall diff` | Compare two graphs and tag added, removed and modified edges. |
| `lscall rules list` / `lscall rules validate <paths...>` | Inspect and validate rule packs. |

Run `lscall <command> --help` for all options. The full reference, including rule packs, configuration resolution, federation and PR diffs, is in the [CLI documentation](packages/lscall/README.md).

### Multiple repositories

```sh
# One run over several checkouts, treated as one codebase
lscall scan ../orders ../billing ../web --out .lscall/graph.json

# Scan each repository separately (for example in CI), then merge
lscall scan . --out orders.json
lscall merge orders.json billing.json web.json --out .lscall/federated.json --report
```

`merge` joins graphs by canonical id only. Conflicts are recorded in the output, and `--strict-conflicts` exits with code 2 when any exist.

## Supported technologies

| Category | Coverage |
|---|---|
| Languages | TypeScript/JavaScript, Python, Go, Java, Rust |
| Contracts and infrastructure | OpenAPI, protobuf, AsyncAPI, GraphQL, Prisma, Terraform, Kubernetes Ingress, Serverless Framework, AWS SAM and CloudFormation |
| Protocols | HTTP, gRPC, GraphQL |
| Messaging | Kafka, RabbitMQ, JMS and ActiveMQ, Redis, BullMQ |
| Databases | SQL (including SQL Server, DB2 and stored procedures), MongoDB, Redis, Elasticsearch |
| SaaS, AI and cloud | Built-in YAML rule packs; extendable with `--rules` |

### Language packs

Core ships Python, Go, Java and Rust grammars. Kotlin, C# and Ruby are optional packs that extend core when installed next to `lscall`:

```sh
npm install -g lscall @lscall/grammar-kotlin @lscall/grammar-csharp @lscall/grammar-ruby
# or, without a global install
npx -y -p lscall -p @lscall/grammar-kotlin lscall scan .
```

Packs are discovered automatically; no configuration is required. If a scan finds files whose pack is missing, it skips them, counts them as unresolved and prints a warning with the install command. Files are never skipped silently. To add a new language, see the extractor contract in [`packages/lscall/src/extractors/languages/index.ts`](packages/lscall/src/extractors/languages/index.ts).

## Agent plugins

lscall ships a skill that teaches coding agents to scan, query and merge call graphs (single repo, monorepo or several repos).

```sh
# Claude Code
/plugin marketplace add ahamza1/lscall
/plugin install lscall@lscall

# Codex: add the marketplace, then install lscall from the Plugins Directory in the Codex app
codex plugin marketplace add ahamza1/lscall
```

The skill lives in `skills/lscall/SKILL.md`.

## Output

`scan` writes `.lscall/graph.json` (`schemaVersion` 2). Every node and edge belongs to a layer (`domain`, `data`, `messaging`, `saas`, `cloud`, `telemetry`), and every edge records its confidence tier, source locations, the rule that matched and, where applicable, the config source it was resolved from. `open` and `export` render the graph as a single self-contained HTML file.

## Repository layout

This is an npm workspaces monorepo.

| Path | Description |
|---|---|
| [`packages/lscall`](packages/lscall) | The CLI, extractors, rule packs and viewer (published as `lscall`). |
| `packages/grammar-*`, `packages/lscall-full` | Optional grammar packs (`@lscall/grammar-*`) and the `lscall-full` meta package. |
| `scripts/` | Build tooling, including grammar synchronization. |

## Development

```sh
git clone https://github.com/ahamza1/lscall.git
cd lscall
npm install
npm run build       # sync grammars, bundle the viewer, tsc
npm test            # run the test suite
npm run typecheck
```

Generated files (`.wasm` grammars and `src/exporter/client-bundle.generated.ts`) are produced by the build and must not be edited by hand.

## License

[MIT](LICENSE). Third-party grammar licenses are listed in [THIRD_PARTY_NOTICES.md](packages/lscall/THIRD_PARTY_NOTICES.md).
