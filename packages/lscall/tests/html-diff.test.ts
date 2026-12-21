import { describe, expect, it } from "vitest";
import { JSDOM, VirtualConsole } from "jsdom";
import { renderHtmlReport } from "../src/exporter/html.js";
import { buildInitialState } from "../src/cli/commands-extra.js";
import { diffGraphs } from "../src/diff/compare.js";
import { diffNeighbourhood, projectDiffFocus } from "../src/exporter/client/diff.js";
import { initialMindMapState } from "../src/core/reducer.js";
import { baseGraph, headGraph, build, n, e } from "./fixtures/diff/graphs.js";
import type { CallGraph } from "../src/core/types.js";

type LscallWin = Window &
  typeof globalThis & { __lscall: { getState(): any; dispatch(e: any): void; getDiffFocus(): boolean; setDiffFocus(on: boolean): void } };

function load(graph: CallGraph, opts: { diffFocus?: boolean } = {}, url = "file:///tmp/diff.html") {
  const errors: string[] = [];
  const vc = new VirtualConsole();
  vc.on("jsdomError", (err) => errors.push(String(err.stack ?? err)));
  vc.on("error", (err) => errors.push(String(err)));
  const html = renderHtmlReport(graph, buildInitialState(graph, {}), opts);
  const dom = new JSDOM(html, { runScripts: "dangerously", url, virtualConsole: vc });
  return { dom, html, w: dom.window as unknown as LscallWin, errors };
}
const q = (w: Window, sel: string) => Array.from(w.document.querySelectorAll(sel)) as Element[];
const ids = (w: Window, sel: string, attr: string) => q(w, sel).map((x) => x.getAttribute(attr)!).sort();
const click = (w: Window, el: Element) => el.dispatchEvent(new (w as any).MouseEvent("click", { bubbles: true }));

/** Diff where the change is far from most of the graph, so Diff Focus visibly isolates it. */
function wideDiff(): CallGraph {
  const nodes = [n("service:web", "service", "web"), n("service:a", "service", "a"), n("service:b", "service", "b"), n("service:c", "service", "c"), n("service:d", "service", "d")];
  const edges = [e("service:web", "http_call", "service:a"), e("service:a", "http_call", "service:b"), e("service:b", "http_call", "service:c"), e("service:c", "http_call", "service:d")];
  const base = build(nodes, edges);
  const head = build([...nodes, n("saas:stripe", "external_api", "d")], [...edges, e("service:d", "uses", "saas:stripe")]);
  return diffGraphs(base, head);
}

