import { describe, expect, it } from "vitest";
import { JSDOM, VirtualConsole } from "jsdom";
import { renderHtmlReport } from "../src/exporter/html.js";
import { buildInitialState, closeMatches, defaultRoot, loadGraph, parseLayerList, resolveLayerOptions } from "../src/cli/commands-extra.js";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initialMindMapState } from "../src/core/reducer.js";
import { projectGraph } from "../src/core/project.js";
import { makeGraph, eid } from "./helpers/graph.js";
import type { CallGraph } from "../src/core/types.js";

const HOSTILE = `</script><img src=x onerror=alert(1)> & < > \u2028 \u2029 "q" 'a'`;

function hostileGraph(): CallGraph {
  const g = makeGraph(
    [
      ["root", "a"],
      ["root", "b"],
      ["a", "c"],
      ["c", "root"], // cycle -> secondary edge
      ["b", "c"],
    ],
    { nodes: { a: { label: HOSTILE, service: HOSTILE }, b: { confidence: "dynamic" } }, edgeConfidence: { "root>b": "dynamic" } },
  );
  g.nodesById.a.locations = [{ repo: HOSTILE, file: `src/${HOSTILE}.ts`, line: 3, column: 7 }];
  g.edgesById[eid("a", "c")].ambiguityReason = HOSTILE;
  g.edgesById[eid("a", "c")].locations = [{ repo: "r", file: "x.ts", line: 1, column: 2 }];
  g.meta.generatedAt = HOSTILE;
  return g;
}

function dataBlock(html: string): string {
  const m = /<script type="application\/json" id="lscall-data">([\s\S]*?)<\/script>/.exec(html);
  expect(m).toBeTruthy();
  return m![1];
}

