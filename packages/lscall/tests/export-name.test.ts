import { describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runExport } from "../src/cli/commands-extra.js";

const graph = resolve("tests/__snapshots__/grpc-shop.graph.json");
const run = (name?: string) => runExport({ graph, out: join(mkdtempSync(join(tmpdir(), "lscall-name-")), "g.html"), ...(name !== undefined ? { name } : {}) }).html;
const payloadName = (html: string) => (JSON.parse(/<script type="application\/json" id="lscall-data">([\s\S]*?)<\/script>/.exec(html)![1]) as { projectName?: string }).projectName;

describe("export --name", () => {
  it("embeds the given name and trims it", () => expect(payloadName(run("  Online Boutique "))).toBe("Online Boutique"));
  it("embeds nothing by default, so the viewer shows \"Project\" and never the folder name", () => {
    expect(payloadName(run())).toBeUndefined();
    expect(payloadName(run("   "))).toBeUndefined();
  });
});