describe("diff HTML viewer", () => {
  const diff = diffGraphs(baseGraph(), headGraph());

  it("renders the summary banner and toggle only for diff graphs", () => {
    const { w, errors, html } = load(diff);
    expect(errors).toEqual([]);
    const banner = w.document.getElementById("diff-banner")!;
    expect(banner).toBeTruthy();
    expect(banner.querySelector(".dstat.diff-added")!.textContent).toBe("+2");
    expect(banner.querySelector(".dstat.diff-removed")!.textContent).toBe("\u22121");
    expect(banner.querySelector(".dstat.diff-modified")!.textContent).toBe("~1");
    expect(w.document.getElementById("diff-new-deps")!.textContent).toContain("saas:stripe");
    expect(w.document.getElementById("diff-new-dynamic")!.textContent).toContain("service:web|http_call|http:ANY:<dynamic>");
    expect(w.document.getElementById("btn-diff-focus")).toBeTruthy();
    expect(html).not.toMatch(/<script[^>]+src=/);
    // non-diff graphs: no banner, no toggle, no diff classes
    const plain = load(headGraph());
    expect(plain.errors).toEqual([]);
    expect(plain.w.document.getElementById("diff-banner")).toBeNull();
    expect(plain.w.document.getElementById("btn-diff-focus")).toBeNull();
    expect(q(plain.w, "[class*=diff-]")).toHaveLength(0);
    expect(plain.html).not.toContain("\"diffFocus\":true");
  });

  it("escapes hostile ids in the banner", () => {
    const evil = "saas:</script><img src=x onerror=alert(1)>";
    const g = diffGraphs(build([n("service:x", "service", "x")], []), build([n("service:x", "service", "x"), n(evil, "external_api", "x")], [e("service:x", "uses", evil)]));
    const { w, errors } = load(g);
    expect(errors).toEqual([]);
    expect(w.document.querySelectorAll("img")).toHaveLength(0);
    expect(w.document.getElementById("diff-new-deps")!.textContent).toContain(evil);
  });

  it("applies diff status and blast-radius classes; dims the rest outside Diff Focus", () => {
    const { w, errors } = load(diff, { diffFocus: false });
    expect(errors).toEqual([]);
    expect(w.__lscall.getDiffFocus()).toBe(false);
    for (const g of q(w, "g.node")) {
      const node = diff.nodesById[g.getAttribute("data-node")!];
      expect(g.classList.contains("diff-" + node.diffStatus)).toBe(true);
      expect(g.classList.contains("blast")).toBe(!!node.blastRadius);
      expect(g.classList.contains("diff-dim")).toBe(node.diffStatus === "unchanged" && !node.blastRadius);
    }
    for (const g of q(w, "g.edge")) {
      const edge = diff.edgesById[g.getAttribute("data-edge")!];
      expect(g.classList.contains("diff-" + edge.diffStatus)).toBe(true);
    }
    // the default root (service:web) shows its added dynamic edge in green
    const added = q(w, 'g.edge[data-edge="service:web|http_call|http:ANY:<dynamic>"]');
    expect(added).toHaveLength(1);
    expect(added[0].classList.contains("diff-added")).toBe(true);
  });

  it("Diff Focus isolates the changed + blast-radius neighbourhood (button, key D, URL hash)", () => {
    const g = wideDiff();
    const nb = diffNeighbourhood(g);
    expect(nb.nodeIds).toEqual(["saas:stripe", "service:c", "service:d"]);
    const { w, errors } = load(g, { diffFocus: false });
    expect(errors).toEqual([]);
    // off: normal mindmap from the default root; the far-away change is not in view yet
    expect(ids(w, "g.node", "data-node")).not.toContain("saas:stripe");
    const btn = w.document.getElementById("btn-diff-focus")!;
    expect(btn.getAttribute("aria-pressed")).toBe("false");

    click(w, btn);
    expect(w.__lscall.getDiffFocus()).toBe(true);
    expect(btn.getAttribute("aria-pressed")).toBe("true");
    expect(ids(w, "g.node", "data-node")).toEqual(nb.nodeIds);
    expect(ids(w, "g.edge", "data-edge")).toEqual(nb.edgeIds);
    expect(q(w, "g.diff-dim")).toHaveLength(0);
    expect(q(w, "g.badge")).toHaveLength(0);
    expect(w.document.getElementById("canvas")!.getAttribute("data-diff-focus")).toBe("on");
    expect(w.location.hash).toMatch(/&diff=1$/);
    const proj = projectDiffFocus(g, w.__lscall.getState());
    expect(proj.visibleNodeIds).toEqual(nb.nodeIds);

    // keyboard: D toggles back
    w.dispatchEvent(new (w as any).KeyboardEvent("keydown", { key: "d", bubbles: true }));
    expect(w.__lscall.getDiffFocus()).toBe(false);
    expect(w.location.hash).toMatch(/&diff=0$/);
    expect(ids(w, "g.node", "data-node")).not.toContain("saas:stripe");

    // the hash restores Diff Focus in a fresh window
    w.__lscall.setDiffFocus(true);
    const shared = w.location.href;
    const second = load(g, { diffFocus: false }, shared);
    expect(second.errors).toEqual([]);
    expect(second.w.__lscall.getDiffFocus()).toBe(true);
    expect(ids(second.w, "g.node", "data-node")).toEqual(nb.nodeIds);
  });

  it("starts in Diff Focus when requested and shows removed elements; focusing a node leaves it", () => {
    const { w, errors } = load(diff, { diffFocus: true });
    expect(errors).toEqual([]);
    expect(w.__lscall.getDiffFocus()).toBe(true);
    const visible = ids(w, "g.node", "data-node");
    expect(visible).toContain("saas:legacy-pay");
    const removed = q(w, 'g.node[data-node="saas:legacy-pay"]')[0];
    expect(removed.classList.contains("diff-removed")).toBe(true);
    const removedEdge = q(w, 'g.edge[data-edge="service:billing|uses|saas:legacy-pay"]')[0];
    expect(removedEdge.classList.contains("diff-removed")).toBe(true);
    expect(q(w, 'g.edge[data-edge="service:orders|queries|db:sql:orders"]')[0].classList.contains("diff-modified")).toBe(true);
    expect(visible).toEqual(diffNeighbourhood(diff).nodeIds);
    // inspector shows the diff status
    click(w, removed);
    expect(w.document.getElementById("inspector")!.textContent).toContain("removed");
    w.__lscall.dispatch({ type: "ENTER_FOCUS", nodeId: "service:billing", radius: 1 });
    expect(w.__lscall.getDiffFocus()).toBe(false);
  });

  it("is deterministic and leaves non-diff output untouched by the new option", () => {
    const s = initialMindMapState("service:web");
    expect(renderHtmlReport(diff, s, { diffFocus: true })).toBe(renderHtmlReport(diff, s, { diffFocus: true }));
    const h = headGraph();
    expect(renderHtmlReport(h, s, { diffFocus: true })).toBe(renderHtmlReport(h, s));
  });
});