describe("renderHtmlReport static properties", () => {
  const g = hostileGraph();
  const html = renderHtmlReport(g, initialMindMapState("root"));

  it("is a single well-formed document", () => {
    expect(html.startsWith("<!DOCTYPE html>")).toBe(true);
    expect(html.match(/<html[\s>]/g)).toHaveLength(1);
    expect(html.match(/<\/html>/g)).toHaveLength(1);
    expect(html.match(/<script[\s>]/g)).toHaveLength(3);
    expect(html.match(/<\/script>/g)).toHaveLength(3);
    const dom = new JSDOM(html);
    expect(dom.window.document.querySelectorAll("img")).toHaveLength(0);
    expect(dom.window.document.getElementById("lscall-data")).toBeTruthy();
  });

  it("has no external resources", () => {
    const dom = new JSDOM(html);
    const d = dom.window.document;
    // The only <link> allowed is the inline data: favicon, which loads nothing.
    for (const l of Array.from(d.querySelectorAll("link"))) {
      expect(l.getAttribute("rel")).toBe("icon");
      expect(l.getAttribute("href") ?? "").toMatch(/^data:image\/svg\+xml,/);
    }
    for (const s of Array.from(d.querySelectorAll("script"))) expect(s.hasAttribute("src")).toBe(false);
    for (const el of Array.from(d.querySelectorAll("[src],[href]"))) {
      expect(el.getAttribute("src") ?? "").not.toMatch(/^(https?:)?\/\//i);
      expect(el.getAttribute("href") ?? "").not.toMatch(/^(https?:)?\/\//i);
    }
    const styles = Array.from(d.querySelectorAll("style")).map((s) => s.textContent).join("\n");
    expect(styles).not.toMatch(/url\(/i);
    expect(styles).not.toMatch(/@import/i);
    const runtime = Array.from(d.querySelectorAll("script")).filter((s) => s.type !== "application/json").map((s) => s.textContent).join("");
    expect(runtime).not.toMatch(/\bfetch\s*\(/);
    expect(runtime).not.toMatch(/XMLHttpRequest|importScripts|new WebSocket/);
    expect(runtime).not.toMatch(/\.innerHTML\s*=|insertAdjacentHTML|document\.write/);
    // the only http(s) strings allowed are XML namespace URIs, never loadable resources
    for (const m of runtime.match(/https?:\/\/[^"'\s)]+/g) ?? []) expect(m).toMatch(/^http:\/\/www\.w3\.org\//);
  });

  it("embeds JSON that survives round-trip and never breaks out", () => {
    const raw = dataBlock(html);
    expect(raw).not.toMatch(/[<>&\u2028\u2029]/);
    const parsed = JSON.parse(raw);
    expect(parsed.graph.nodesById.a.label).toBe(HOSTILE);
    expect(parsed.graph.nodesById.a.locations[0].file).toBe(`src/${HOSTILE}.ts`);
    expect(parsed.graph.edgesById[eid("a", "c")].ambiguityReason).toBe(HOSTILE);
    expect(parsed.graph.meta.generatedAt).toBe(HOSTILE);
    expect(parsed.state.rootId).toBe("root");
    expect(Object.keys(parsed.graph.nodesById)).toEqual(Object.keys(g.nodesById).sort());
    // header text is HTML-escaped
    expect(html).not.toContain("<img src=x");
  });

  it("is deterministic and insensitive to key insertion order", () => {
    const again = renderHtmlReport(hostileGraph(), initialMindMapState("root"));
    expect(again).toBe(html);
    const rev = makeGraph([["x", "y"], ["y", "z"]], { reverse: true });
    const fwd = makeGraph([["x", "y"], ["y", "z"]]);
    expect(renderHtmlReport(rev, initialMindMapState("x"))).toBe(renderHtmlReport(fwd, initialMindMapState("x")));
  });

  it("embeds the initial state honoring focus/depth/dim", () => {
    const state = buildInitialState(g, { focus: "c", depth: 3, dim: "isolate" });
    const parsed = JSON.parse(dataBlock(renderHtmlReport(g, state)));
    expect(parsed.state.focus).toEqual({ nodeId: "c", radius: 3, dim: "isolate" });
    expect(() => buildInitialState(g, { focus: "zzz" })).toThrow(/not a node id/);
    expect(() => buildInitialState(g, { depth: 4 })).toThrow(/--depth/);
    expect(() => buildInitialState(g, { dim: "x" })).toThrow(/--dim/);
    expect(closeMatches(g, "roo")).toContain("root");
  });

  it("picks the default root deterministically", () => {
    const g2 = makeGraph([["m", "n"], ["a", "n"], ["a", "o"], ["z", "q"]]);
    expect(defaultRoot(g2)).toBe("a");
    expect(defaultRoot(makeGraph([["x", "y"], ["y", "x"]]))).toBe("x");
  });
});

describe("client runtime in jsdom", () => {
  function load(graph: CallGraph, state = initialMindMapState(defaultRoot(graph)!), url = "file:///tmp/graph.html") {
    const errors: string[] = [];
    const vc = new VirtualConsole();
    vc.on("jsdomError", (e) => errors.push(String(e.stack ?? e)));
    vc.on("error", (e) => errors.push(String(e)));
    const dom = new JSDOM(renderHtmlReport(graph, state), { runScripts: "dangerously", url, virtualConsole: vc });
    return { dom, w: dom.window as unknown as Window & typeof globalThis & { __lscall: { getState(): any; dispatch(e: any): void } }, errors };
  }
  const q = (w: Window, sel: string) => Array.from(w.document.querySelectorAll(sel)) as Element[];
  const click = (w: Window, el: Element) => el.dispatchEvent(new (w as any).MouseEvent("click", { bubbles: true }));

  it("renders nodes and edges, expands via badge click, no exceptions", () => {
    const g = hostileGraph();
    const { w, errors } = load(g, initialMindMapState("root"));
    const p = projectGraph(g, initialMindMapState("root"));
    expect(q(w, "g.node").length).toBe(p.visibleNodeIds.length);
    expect(q(w, "g.edge").length).toBe(p.visibleEdgeIds.length + p.secondaryEdgeIds.length);
    expect(q(w, "g.edge.secondary").length).toBe(p.secondaryEdgeIds.length);
    expect(q(w, "g.edge.conf-dynamic").length).toBeGreaterThan(0);
    expect(w.document.querySelectorAll("img").length).toBe(0);
    const before = q(w, "g.node").length;
    const aNode = q(w, "g.node").find((n) => n.getAttribute("data-node") === "a")!;
    expect(aNode.querySelector(".label")!.textContent).toContain("</script>");
    click(w, aNode.querySelector("[data-toggle=downstream]")!);
    expect(w.__lscall.getState().expandedDownstream).toContain("a");
    expect(q(w, "g.node").length).toBeGreaterThanOrEqual(before);
    expect(w.location.hash.startsWith("#lscall=")).toBe(true);
    expect(errors).toEqual([]);
  });

  it("expanding a collapsed branch increases visible nodes; undo restores", () => {
    const g = makeGraph([["r", "a"], ["a", "b"], ["a", "c"], ["b", "d"]]);
    const { w, errors } = load(g);
    expect(q(w, "g.node").length).toBe(2);
    click(w, q(w, "g.node[data-node=a] [data-toggle=downstream]")[0]);
    expect(q(w, "g.node").length).toBe(4);
    click(w, w.document.getElementById("btn-undo")!);
    expect(q(w, "g.node").length).toBe(2);
    w.document.dispatchEvent(new (w as any).KeyboardEvent("keydown", { key: "z", ctrlKey: true, shiftKey: true, bubbles: true }));
    w.dispatchEvent(new (w as any).KeyboardEvent("keydown", { key: "z", ctrlKey: true, shiftKey: true, bubbles: true }));
    expect(q(w, "g.node").length).toBe(4);
    expect(errors).toEqual([]);
  });

  it("collapses to 'Show N more' buckets and unpacks them", () => {
    const pairs: [string, string][] = Array.from({ length: 12 }, (_, i) => ["r", `k${String(i).padStart(2, "0")}`]);
    const { w, errors } = load(makeGraph(pairs));
    expect(q(w, "g.bucket").length).toBe(1);
    expect(q(w, "g.bucket")[0].textContent).toBe("Show 6 more");
    click(w, q(w, "g.bucket")[0]);
    expect(q(w, "g.bucket").length).toBe(0);
    expect(q(w, "g.node").length).toBe(13);
    expect(errors).toEqual([]);
  });

  it("focus via dblclick, radius, back, hash restore", () => {
    const g = makeGraph([["r", "a"], ["a", "b"], ["b", "c"], ["c", "d"], ["r", "z"]]);
    const st = initialMindMapState("r", { expandedDownstream: ["r", "a", "b", "c"] });
    const { w, errors } = load(g, st);
    const a = q(w, "g.node[data-node=d]")[0];
    a.dispatchEvent(new (w as any).MouseEvent("dblclick", { bubbles: true }));
    expect(w.__lscall.getState().focus).toMatchObject({ nodeId: "d", radius: 2, dim: "semantic" });
    expect(q(w, "g.node.dim").length).toBeGreaterThan(0);
    const radius = w.document.getElementById("sel-radius") as HTMLSelectElement;
    radius.value = "1";
    radius.dispatchEvent(new (w as any).Event("change"));
    expect(w.__lscall.getState().focus.radius).toBe(1);
    const hash = w.location.hash;
    expect(hash).toMatch(/^#lscall=/);
    w.dispatchEvent(new (w as any).KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(w.__lscall.getState().focus).toBeNull();
    // second window loads the shared hash
    const second = load(g, st, "file:///tmp/graph.html" + hash);
    expect(second.w.__lscall.getState().focus).toMatchObject({ nodeId: "d", radius: 1, dim: "semantic" });
    expect(errors).toEqual([]);
    expect(second.errors).toEqual([]);
  });

  it("inspector shows citations, ambiguity, copy fallback; hostile text stays text", async () => {
    const g = hostileGraph();
    const { w, errors } = load(g);
    click(w, q(w, "g.node[data-node=a]")[0]);
    const insp = w.document.getElementById("inspector")!;
    expect(insp.hidden).toBe(false);
    expect(insp.textContent).toContain(`src/${HOSTILE}.ts:3:7`);
    expect(insp.querySelectorAll("img").length).toBe(0);
    const copy = insp.querySelector("button.copy") as HTMLButtonElement;
    click(w, copy); // jsdom: no clipboard -> fallback input selected
    expect(insp.querySelector("input.fallback")).toBeTruthy();
    click(w, q(w, "g.edge[data-edge]").find((e) => e.getAttribute("data-edge") === eid("a", "c"))!);
    expect(insp.textContent).toContain("Ambiguity");
    expect(insp.textContent).toContain(HOSTILE);
    expect(insp.textContent).toContain("x.ts:1:2");
    expect(errors).toEqual([]);
  });

  it("filters hide nodes and stay smooth at 600 nodes", () => {
    const pairs: [string, string][] = [];
    for (let i = 1; i < 600; i++) pairs.push([`n${String(Math.floor((i - 1) / 4)).padStart(3, "0")}`, `n${String(i).padStart(3, "0")}`]);
    const g = makeGraph(pairs, { nodes: { n005: { kind: "queue" } } });
    const all = Object.keys(g.nodesById);
    const st = initialMindMapState("n000", { expandedDownstream: all, branchBudget: 100 });
    const t0 = Date.now();
    const { w, errors } = load(g, st);
    expect(q(w, "g.node").length).toBe(600);
    expect(Date.now() - t0).toBeLessThan(5000);
    w.__lscall.dispatch({ type: "UPDATE_FILTERS", filters: { kinds: ["queue"] } });
    expect(q(w, "g.node").length).toBeLessThan(10);
    expect(errors).toEqual([]);
  });
});

describe("layers: CLI options", () => {
  const g = makeGraph([["service:api", "telemetry:sentry"], ["service:api", "saas:stripe"]]);

  it("parses and validates --hide-layers / --dim-layers", () => {
    expect(parseLayerList("telemetry, cloud", "--hide-layers")).toEqual(["cloud", "telemetry"]);
    expect(parseLayerList("none", "--hide-layers")).toEqual([]);
    expect(parseLayerList("", "--hide-layers")).toEqual([]);
    expect(() => parseLayerList("telemtry", "--hide-layers")).toThrow(/--hide-layers: unknown layer "telemtry". Valid layers: domain, data/);
    expect(resolveLayerOptions({})).toEqual({ hiddenLayers: ["telemetry"], dimmedLayers: [] });
    expect(resolveLayerOptions({ hideLayers: "none", dimLayers: "telemetry" })).toEqual({ hiddenLayers: [], dimmedLayers: ["telemetry"] });
    expect(() => resolveLayerOptions({ dimLayers: "telemetry" })).toThrow(/both hidden and dimmed.*hidden by default/);
    expect(() => resolveLayerOptions({ hideLayers: "saas", dimLayers: "saas,data" })).toThrow(/saas cannot be both hidden and dimmed/);
  });

  it("puts layer options into the initial state (with and without focus)", () => {
    expect(buildInitialState(g, {})).toMatchObject({ hiddenLayers: ["telemetry"], dimmedLayers: [] });
    expect(buildInitialState(g, { hideLayers: "none", dimLayers: "telemetry,saas" })).toMatchObject({ hiddenLayers: [], dimmedLayers: ["saas", "telemetry"] });
    expect(buildInitialState(g, { focus: "service:api", hideLayers: "saas" })).toMatchObject({ hiddenLayers: ["saas"], focus: { nodeId: "service:api" } });
    expect(() => buildInitialState(g, { hideLayers: "bogus" })).toThrow(/unknown layer/);
  });

  it("loadGraph fills missing layers of schemaVersion 1 graphs", () => {
    const v1 = makeGraph([["service:api", "telemetry:sentry"], ["service:api", "db:sql:orders"]]);
    v1.meta.schemaVersion = 1;
    v1.nodesById["service:api"].layer = "domain";
    const file = join(mkdtempSync(join(tmpdir(), "lscall-layers-")), "graph.json");
    writeFileSync(file, JSON.stringify(v1));
    const loaded = loadGraph(file);
    expect(loaded.nodesById["telemetry:sentry"].layer).toBe("telemetry");
    expect(loaded.nodesById["db:sql:orders"].layer).toBe("data");
    expect(loaded.edgesById[eid("service:api", "telemetry:sentry")].layer).toBe("telemetry");
    expect(loaded.edgesById[eid("service:api", "db:sql:orders")].layer).toBe("data");
  });
});

describe("layers: viewer", () => {
  function load(graph: CallGraph, state: ReturnType<typeof initialMindMapState>, url = "file:///tmp/graph.html") {
    const errors: string[] = [];
    const vc = new VirtualConsole();
    vc.on("jsdomError", (e) => errors.push(String(e.stack ?? e)));
    vc.on("error", (e) => errors.push(String(e)));
    const dom = new JSDOM(renderHtmlReport(graph, state), { runScripts: "dangerously", url, virtualConsole: vc });
    return { w: dom.window as unknown as Window & typeof globalThis & { __lscall: { getState(): any; dispatch(e: any): void } }, errors };
  }
  const q = (w: Window, sel: string) => Array.from(w.document.querySelectorAll(sel)) as Element[];
  const click = (w: Window, el: Element) => el.dispatchEvent(new (w as any).MouseEvent("click", { bubbles: true }));
  const g = makeGraph([
    ["service:api", "telemetry:sentry"],
    ["service:api", "saas:stripe"],
    ["service:api", "db:sql:orders"],
    ["saas:stripe", "telemetry:datadog"],
  ]);
  const state = () => initialMindMapState("service:api", { expandedDownstream: ["service:api", "saas:stripe"] });

  it("renders one pill per present layer in LAYERS order with counts and a11y state", () => {
    const { w, errors } = load(g, state());
    const pills = q(w, "#layer-pills button.lpill");
    expect(pills.map((p) => p.getAttribute("data-layer"))).toEqual(["domain", "data", "saas", "telemetry"]);
    expect(pills.map((p) => p.querySelector(".lcount")!.textContent)).toEqual(["1", "1", "1", "2"]);
    const tel = pills[3];
    expect(tel.getAttribute("data-mode")).toBe("hide");
    expect(tel.classList.contains("mode-hide")).toBe(true);
    expect(tel.getAttribute("aria-pressed")).toBe("false");
    expect(tel.getAttribute("aria-label")).toBe("telemetry layer, 2 nodes: hidden. Click to show.");
    expect(tel.getAttribute("title")).toBe(tel.getAttribute("aria-label"));
    expect(pills[0].getAttribute("aria-pressed")).toBe("true");
    expect(errors).toEqual([]);
  });

  it("clicking a pill cycles show -> dim -> hide -> show and changes visibility", () => {
    const { w, errors } = load(g, state());
    const pill = () => q(w, "#layer-pills button[data-layer=telemetry]")[0];
    const telNodes = () => q(w, "g.node.layer-telemetry");
    expect(telNodes().length).toBe(0);
    click(w, pill()); // hide -> show
    expect(w.__lscall.getState().hiddenLayers).toEqual([]);
    expect(telNodes().length).toBe(2);
    expect(q(w, "g.ldim").length).toBe(0);
    click(w, pill()); // show -> dim
    expect(w.__lscall.getState().dimmedLayers).toEqual(["telemetry"]);
    expect(pill().getAttribute("aria-pressed")).toBe("mixed");
    expect(telNodes().length).toBe(2);
    expect(telNodes().every((n) => n.classList.contains("ldim"))).toBe(true);
    expect(q(w, "g.edge.ldim").length).toBe(2);
    expect(q(w, "g.node.ldim").length).toBe(2);
    click(w, pill()); // dim -> hide
    expect(telNodes().length).toBe(0);
    expect(pill().getAttribute("data-mode")).toBe("hide");
    // undo restores the dimmed state; the hash carries the layer state across windows
    click(w, w.document.getElementById("btn-undo")!);
    expect(telNodes().length).toBe(2);
    const second = load(g, state(), "file:///tmp/graph.html" + w.location.hash);
    expect(second.w.__lscall.getState().dimmedLayers).toEqual(["telemetry"]);
    expect(q(second.w, "g.node.layer-telemetry.ldim").length).toBe(2);
    expect(errors).toEqual([]);
    expect(second.errors).toEqual([]);
  });

  it("shows the layer in the inspector", () => {
    const { w } = load(g, state());
    click(w, q(w, "g.node[data-node='db:sql:orders']")[0]);
    const eyebrow = q(w, "#inspector .ihead .eyebrow")[0];
    expect(eyebrow.textContent).toMatch(/\u00b7 data$/i);
  });

  it("HTML output is deterministic with layer options", () => {
    const a = renderHtmlReport(g, buildInitialState(g, { hideLayers: "none", dimLayers: "telemetry" }));
    const b = renderHtmlReport(makeGraph([
      ["service:api", "telemetry:sentry"],
      ["service:api", "saas:stripe"],
      ["service:api", "db:sql:orders"],
      ["saas:stripe", "telemetry:datadog"],
    ], { reverse: true }), buildInitialState(g, { dimLayers: "telemetry", hideLayers: "none" }));
    expect(a).toBe(b);
    expect(JSON.parse(dataBlock(a)).state).toMatchObject({ hiddenLayers: [], dimmedLayers: ["telemetry"] });
  });
});

describe("layoutGraph", () => {
  it("never overlaps boxes, with upstream+downstream expansion, and is deterministic", async () => {
    const { layoutGraph } = await import("../src/exporter/client/layout.js");
    const pairs: [string, string][] = [];
    for (let i = 1; i < 120; i++) pairs.push([`n${String(Math.floor(i / 3)).padStart(3, "0")}`, `n${String(i).padStart(3, "0")}`]);
    pairs.push(["n100", "n005"], ["n090", "n000"]);
    const g = makeGraph(pairs);
    const all = Object.keys(g.nodesById);
    const st = initialMindMapState("n010", { expandedDownstream: all, expandedUpstream: all, branchBudget: 100 });
    const proj = projectGraph(g, st);
    for (const compact of [false, true]) {
      const a = layoutGraph(g, proj, { compact });
      expect(JSON.stringify(layoutGraph(g, proj, { compact }))).toBe(JSON.stringify(a));
      const boxes = [...Object.values(a.nodes), ...Object.values(a.buckets)];
      expect(Object.keys(a.nodes).length).toBe(proj.visibleNodeIds.length);
      for (let i = 0; i < boxes.length; i++)
        for (let j = i + 1; j < boxes.length; j++) {
          const p = boxes[i];
          const q2 = boxes[j];
          const overlap = p.x < q2.x + q2.w && q2.x < p.x + p.w && p.y < q2.y + q2.h && q2.y < p.y + p.h;
          expect(overlap).toBe(false);
        }
    }
  });
});

describe("status bar meta", () => {
  const meta = (o: Partial<CallGraph["meta"]>) => {
    const g = makeGraph([["a", "b"]]);
    g.meta = { ...g.meta, contentDigest: "abcdef0123456789", ...o };
    const d = new JSDOM(renderHtmlReport(g, initialMindMapState("a"))).window.document;
    const el = d.querySelector("#statusbar .meta")!;
    return { text: el.textContent || "", title: el.getAttribute("title") || "" };
  };
  it("hides the 1970 placeholder date and the digest; the digest stays in the tooltip", () => {
    const m = meta({ generatedAt: "1970-01-01T00:00:00.000Z" });
    expect(m.text).not.toMatch(/1970|digest|schema/);
    expect(m.title).toContain("abcdef0123456789");
  });
  it("shows a real snapshot time and the short commit", () => {
    const m = meta({ generatedAt: "2026-12-19T14:03:22+01:00", commitSha: "0123456789abcdef" });
    expect(m.text).toContain("as of 2026-12-19 14:03 +01:00");
    expect(m.text).toContain("commit 0123456");
  });
});
