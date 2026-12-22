import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runScan } from "../src/cli/scan.js";
import { LANGUAGE_IDS } from "../src/extractors/languages/ids.js";
import { loadRulePacks } from "../src/rules/loader.js";
import { isRuled, KNOWN } from "../src/scan/unsupported.js";
import { makeCtx } from "./helpers.js";

async function warningsOf(files: Record<string, string>, rules?: string) {
  const { dir } = makeCtx(files);
  if (rules) writeFileSync(join(dir, "extra.rules.yaml"), rules);
  const seen: string[] = [];
  const r = await runScan([dir], join(dir, ".lscall/graph.json"), dir, { warn: (m) => seen.push(m), rules: rules ? [join(dir, "extra.rules.yaml")] : [] });
  expect(r.warnings).toEqual(seen);
  return { warnings: seen, graph: r.graph };
}
const pkg = JSON.stringify({ name: "svc" });

describe("unsupported SDK warnings", () => {
  it("counts files, is sorted, and leaves the graph alone", async () => {
    const { warnings, graph } = await warningsOf({
      "package.json": pkg,
      "src/b.ts": `import neo4j from "neo4j-driver";`,
      "src/a.ts": `\nimport neo4j from "neo4j-driver";\nconst c = require("cassandra-driver");`,
      "py/x.py": `from azure.cosmos import CosmosClient\n`,
    });
    expect(warnings).toHaveLength(3);
    expect(warnings[0]).toMatch(/Azure Cosmos DB is imported in 1 py file\(s\).*py\/x\.py:1/);
    expect(warnings[1]).toMatch(/Cassandra is imported in 1 ts file/);
    expect(warnings[2]).toMatch(/Neo4j is imported in 2 ts file\(s\).*src\/a\.ts:2/);
    expect(JSON.stringify(graph)).not.toMatch(/neo4j|cosmos/i);
  });

  it("is quiet for supported SDKs, ordinary libraries and look-alike names", async () => {
    const { warnings } = await warningsOf({
      "package.json": pkg,
      "src/a.ts": `import Stripe from "stripe"; import _ from "lodash"; import x from "neo4j-driver-mock"; import y from "./duckdb";`,
      "py/x.py": `import requests\nimport neo4jish\n`,
    });
    expect(warnings).toEqual([]);
  });

  it("a custom rule pack silences the warning", async () => {
    const { warnings } = await warningsOf(
      { "package.json": pkg, "src/a.ts": `import neo4j from "neo4j-driver"; neo4j.driver("x");` },
      `pack: extra\nversion: "1.0.0"\nrules:\n  - id: neo4j\n    layer: data\n    nodeKind: datastore\n    edgeKind: queries\n    confidence: exact\n    match: { on: import, importPrefix: neo4j-driver }\n    target: { idTemplate: "db:neo4j" }\n`,
    );
    expect(warnings).toEqual([]);
  });

  it("lists nothing the built-in packs already cover", () => {
    const { packs } = loadRulePacks({ includeBuiltin: true, languages: LANGUAGE_IDS });
    const stale = Object.entries(KNOWN).flatMap(([lang, sdks]) =>
      Object.entries(sdks).flatMap(([name, mods]) => mods.filter((m) => isRuled(lang as keyof typeof KNOWN, m, packs)).map((m) => `${lang} ${name} ${m}`)),
    );
    expect(stale).toEqual([]);
  });

  it("a rule for a product family does not hide an unsupported member", async () => {
    const { warnings } = await warningsOf({ "pom.xml": "<project/>", "src/main/java/A.java": `import org.springframework.data.cassandra.repository.CassandraRepository;\ninterface R extends CassandraRepository<String, String> {}\n` });
    expect(warnings).toEqual([expect.stringMatching(/Cassandra is imported in 1 java file/)]);
  });

  it("is quiet for SDKs an extractor handles", async () => {
    const { warnings, graph } = await warningsOf({ Gemfile: `gem "bunny"`, "a.rb": `require "bunny"\nc = Bunny.new\nc.create_channel.queue("jobs").publish("x")\n` });
    expect(warnings).toEqual([]);
    expect(graph.nodesById["queue:rabbitmq:jobs"]).toBeDefined();
  });
});
