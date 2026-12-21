import { describe, expect, it } from "vitest";
import { JSDOM, VirtualConsole } from "jsdom";
import { readFileSync } from "node:fs";
import { renderHtmlReport } from "../src/exporter/html.js";
import { buildInitialState } from "../src/cli/commands-extra.js";
import type { CallGraph, MindMapState } from "../src/core/types.js";

const g = JSON.parse(readFileSync("tests/__snapshots__/grpc-shop.graph.json", "utf8")) as CallGraph;

function load(state: MindMapState = { ...buildInitialState(g, {}), viewMode: "flow" }) {
  const errors: string[] = [];
  const vc = new VirtualConsole();
  vc.on("jsdomError", (e) => errors.push(String(e.stack ?? e)));
  const dom = new JSDOM(renderHtmlReport(g, state), { runScripts: "dangerously", url: "file:///tmp/graph.html", virtualConsole: vc });
  const w = dom.window as any;
  return { w, errors };
}
const q = (w: any, sel: string) => Array.from(w.document.querySelectorAll(sel)) as Element[];
const click = (w: any, el: Element) => el.dispatchEvent(new w.MouseEvent("click", { bubbles: true }));

describe("overview in the client", () => {
  it("puts in/out counters top-right and the warning pill bottom-right, with the reasons on hover", () => {
    const { w, errors } = load();
    const card = q(w, "g.ovnode").find((e) => e.querySelector("g.warn"))!;
    expect(card).toBeTruthy();
    const ty = (el: Element) => +/translate\([^,]+,([^)]+)\)/.exec(el.getAttribute("transform")!)![1];
    expect(ty(card.querySelector("g.io")!)).toBeLessThan(ty(card.querySelector("g.warn")!));
    const tip = w.document.getElementById("warntip");
    expect(tip.hidden).toBe(true);
    card.querySelector("g.warn .warnpill")!.dispatchEvent(new w.MouseEvent("pointermove", { bubbles: true, clientX: 10, clientY: 10 }));
    expect(tip.hidden).toBe(false);
    expect(tip.querySelector(".wt-head").textContent).toMatch(/dynamic or ambiguous call/);
    expect(tip.querySelectorAll("li").length).toBeGreaterThan(0);
    expect(tip.querySelector(".wt-why").textContent!.length).toBeGreaterThan(0);
    card.querySelector("rect.card")!.dispatchEvent(new w.MouseEvent("pointermove", { bubbles: true }));
    expect(tip.hidden).toBe(true);
    expect(errors).toEqual([]);
  });

  it("the Overview view shows service cards with port chips", () => {
    const { w, errors } = load();
    expect(errors).toEqual([]);
    expect(w.__lscall.getState().viewMode).toBe("flow");
    expect(w.__lscall.getState().focus).toBeNull();
    expect(q(w, "svg#canvas").map((e) => e.getAttribute("data-view"))).toEqual(["overview"]);
    const cards = q(w, "g.ovnode").map((e) => e.getAttribute("data-node"));
    expect(cards).toContain("service:frontend");
    expect(cards.some((id) => id!.startsWith("grpc:"))).toBe(false);
    expect(q(w, "g.chip").length).toBeGreaterThan(0);
    expect(q(w, "g.ovedge").length).toBeGreaterThan(0);
    expect(w.location.hash).toContain("#lscall=");
  });

  it("cards show in/out counters, a layer-coloured category line and content-sized heights", () => {
    const { w } = load();
    const card = q(w, "g.ovnode").find((e) => e.getAttribute("data-node") === "service:frontend")!;
    const ins = card.querySelector(".io-in .iocnt")!.textContent;
    const outs = card.querySelector(".io-out .iocnt")!.textContent;
    const label = card.getAttribute("aria-label")!;
    expect(label).toContain("called by " + ins);
    expect(label).toContain("calls " + outs);
    expect(card.querySelector("circle.ldot")!.getAttribute("class")).toMatch(/layer-/);
    expect(card.querySelector("text.cat")!.textContent).toBe(card.querySelector("text.cat")!.textContent!.toUpperCase());
    // a card without port chips is shorter than one with them
    const heights = q(w, "g.ovnode").map((g) => [g.querySelectorAll("g.chip, g.selfpill").length, Number(g.querySelector("rect.card")!.getAttribute("height"))]);
    const bare = heights.find(([c]) => c === 0);
    const withChips = heights.find(([c]) => c > 0)!;
    if (bare) expect(bare[1]).toBeLessThan(withChips[1]);
  });

  it("entering Focus from the Overview starts a fresh trail (no stale services from an earlier focus)", () => {
    const { w, errors } = load();
    const chips = q(w, "g.chip").map((c) => c.getAttribute("data-chip")!);
    const [first, second] = Array.from(new Set(chips));
    click(w, q(w, "g.chip").find((c) => c.getAttribute("data-chip") === first)!);
    expect(w.__lscall.getState().breadcrumbs).toEqual([first]);
    // the Flow tab (or the "All services" crumb) widens a focus to the whole estate
    click(w, w.document.getElementById("btn-mode-flow"));
    expect(w.__lscall.getState().focus).toBeNull();
    expect(w.__lscall.getState().breadcrumbs).toEqual([]);
    click(w, q(w, "g.chip").find((c) => c.getAttribute("data-chip") === second)!);
    expect(w.__lscall.getState().breadcrumbs).toEqual([second]);
    click(w, q(w, "#breadcrumb .crumb")[0]);
    expect(w.__lscall.getState().focus).toBeNull();
    expect(errors).toEqual([]);
  });

  it("drawer: details, if-this-fails, calls/called by and sources; following a connection offers Back", () => {
    const { w, errors } = load();
    const ins = () => w.document.getElementById("inspector")!;
    click(w, q(w, "g.ovnode").find((e) => e.getAttribute("data-node") === "service:frontend")!);
    const titles = Array.from(ins().querySelectorAll("section h3")).map((t) => t.firstChild!.textContent);
    expect(titles).toEqual(expect.arrayContaining(["Details", "If this fails", "Calls", "Source locations"]));
    expect(ins().querySelector(".ihead button.close")).toBeTruthy();
    expect(ins().querySelector(".ihead button.back")).toBeNull();
    click(w, ins().querySelector(".conn button.to")!);
    expect(ins().querySelector("h2")!.textContent).not.toBe("frontend");
    click(w, ins().querySelector(".ihead button.back")!);
    expect(ins().querySelector("h2")!.textContent).toBe("frontend");
    expect(ins().querySelector(".ihead button.back")).toBeNull();
    click(w, ins().querySelector(".ihead button.close")!);
    expect(ins().hidden).toBe(true);
    expect(errors).toEqual([]);
  });

  it("inspector actions show their keys and F / E act on the selected card", () => {
    const { w, errors } = load();
    const key = (k: string) => w.dispatchEvent(new w.KeyboardEvent("keydown", { key: k, bubbles: true }));
    click(w, q(w, "g.ovnode").find((e) => e.getAttribute("data-node") === "service:frontend")!);
    const actions = Array.from(w.document.querySelectorAll("#inspector .actions.split > button")).map((b: any) => b.textContent);
    expect(actions).toEqual(["FocusF", "EndpointsE"]);
    key("f");
    expect(w.__lscall.getState().focus.nodeId).toBe("service:frontend");
    expect(w.__lscall.getState().viewMode).toBe("flow");
    key("e");
    expect(w.__lscall.getState().viewMode).toBe("graph");
    expect(errors).toEqual([]);
  });

  it("arrow keys move the selection between cards; Backspace / Z step back and Shift redoes, no modifier key needed", () => {
    const { w, errors } = load();
    const key = (k: string, init: object = {}) => w.dispatchEvent(new w.KeyboardEvent("keydown", { key: k, bubbles: true, ...init }));
    const selected = () => q(w, "g.ovnode.selected").map((e) => e.getAttribute("data-node"));
    expect(selected()).toEqual([]);
    key("ArrowRight"); // nothing selected yet: starts from the card nearest the middle
    expect(selected().length).toBe(1);
    const first = selected()[0];
    const seen = new Set([first]);
    for (let i = 0; i < 6; i++) {
      key("ArrowRight");
      key("ArrowDown");
      expect(selected().length).toBe(1);
      seen.add(selected()[0]);
    }
    expect(seen.size).toBeGreaterThan(1);
    expect(w.document.getElementById("inspector").hidden).toBe(false);
    // Backspace undoes the last view change, Shift+Backspace redoes it
    const sel = selected()[0];
    w.__lscall.dispatch({ type: "ENTER_FOCUS", nodeId: sel, radius: 1 });
    expect(w.__lscall.getState().focus).not.toBeNull();
    key("Backspace");
    expect(w.__lscall.getState().focus).toBeNull();
    key("Backspace", { shiftKey: true });
    expect(w.__lscall.getState().focus).not.toBeNull();
    key("z");
    expect(w.__lscall.getState().focus).toBeNull();
    key("Z", { shiftKey: true });
    expect(w.__lscall.getState().focus).not.toBeNull();
    expect(errors).toEqual([]);
  });

  it("card click selects and shows the inspector; chip click enters service Focus; Esc returns", () => {
    const { w, errors } = load();
    const card = q(w, "g.ovnode").find((e) => e.getAttribute("data-node") === "service:frontend")!;
    click(w, card);
    expect(w.document.getElementById("inspector").hidden).toBe(false);
    expect(w.document.getElementById("inspector").textContent).toContain("Focus");
    const chip = q(w, "g.chip").find((e) => e.getAttribute("data-chip") === "service:frontend")!;
    click(w, chip);
    const s = w.__lscall.getState();
    expect(s.viewMode).toBe("flow");
    expect(s.focus.nodeId).toBe("service:frontend");
    expect(q(w, "svg#canvas")[0].getAttribute("data-view")).toBe("focus");
    expect(q(w, "g.ovnode.focal").length).toBe(1);
    // callees of the focus carry original operation names on their edge chips
    expect(q(w, "g.ovedge text.elabel").some((t) => /\//.test(t.textContent || ""))).toBe(true);
    const hash = w.location.hash;
    w.dispatchEvent(new w.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(w.__lscall.getState().viewMode).toBe("flow");
    expect(w.__lscall.getState().focus).toBeNull();
    expect(q(w, "g.ovnode").length).toBeGreaterThan(0);
    const { w: w2 } = load(buildInitialState(g, {}));
    w2.location.hash = hash;
    w2.dispatchEvent(new w2.HashChangeEvent("hashchange"));
    expect(w2.__lscall.getState().focus.nodeId).toBe("service:frontend");
    expect(w2.__lscall.getState().viewMode).toBe("flow");
    expect(errors).toEqual([]);
  });

  it("never truncates names; focus lists every direct caller and callee as cards", () => {
    const { w } = load();
    for (const t of q(w, "g.ovnode text.label")) expect((t.textContent || "").includes("\u2026")).toBe(false);
    w.__lscall.dispatch({ type: "ENTER_FOCUS", nodeId: "service:checkoutsvc", radius: 1 });
    const ids = q(w, "g.ovnode").map((e) => e.getAttribute("data-node"));
    for (const e of Object.values(g.edgesById)) {
      const s = g.nodesById[e.source];
      const t = g.nodesById[e.target];
      if (s.service === "checkoutsvc" && t.kind === "rpc" && t.service !== "checkoutsvc" && t.service !== "unknown") expect(ids).toContain("service:" + t.service);
    }
  });

  it("edge click lists call sites; Endpoints view traces a numbered call strip", () => {
    const { w, errors } = load();
    click(w, q(w, "g.ovedge")[0]);
    expect(w.document.getElementById("inspector").textContent).toContain("Call sites");
    click(w, w.document.getElementById("btn-mode-graph"));
    expect(w.__lscall.getState().viewMode).toBe("graph");
    w.__lscall.dispatch({ type: "SET_PATH_FOCUS", pathFocus: { from: "service:frontend", to: "service:cartsvc", mode: "shortest" } });
    const strip = w.document.getElementById("call-strip");
    expect(strip.hidden).toBe(false);
    expect(strip.querySelectorAll(".hopn")[0].textContent).toBe("1");
    expect(q(w, "g.hop").length).toBeGreaterThan(0);
    click(w, w.document.getElementById("btn-mode-flow"));
    expect(w.__lscall.getState().viewMode).toBe("flow");
    expect(errors).toEqual([]);
  });

  it("lays out breadcrumb top-left and zoom bottom-right inside the diagram stage; search lives in the header", () => {
    const { w } = load();
    const stage = w.document.getElementById("stage");
    expect(stage.contains(w.document.getElementById("breadcrumb"))).toBe(true);
    expect(stage.contains(w.document.getElementById("zoombox"))).toBe(true);
    for (const id of ["btn-zoom-in", "btn-zoom-out", "btn-fit"]) expect(w.document.getElementById("zoombox").contains(w.document.getElementById(id))).toBe(true);
    expect(w.document.querySelector("header.top").contains(w.document.getElementById("inp-search"))).toBe(true);
  });

  it("hover lights the node, its callers/callees and their edges; leaving clears it", () => {
    const { w } = load();
    const over = (el: Element) => el.dispatchEvent(new w.MouseEvent("pointerover", { bubbles: true }));
    const card = q(w, "g.ovnode").find((e) => e.getAttribute("data-node") === "service:checkoutsvc")!;
    over(card);
    expect(q(w, "svg#canvas")[0].classList.contains("hovering")).toBe(true);
    expect(q(w, "g.ovnode.hl-self").map((e) => e.getAttribute("data-node"))).toEqual(["service:checkoutsvc"]);
    expect(q(w, "g.ovnode.hl-nbr").length).toBeGreaterThan(0); // direct and transitive callers/callees
    expect(q(w, "g.ovedge.hl-edge").length).toBeGreaterThan(0);
    const lit = new Set(q(w, "g.ovnode.hl-self, g.ovnode.hl-nbr").map((e) => e.getAttribute("data-node")!));
    for (const e of q(w, "g.ovedge.hl-edge")) {
      const [s, tg] = e.getAttribute("data-edge")!.split(">");
      expect(lit.has(s) && lit.has(tg)).toBe(true);
    }
    q(w, "svg#canvas")[0].dispatchEvent(new w.MouseEvent("pointerleave"));
    expect(q(w, "svg#canvas")[0].classList.contains("hovering")).toBe(false);
    expect(q(w, ".hl-self, .hl-nbr, .hl-edge")).toHaveLength(0);
  });

  it("search highlights matches (no filtering), counts them and Enter cycles", () => {
    const { w } = load();
    const input = w.document.getElementById("inp-search") as HTMLInputElement;
    const before = q(w, "g.ovnode").length;
    input.value = "svc";
    input.dispatchEvent(new w.Event("input", { bubbles: true }));
    expect(q(w, "g.ovnode").length).toBe(before);
    const n = q(w, "g.ovnode.match").length;
    expect(n).toBeGreaterThan(1);
    expect(w.document.getElementById("search-count").textContent).toBe(n + " matches");
    input.dispatchEvent(new w.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    expect(w.document.getElementById("search-count").textContent).toBe("1 of " + n);
    expect(q(w, "g.ovnode.match.current")).toHaveLength(1);
    input.value = "zzz-nothing";
    input.dispatchEvent(new w.Event("input", { bubbles: true }));
    expect(w.document.getElementById("search-count").textContent).toBe("no matches");
    expect(q(w, "svg#canvas")[0].classList.contains("searching")).toBe(false);
  });

  it("zoom level button shows a percentage, opens a drop-up of 10%..300% steps, and +/- move by 10", () => {
    const { w } = load();
    const d = w.document;
    const btn = d.getElementById("btn-zoom-level")!;
    const menu = d.getElementById("zoommenu")!;
    expect(btn.textContent).toMatch(/^\d+%$/);
    expect(menu.hidden).toBe(true);
    btn.dispatchEvent(new w.MouseEvent("click", { bubbles: true }));
    expect(menu.hidden).toBe(false);
    expect(btn.getAttribute("aria-expanded")).toBe("true");
    const pcts = Array.from(menu.querySelectorAll("button[data-pct]")).map((b) => Number(b.getAttribute("data-pct")));
    expect(pcts[0]).toBe(300);
    expect(pcts[pcts.length - 1]).toBe(10);
    expect(pcts.every((n) => n % 10 === 0)).toBe(true);
    (menu.querySelector('button[data-pct="150"]') as HTMLElement).dispatchEvent(new w.MouseEvent("click", { bubbles: true }));
    expect(btn.textContent).toBe("150%");
    expect(menu.hidden).toBe(true);
    d.getElementById("btn-zoom-in")!.dispatchEvent(new w.MouseEvent("click", { bubbles: true }));
    expect(btn.textContent).toBe("160%");
    d.getElementById("btn-zoom-out")!.dispatchEvent(new w.MouseEvent("click", { bubbles: true }));
    d.getElementById("btn-zoom-out")!.dispatchEvent(new w.MouseEvent("click", { bubbles: true }));
    expect(btn.textContent).toBe("140%");
    btn.dispatchEvent(new w.MouseEvent("click", { bubbles: true }));
    (menu.querySelector('button[data-pct="10"]') as HTMLElement).dispatchEvent(new w.MouseEvent("click", { bubbles: true }));
    expect(btn.textContent).toBe("10%");
    d.getElementById("btn-zoom-out")!.dispatchEvent(new w.MouseEvent("click", { bubbles: true }));
    expect(btn.textContent).toBe("10%");
  });

  it("theme toggle flips data-theme and the button label", () => {
    const { w } = load();
    const root = w.document.documentElement;
    const btn = w.document.getElementById("btn-theme")!;
    btn.dispatchEvent(new w.MouseEvent("click", { bubbles: true }));
    expect(root.getAttribute("data-theme")).toBe("dark");
    expect(btn.getAttribute("aria-label")).toBe("Switch to light mode");
    btn.dispatchEvent(new w.MouseEvent("click", { bubbles: true }));
    expect(root.getAttribute("data-theme")).toBe("light");
  });
});


describe("mindmap in the client", () => {
  const loadDefault = () => load(buildInitialState(g, {}));

  it("is the landing view: project in the centre, one trunk per group, one card per service or target", () => {
    const { w, errors } = loadDefault();
    expect(errors).toEqual([]);
    expect(w.__lscall.getState().viewMode).toBe("mindmap");
    expect(q(w, "svg#canvas").map((e) => e.getAttribute("data-view"))).toEqual(["mindmap"]);
    expect(q(w, ".mmcenter").length).toBe(1);
    expect(q(w, ".mmcenter-t")[0].textContent).toBe("Project");
    const groups = q(w, "g.mmgroup");
    expect(groups.length).toBeGreaterThan(1);
    expect(q(w, "path.mmtrunk").length).toBe(groups.length);
    const cards = q(w, "g.mmleaf").map((e) => e.getAttribute("data-node"));
    expect(cards).toContain("service:frontend");
    expect(q(w, "path.mmbranch").length).toBe(cards.length);
    expect(q(w, "g.ovedge").length).toBe(0); // calls between services are the Overview's job
    expect(w.location.hash).toContain("#lscall=");
    expect(w.document.getElementById("btn-mode-mindmap").getAttribute("aria-pressed")).toBe("true");
    expect((w.document.getElementById("breadcrumb") as HTMLElement).hidden).toBe(true); // top level: no breadcrumb
  });

  it("labels the centre with the --name given at export time, else \"Project\"", () => {
    const named = new JSDOM(renderHtmlReport(g, buildInitialState(g, {}), { projectName: "Online Boutique" }), { runScripts: "dangerously", url: "file:///tmp/g.html" }).window as any;
    expect(q(named, ".mmcenter-t")[0].textContent).toBe("Online Boutique");
    expect(q(loadDefault().w, ".mmcenter-t")[0].textContent).toBe("Project");
  });

  it("puts apps on the right and dependencies on the left of the project", () => {
    const { w } = loadDefault();
    const x = (id: string) => +/translate\(([^,]+),/.exec(q(w, "g.mmleaf").find((e) => e.getAttribute("data-node") === id)!.getAttribute("transform")!)![1];
    expect(x("service:frontend")).toBeGreaterThan(0);
    const dep = q(w, "g.mmleaf").find((e) => !/^service:/.test(e.getAttribute("data-node")!));
    if (dep) expect(x(dep.getAttribute("data-node")!)).toBeLessThan(0);
  });

  it("folds and unfolds a group by clicking its pill", () => {
    const { w } = loadDefault();
    const before = q(w, "g.mmleaf").length;
    const pill = q(w, "g.mmgroup").find((e) => e.getAttribute("data-mmtoggle") === "Apps")!;
    click(w, pill);
    const folded = q(w, "g.mmgroup").find((e) => e.getAttribute("data-mmtoggle") === "Apps")!;
    expect(folded.getAttribute("aria-expanded")).toBe("false");
    expect(q(w, "g.mmleaf").length).toBeLessThan(before);
    click(w, folded);
    expect(q(w, "g.mmleaf").length).toBe(before);
  });

  it("select, double-click into Focus, Esc back to the Mindmap; the Overview tab still works", () => {
    const { w, errors } = loadDefault();
    const card = q(w, "g.mmleaf").find((e) => e.getAttribute("data-node") === "service:frontend")!;
    click(w, card);
    expect(card.classList.contains("selected") || q(w, "g.mmleaf.selected").length === 1).toBe(true);
    card.dispatchEvent(new w.MouseEvent("dblclick", { bubbles: true }));
    expect(w.__lscall.getState().viewMode).toBe("flow");
    expect((w.document.getElementById("breadcrumb") as HTMLElement).hidden).toBe(false);
    expect(q(w, "#breadcrumb .crumb").map((e) => e.textContent)).toEqual(["All services", "frontend"]); // scope first, then the trail from the first focused service
    w.dispatchEvent(new w.KeyboardEvent("keydown", { key: "Escape" }));
    expect(w.__lscall.getState().viewMode).toBe("mindmap");
    click(w, w.document.getElementById("btn-mode-flow"));
    expect(w.__lscall.getState().viewMode).toBe("flow");
    expect(q(w, "g.ovedge").length).toBeGreaterThan(0);
    expect((w.document.getElementById("breadcrumb") as HTMLElement).hidden).toBe(true);
    expect(errors).toEqual([]);
  });

  it("the Focus trail follows real calls: adjacent steps extend it, going back cuts it, a jump elsewhere restarts it", () => {
    const { w } = loadDefault();
    const dbl = (id: string) => q(w, "g.ovnode").find((e) => e.getAttribute("data-node") === id)!.dispatchEvent(new w.MouseEvent("dblclick", { bubbles: true }));
    const trail = () => w.__lscall.getState().breadcrumbs as string[];
    dbl("service:frontend");
    expect(trail()).toEqual(["service:frontend"]);
    const ids = () => q(w, "g.ovnode").map((e) => e.getAttribute("data-node")!);
    const nbr = ids().find((id) => id !== "service:frontend" && /^service:/.test(id))!;
    dbl(nbr);
    expect(trail()).toEqual(["service:frontend", nbr]);
    dbl("service:frontend"); // back to a step already on the trail: cut back, no loop
    expect(trail()).toEqual(["service:frontend"]);
    // 3 hops also show targets that are not direct neighbours; stepping to one starts a new walk instead of extending the trail
    w.__lscall.dispatch({ type: "SET_FOCUS_RADIUS", radius: 3 });
    const far = ids().find((id) => id.startsWith("db:")); // two calls away from the frontend (via cartsvc)
    expect(far).toBeTruthy();
    dbl(far!);
    expect(trail()).toEqual([far]);
  });

  it("hover lights the callers and callees of a card even though no edge is drawn", () => {
    const { w } = loadDefault();
    const card = q(w, "g.mmleaf").find((e) => e.getAttribute("data-node") === "service:frontend")!;
    card.dispatchEvent(new w.MouseEvent("pointerover", { bubbles: true }));
    expect(q(w, "g.mmleaf.hl-self").length).toBe(1);
    expect(q(w, "g.mmleaf.hl-nbr").length).toBeGreaterThan(0);
  });
});
