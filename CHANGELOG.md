# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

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

### Changed

- Added npm `keywords` to `lscall`, `lscall-full` and the Kotlin, C# and Ruby grammar packs.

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

[0.1.0]: https://github.com/ahamza1/lscall/releases/tag/v0.1.0
