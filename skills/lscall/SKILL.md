---
name: lscall
description: Answer cross-service dependency questions with the lscall CLI, which statically builds a call graph of HTTP, gRPC, GraphQL, Kafka and queue, database, SaaS and cloud calls, each with file:line evidence and a confidence tier. Use for "who calls this service or endpoint", "who produces or consumes this topic", "blast radius" or "what breaks if X fails", "is this endpoint unused", "what does this PR affect across services", and for mapping dependencies in a single repo, a monorepo, or several repos (scan each, then merge). Not for tracing function calls inside one service, runtime behaviour or traces; use grep or an LSP for those.
---

# lscall

`lscall` reads source code and writes a deterministic call graph to `.lscall/graph.json`. It never executes the code. The same commit gives byte-identical output, so rescanning is cheap and safe. Use it instead of grep when a question crosses a service boundary.

Run it as `npx -y lscall <command>` (Node 18+; needs network on first run). If offline, use a global `lscall` or `node_modules/.bin/lscall`. Pin `lscall@<version>` when reproducibility matters.

## 1. Pick the topology

| Situation | Do this |
| --- | --- |
| One repo, or a monorepo in one git checkout | `lscall scan .` from the git root. Best labels, full paths, one commit sha, no merge step. |
| Several separate repos, pipelines or checkouts | Scan each repo to its own graph, then `merge` (section 3). |
| Only some repos changed | Re-scan only those, reuse the other graphs, re-run `merge`. |
| Repos you cannot see | Ask for the checkouts. Do not guess at the missing side. |

Avoid `scan a b c` with several sibling roots: it works, but every location gets the first path's `repo` label and paths are relative to each root. Fine for a quick look, misleading as evidence.

Narrow a big tree with `--lang ts,py,go,java,cs,rb,rs` (comma list; `java` includes Kotlin). Never scan `node_modules` or build output.

## 2. Single repo or monorepo

```sh
cd /path/to/repo
npx -y lscall scan .                       # prints: N nodes, N edges, N files, N unresolved -> path
npx -y lscall focus                        # list services and nodes
npx -y lscall focus orders --impact --format json
```

`scan` writes to `.lscall/graph.json` relative to the **current directory**, and `focus`, `endpoints`, `open` and `export` read that same default. Run them from the same directory, or pass `--graph`/`--out` explicitly. Service names come from the manifest name (for example `package.json`), not the directory.

Freshness: reuse an existing graph only if it was built from the current `HEAD` with a clean tree (compare `meta.commitSha` to `git rev-parse HEAD`). When unsure, rescan. A dirty tree means the graph misses uncommitted edits; say so.

## 3. Several repos

Always use **absolute paths** for `--out` and `--graph` here.

```sh
for r in orders-api billing-svc web; do
  (cd ~/code/$r && npx -y lscall scan . --out /work/graphs/$r.json)
done
npx -y lscall merge /work/graphs/*.json --out /work/graphs/federated.json --report --strict-conflicts
npx -y lscall endpoints --graph /work/graphs/federated.json --unowned
npx -y lscall focus billing-svc --graph /work/graphs/federated.json --impact
```

After `merge`, every query needs `--graph <federated.json>`, or it silently reads the wrong default graph.

- `--report` prints stitched ids per repo pair and unmatched calls. Read it: it is the check that ids joined across repos.
- `--strict-conflicts` exits 2 on id conflicts (output is still written). It does **not** catch a duplicate repo label.
- The repo label is the scan root's directory name. Two repos in directories with the same name merge into one repo with 0 stitched ids and only a warning, exit 0. Keep basenames unique.
- Before merging, `--orphans` and `--unowned` give false positives, because the other side is not in the graph. Trust them only on the merged graph.
- Merge is order-independent. Evidence is repo-prefixed (`ts-web:src/api.ts:7`).

## 4. Pick the query

| Question | Command |
| --- | --- |
| Who calls X, what does X call | `focus X` (add `--depth 1-3`) |
| What breaks if X fails | `focus X --impact --format json` |
| Who produces or consumes a topic | `focus "kafka:orders.created"` |
| Is an endpoint dead, or a topic one-sided | `endpoints --orphans` (optionally `--kind topic`) |
| Called but served by nothing scanned | `endpoints --unowned` |
| What does service S serve | `endpoints S --kind http` |
| What does service S call | `endpoints --called-by S` |
| Only trustworthy edges | add `--min-confidence exact` |
| What does this PR affect | section 5 |

`--kind` is `http | grpc | graphql | topic`. Run `--orphans` and `--unowned` separately; together they AND to nothing. `focus` takes an exact node id, a service name, a label or a substring. A route id resolves to its owning service; there is no per-route downstream view. Quote ids containing `{}`, `*` or `!`: `'http:GET:/orders/{id}'`.

Other flags: `--limit` (focus 25, endpoints 100), `--evidence <n>` file:line cites per edge (raise it when you cite), `--hide-layers domain,data,messaging,saas,cloud,telemetry|none`. Telemetry is hidden by default, so `focus telemetry:sentry` finds nothing until you pass `--hide-layers none`.

Always prefer `--format json` and read it; do not open the whole `graph.json` (it is keyed `nodesById`, `edgesById`, `meta`).

## 5. Compare a change

Scan base and head into separate files without touching the user's branch (use `git worktree add`), then:

