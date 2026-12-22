import { describe, expect, it } from "vitest";
import { scanTs } from "./helpers/ts-scan.js";

// A string variable with more than one value never resolves to just one of them.

/** JMS destinations published to by `body`, "~" for inferred, with the reasons. */
async function started(body: string, files: Record<string, string> = {}) {
  const g = await scanTs({ "a.ts": `import { Client } from "@stomp/stompjs"; const client = new Client(); declare const flag: boolean;\n${body}`, ...files });
  const edges = Object.values(g.edgesById).filter((e) => e.target.startsWith("queue:jms:"));
  return { ids: edges.map((e) => `${e.confidence === "exact" ? "" : e.confidence === "inferred" ? "~" : "?"}${e.target.slice(10)}`).sort(), reason: edges.map((e) => e.ambiguityReason ?? "").join("; ") };
}
const start = (v: string) => `await client.publish({ destination: ${v} });`;
const ids = async (body: string, files?: Record<string, string>) => (await started(body, files)).ids;
const SEVERAL = ["?<dynamic>"];

describe("strings with several possible values", () => {
  it("let + if is dynamic with a reason", async () => {
    const r = await started(`let wf = "One"; if (flag) wf = "Two"; ${start("wf")}`);
    expect(r.ids).toEqual(SEVERAL);
    expect(r.reason).toMatch(/wf has several possible values/);
    expect(await ids(`let wf; if (flag) { wf = "One"; } else { wf = "Two"; } ${start("wf")}`)).toEqual(SEVERAL);
    expect(await ids(`let wf = "One"; if (flag) wf += "Two"; ${start("wf")}`)).toEqual(SEVERAL);
  });

  it("straight-line reassignment uses the latest value before the call", async () => {
    expect(await ids(`let wf = "One"; wf = "Two"; ${start("wf")}`)).toEqual(["~Two"]);
    expect(await ids(`let wf = "One"; ${start("wf")} wf = "Two"; ${start("wf")}`)).toEqual(["~One", "~Two"]);
    expect(await ids(`let wf = "One"; if (flag) wf = "Two"; wf = "Three"; ${start("wf")}`)).toEqual(["~Three"]);
    expect(await ids(`let wf = "One"; wf = "Two"; async function go() { ${start("wf")} }`)).toEqual(["~Two"]);
  });

  it("the branch and the loop around the call count", async () => {
    expect(await ids(`let wf = "One"; if (flag) { wf = "Two"; ${start("wf")} } else { ${start("wf")} }`)).toEqual(["~One", "~Two"]);
    expect(await ids(`let wf = "One"; for (const x of xs) { ${start("wf")} wf = "Two"; }`)).toEqual(SEVERAL);
    expect(await ids(`let wf = "One"; function set() { wf = "Two"; } async function go() { ${start("wf")} }`)).toEqual(SEVERAL);
  });

  it("ternaries: inline, through a const, and with equal sides", async () => {
    expect(await ids(start(`flag ? "One" : "Two"`))).toEqual(SEVERAL);
    const r = await started(`const wf = flag ? "One" : "Two"; ${start("wf")}`);
    expect(r.ids).toEqual(SEVERAL);
    expect(r.reason).toMatch(/wf has several possible values/);
    expect(await ids(`const wf = flag ? "One" : other(); ${start("wf")}`)).toEqual(SEVERAL);
    expect(await ids(`const wf = flag ? "One" : "One"; ${start("wf")}`)).toEqual(["~One"]);
  });

  it("a const, an unassigned let and same-named variables elsewhere stay as they are", async () => {
    expect(await ids(start(`"One"`))).toEqual(["One"]);
    expect(await ids(`const wf = "One"; ${start("wf")}`)).toEqual(["~One"]);
    expect(await ids(`let wf = "One"; function other() { let wf = "x"; wf = "Two"; } ${start("wf")}`)).toEqual(["~One"]);
    expect(await ids(`import wf from "./names"; ${start("wf")}`, { "names.ts": `const n = "One"; export default n;` })).toEqual(["~One"]);
  });

  it("an imported let that its own file reassigns", async () => {
    const use = `import { wf } from "./names"; ${start("wf")}`;
    expect(await ids(use, { "names.ts": `export let wf = "One"; if (flag) wf = "Two";` })).toEqual(SEVERAL);
    expect(await ids(use, { "names.ts": `export let wf = "One"; wf = "Two";` })).toEqual(["~Two"]);
    expect(await ids(use, { "names.ts": `export let wf = "One";` })).toEqual(["~One"]);
  });

  it("class fields", async () => {
    const cls = (body: string) => ids(`class S { ${body} async go() { ${start("this.wf")} } }`);
    const r = await started(`class S { wf = "One"; set() { this.wf = "Two"; } async go() { ${start("this.wf")} } }`);
    expect(r.ids).toEqual(SEVERAL);
    expect(r.reason).toMatch(/this\.wf has several possible values/);
    expect(await cls(`wf: string; constructor(x) { if (x) { this.wf = "One"; } else { this.wf = "Two"; } }`)).toEqual(SEVERAL);
    expect(await cls(`wf = "One"; more() { this.wf += "x"; }`)).toEqual(SEVERAL);
    expect(await cls(`wf = "One"; constructor() { this.wf = "Two"; }`)).toEqual(["~Two"]);
    expect(await cls(`wf = "One"; reset() { this.wf = "One"; }`)).toEqual(["~One"]);
    expect(await cls(`private readonly wf = "One";`)).toEqual(["~One"]);
  });

  it("a mount prefix with several values is unknown", async () => {
    const g = await scanTs(`import express, { Router } from "express"; const web = express(); const r = Router(); r.get("/x", h); let p = "/a"; if (flag) p = "/b"; web.use(p, r);`);
    const e = Object.values(g.edgesById).find((x) => x.source === "http:GET:/x")!;
    expect(e.confidence).toBe("inferred");
    expect(e.ambiguityReason).toMatch(/mount prefix is not statically resolvable: p/);
  });
});
