# AGENTS.md

## What this is

`lscall` statically analyzes a codebase and writes a deterministic cross-boundary call graph (HTTP, gRPC, GraphQL, queues, databases, SaaS and cloud clients) plus a single-file HTML mindmap viewer. This repo is an npm workspaces monorepo.

## Layout

```
packages/lscall/           core CLI (published as `lscall`)
  src/cli, extractors, rules, resolvers, stitcher, federation, diff, exporter, core, refiners, scan
  rules/                   built-in YAML rule packs
  grammars.json            pinned grammar manifest (name, owner, sha256)
  tests/, fixtures/        vitest suites and sample estates
packages/grammar-{kotlin,csharp,ruby}/   optional grammar packs (@lscall/grammar-*)
packages/lscall-full/      meta package: lscall plus every pack
scripts/sync-grammars.mjs  copies pinned tree-sitter-wasms files into the core package and the packs
```

Core grammars (python, go, java, rust) ship inside `lscall`. Kotlin, C# and Ruby are optional packs; their tests are skipped until the grammar is listed in `grammars.json`. TypeScript/JavaScript use ts-morph, not tree-sitter.

## Commands

Run from the repo root (Node 18+):

```sh
npm install
npm run build        # sync grammars, bundle the viewer, tsc
npm test             # run the test suite
npm run typecheck
```

`lscall focus` and `lscall endpoints` (`packages/lscall/src/cli/query.ts`) are read-only query commands that reuse the projections in `src/core/overview.ts`. Extend them there. Keep their JSON schemas (`lscall.focus/1`, `lscall.endpoints/1`) stable or bump the version.

Single test file: `cd packages/lscall && npx vitest run tests/<name>.test.ts`.

## Rules that are easy to break

**Deterministic. Output is reproducible for a given commit.** The same commit must give byte-identical output. Never use wall-clock time, random values or unsorted iteration in anything that reaches `graph.json`. Timestamps come from `SOURCE_DATE_EPOCH`, then the HEAD commit time, then a fixed epoch.

**Node and edge ids are a cross-language contract.** The stitcher joins on exact id equality, so a different id in one language silently breaks cross-service edges. Before adding a technology in a new language, grep `packages/lscall/rules/*.yaml` for its existing id and reuse it. The id scheme is defined in `packages/lscall/src/core/canonical.ts`: `http:<METHOD>:<path>`, `grpc:<pkg.Service>/<Method>`, `graphql:<Type>.<field>`, `kafka:<topic>`, `queue:<system>:<name>`, `db:<system>:<name>`, `saas:<vendor>`, `cloud:<service>[:<name>]` (for example `cloud:lambda:<fn>`), `telemetry:<vendor>`. Never emit two ids for one thing (for example `saas:bedrock` but not also `saas:openai`; `queue:redis:<name>` but not also `db:redis`).

**Confidence tiers:** `exact`, `inferred`, `dynamic`. Names derived from conventions (Rails pluralization, GORM snake-plural, Django `<app>_<model>`) are `inferred`. Values from `.env` or compose files are `inferred`; Kubernetes and Terraform values are `exact`. Unresolved values become `dynamic` edges with an `ambiguityReason`. Never drop them.

**Rule matching:** every matching rule fires. Use `notCallPattern` or `notConstructor` for exclusions, not rule order. SDK support is a YAML rule where possible; framework semantics (routes, HTTP clients, Kafka, gRPC) live in the language extractor code. The rule grammar is documented in `packages/lscall/src/rules/schema.ts`.

**Schema:** `graph.json` is `schemaVersion` 2 (layer on every node and edge, `resolvedFrom` and `rule` on edges). Do not revert it.

**Adding a language:** read the contract in `packages/lscall/src/extractors/languages/index.ts` first. Extractors depend on exact grammar node types, so change a grammar version only through `grammars.json` (`node scripts/sync-grammars.mjs --update-hashes`) and rerun the whole suite. A new grammar over about 1 MB belongs in a separate pack, not in core.

**Missing packs must be loud.** `GrammarMissingError` makes the registry skip those files, count them as unresolved and warn with the install command. Never skip files silently.

## Generated and golden files

- Do not edit `.wasm` files, `packages/lscall/grammars/` or `src/exporter/client-bundle.generated.ts` by hand. The build regenerates them and `.gitignore` excludes the wasm files.
- Golden snapshots live in `packages/lscall/tests/__snapshots__/`. They record `toolVersion`, so a version bump changes every one of them. `vitest -u` does not rewrite `sample-monorepo.graph.json` or `multi-tech-monorepo.graph.json`; edit or regenerate those deliberately. Review a snapshot diff before accepting it.
- Tests must not depend on git history. `tests/global-setup.ts` sets `GIT_CEILING_DIRECTORIES` to the repo root so scans of the fixtures record no commit sha; without it every golden fails once the repo has a commit.
- Fixtures must be original code. Do not copy code from GoogleCloudPlatform/microservices-demo (Apache-licensed); `fixtures/grpc-shop` only imitates its shape.

## Git and publishing

Do not commit, push, tag or run `npm publish` unless the user asks.

Versions of `lscall` and `lscall-full` move together, and each pack's version only changes when its grammar does. `TOOL_VERSION` is read from `packages/lscall/package.json`.