```sh
git worktree add /work/base origin/main
(cd /work/base && npx -y lscall scan . --out /work/base.json)
npx -y lscall scan . --out /work/head.json
npx -y lscall diff --base /work/base.json --head /work/head.json --html /work/diff.html
git worktree remove /work/base
```

It reports added, removed and changed nodes and edges, the blast radius (`--radius`, default 1 hop), new external dependencies and new dynamic edges. Both graphs must be made the same way: diffing a single-repo graph against a merged one reports false additions. For repos, `merge` base graphs and head graphs, then diff the two federated files.

## 6. Show it

`npx -y lscall open --focus "<node id>"` writes a single-file HTML mindmap and opens a browser. In a sandbox or CI use `export` or `open --no-launch`, then give the user the printed path. Offer it as a follow-up, not the default answer.

## Node ids

Exact, case-sensitive; the stitcher joins on them. Use them as `focus` targets.

| Id | Meaning |
| --- | --- |
| `service:<name>` | A scanned service |
| `http:<METHOD>:<path>` | HTTP route (`http:ANY:<dynamic>` is an unresolved target) |
| `grpc:<pkg.Service>/<Method>` | gRPC method |
| `graphql:<Type>.<field>` | GraphQL operation |
| `kafka:<topic>`, `queue:<system>:<name>` | Topic or queue |
| `db:<system>:<name>`, `db:sql:proc:<name>` | Table or collection, stored procedure |
| `saas:<vendor>`, `cloud:<service>[:<name>]` | Third-party and cloud services |
| `telemetry:<vendor>` | Telemetry (hidden by default) |

## Reading results

- **Confidence.** `exact`: read from code or Kubernetes/Terraform. `inferred`: from conventions (Rails, GORM, Django naming) or `.env`/compose values. `dynamic`: unresolved, with an `ambiguityReason` (JSON `ambiguity[]`; text output marks it `!`). State the tier behind every claim and never present `dynamic` as certain.
- **Direction.** Callers are inbound (negative `hop`), callees outbound. A topic's producer is its caller, its consumer its callee. Trust the listed callers over the "N in / M out" header.
- **Impact.** The services that transitively call the target (`impact.direct`, then `impact.indirect` with a `via` chain). It ignores `--depth`, is static, and says nothing about runtime redundancy. Check the confidence of each link on the path.
- **Truncation.** If JSON `truncated` is above 0, or text says `... N more (raise --limit)`, the list is incomplete. Raise `--limit` or say so.
- **Empty is ambiguous.** `endpoints <typo>` prints `0 endpoints` with exit 0. Check the service name against `focus`, the `--hide-layers` default, `--min-confidence`, and `--lang`.
- **Absence is not proof.** No edge means "not found in the scanned scope". Check the scan's unresolved count, dynamic edges, and whether callers live in an unscanned repo.

## Failure modes

- **Missing grammar pack.** Kotlin, C# and Ruby need `@lscall/grammar-kotlin`, `@lscall/grammar-csharp`, `@lscall/grammar-ruby` (or `lscall-full`). The scan warns and counts those files as unresolved. Tell the user which languages were skipped and give the install command from the warning. Do not call results for those languages complete. Python, Go, Java, Rust and TypeScript/JavaScript work out of the box.
- **Framework not recognised.** The scan warns when a known SDK has no rule, and when it skips minified bundles, `.vue` or `.svelte` files; report those as gaps. Add a rule pack: `lscall scan . --rules ./rules` (also read from `.lscallrc.json`), check it with `lscall rules validate <paths...>`, list built-ins with `lscall rules list`.
- **Config values unresolved.** Pass extra env files with `--env a.env b.env` (highest precedence). Kubernetes and Terraform values are `exact`; `.env` and compose are `inferred`.
- **Exit codes.** Target not found or ambiguous: 2 (the message lists candidate ids; run `focus` with no argument to see all). Bad option or missing graph: 1 ("Run `lscall scan` first or pass --graph").
- `--lsp` refines unresolved edges with installed language servers; it is opt-in and falls back with a warning. `--exclude-layers telemetry` drops a layer at scan time.

## Answering

1. Lead with the answer, then the supporting nodes.
2. Give each claim its confidence tier and one to three `file:line` citations from the output (with the repo prefix when merged).
3. State the scope: repos and commit scanned, languages skipped, unresolved count, anything truncated.
4. Separate exact facts from inferred and dynamic ones.
5. Do not commit `.lscall/` output or edit the user's repo unless asked.

## Example: what breaks if billing fails (multi-repo)

Excerpt of real output (single scan of a five-service polyglot estate):

```
$ lscall focus go-billing --depth 1 --impact
Callers (3)
  java-notify -> go-billing: Charge
    rpc_call x1 · exact
    at java-notify/src/main/java/com/acme/notify/BillingClient.java:21
  py-orders -> go-billing: POST /billing/charges
    http_call x1 · inferred
    ! env BILLING_URL from py-orders/.env.example
    at py-orders/app/billing.py:8
Impact (services that break if this fails)
  direct: java-notify, py-orders
  indirect: dotnet-ledger (via java-notify)
  indirect: ts-web (via py-orders)
```

Answer: java-notify (gRPC, `exact`, BillingClient.java:21) and py-orders (HTTP, `inferred` from `BILLING_URL` in `.env.example`, billing.py:8) call go-billing directly. dotnet-ledger and ts-web are affected indirectly. The py-orders link rests on an env default, so confirm the real URL before relying on it.
