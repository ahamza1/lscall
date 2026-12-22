import { mkdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runScan } from "../src/cli/scan.js";
import { createContext } from "../src/scan/context.js";
import { makeCtx } from "./helpers.js";

describe("file discovery", () => {
  it("survives dangling symlinks and loops, and follows real links", () => {
    const { dir } = makeCtx({ "a/x.ts": "", "shared/y.ts": "" });
    symlinkSync(join(dir, "missing"), join(dir, "a/dangling"));
    symlinkSync(dir, join(dir, "a/loop"));
    symlinkSync(join(dir, "a/self"), join(dir, "a/self"));
    symlinkSync(join(dir, "shared"), join(dir, "a/linked"));
    const ctx = createContext([dir]);
    expect(ctx.files.map((f) => ctx.relPath(f))).toEqual(["a/linked/y.ts", "a/x.ts", "shared/y.ts"]);
  });

  it("skips Python virtual environments whatever they are called", () => {
    const { dir } = makeCtx({ "app/main.py": "", "app/myenv/pyvenv.cfg": "", "app/myenv/lib/x.py": "", ".venv/y.py": "" });
    mkdirSync(join(dir, "empty"));
    const ctx = createContext([dir]);
    expect(ctx.files.map((f) => ctx.relPath(f))).toEqual(["app/main.py"]);
  });

  it("skips a packed bundle loudly and still scans a file with long embedded data", async () => {
    const { dir } = makeCtx({
      "package.json": JSON.stringify({ name: "svc" }),
      "vendor/lib.js": Array.from({ length: 20_000 }, (_, i) => `function g${i}(t,n){return t.x(n)+${i}}`).join(""),
      "a.ts": `export const font = "${"QUJD".repeat(40_000)}";\nfetch("/api/a");\n`,
      "b.vue": "<template/>",
    });
    const { graph, warnings } = await runScan([dir], join(dir, ".lscall/g.json"), dir, { warn: () => {} });
    expect(graph.nodesById["http:GET:/api/a"]).toBeDefined();
    expect(graph.meta.coverage.unresolvedCount).toBe(1);
    expect(warnings).toEqual(["warning: 1 minified bundle(s) skipped: vendor/lib.js", expect.stringContaining("1 .vue file(s) skipped")]);
  });

  it("one enormous expression costs only that expression, and positions stay right", async () => {
    const { dir } = makeCtx({
      "package.json": JSON.stringify({ name: "svc" }),
      "chain.ts": `const a = z${".x()".repeat(5000)};\nfetch("/api/chain");\n`,
      "concat.ts": `fetch("/api/before");\nconst s = ${Array(8000).fill('"a"').join(" +\n")}; fetch("/api/concat");\n`,
      "ok.ts": `const q = b${".x()".repeat(150)};\nfetch("/api/ok");\n`,
    });
    const { graph, warnings } = await runScan([dir], join(dir, ".lscall/g.json"), dir, { warn: () => {} });
    const at = (p: string) => Object.values(graph.edgesById).find((e) => e.target.endsWith(p))?.locations.map((l) => `${l.file}:${l.line}:${l.column}`);
    expect([at("/api/chain"), at("/api/before"), at("/api/concat"), at("/api/ok")]).toEqual([["chain.ts:2:1"], ["concat.ts:1:1"], ["concat.ts:8001:6"], ["ok.ts:2:1"]]);
    expect(warnings).toEqual(["warning: 2 expression(s) nested too deeply to analyse: chain.ts:1, concat.ts:2"]);
  });

  it("a URL whose path is unknown and only the query is literal is dynamic", async () => {
    const { dir } = makeCtx({
      "package.json": JSON.stringify({ name: "svc" }),
      "a.ts": "export const f = (uri: string) => fetch(`${uri}&page=2`);",
      "b.py": "import requests\ndef f(uri):\n    requests.get(uri + '?page=2')\n",
    });
    const { graph } = await runScan([dir], join(dir, ".lscall/g.json"), dir, {});
    expect(Object.keys(graph.nodesById).filter((k) => k.startsWith("http:"))).toEqual(["http:ANY:<dynamic>"]);
    expect(Object.values(graph.edgesById).flatMap((e) => e.locations.map((l) => l.file)).sort()).toEqual(["a.ts", "b.py"]);
  });

  it("a half-written import or export does not stop the scan", async () => {
    const { dir } = makeCtx({
      "package.json": `{"name":"svc"}`,
      "src/broken.ts": `import { X } from ;\nexport * from ;\nimport express from "express";\nconst app = express();\napp.get("/here", h);\n`,
      "src/ok.ts": `import express from "express";\nconst app = express();\napp.get("/ok", h);\n`,
    });
    const { graph } = await runScan([dir], join(dir, ".lscall/graph.json"), dir);
    expect(Object.keys(graph.nodesById)).toEqual(expect.arrayContaining(["http:GET:/here", "http:GET:/ok"]));
  });
});
