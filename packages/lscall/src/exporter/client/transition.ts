/**
 * Layout-agnostic focus transition for the SVG viewer (FLIP style).
 *
 * The renderer rebuilds the whole scene on every structural change, so the transition works on
 * identities only: before a render the old scene is parked in ghost layers; after it, every element
 * is matched by `data-node` / `data-edge`:
 *   - survivors (node or edge in both scenes) glide from their old geometry to the new one,
 *   - leavers (old only) stay where they were and fade out while the camera moves away,
 *   - arrivals (new only) grow out of an already-visible neighbour and fade in,
 *   - unnamed decoration (group headings, bucket links) cross-fades.
 * Edges are re-drawn every frame from their animated endpoints, so they stay attached to the
 * moving cards whatever the old and new constellations look like.
 */
import type { Box } from "./layout.js";

/** Drawn geometry of one edge: its endpoints and the curve style used to join them. */
export interface EdgeGeo {
  s: string;
  t: string;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  /** true: left-to-right S-curve; "back": right-to-left S-curve (target in an earlier column); false: same column, bulges right */
  fwd: boolean | "back";
  minDx: number;
}

export interface View {
  tx: number;
  ty: number;
  k: number;
}

export interface Scene {
  boxes: Record<string, Box>;
  /** the focused card, preferred as the place new neighbours unfold from */
  focal?: string | null;
  edges: Map<string, EdgeGeo>;
  view: View;
}

/** The cubic used by both renderers; the transition redraws edges with it every frame. */
export function edgePath(x1: number, y1: number, x2: number, y2: number, fwd: boolean | "back", minDx: number): string {
  const dx = Math.max(minDx, Math.abs(x2 - x1) / 2);
  const c1 = fwd === "back" ? x1 - dx : x1 + dx;
  const c2 = fwd === true ? x2 - dx : x2 + dx;
  return "M" + x1 + " " + y1 + " C" + c1 + " " + y1 + " " + c2 + " " + y2 + " " + x2 + " " + y2;
}

const DURATION = 720;
const ease = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
/** progress of a sub-phase [a, b] of the whole transition, eased */
const phase = (p: number, a: number, b: number) => ease(Math.max(0, Math.min(1, (p - a) / (b - a))));
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;

/** True when the page may animate (browser with motion allowed). jsdom / reduced motion: no. */
export function motionAllowed(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function" || typeof requestAnimationFrame !== "function") return false;
  return !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

export interface TransitionHost {
  vp: SVGGElement;
  layers: SVGGElement[]; // [edges, nodes] in paint order
  size(): { w: number; h: number };
  setView(v: View): void;
}

export interface Transition {
  /** Park the current scene in ghost layers (call right before re-rendering). */
  capture(from: Scene): void;
  /** Animate from the captured scene to the freshly rendered one. */
  play(to: Scene): void;
  /** Jump to the end state immediately (user grabbed the canvas, or a new transition starts). */
  finish(): void;
  readonly running: boolean;
}

interface Mover {
  el: Element;
  from: Box;
  to: Box;
  /** entering: scale from 0.6 and fade from 0 to its resting opacity */
  enter: boolean;
  /** entering cards unfold out of this (moving) neighbour: positions are relative to it */
  anchor: string | null;
  rest: number;
}
interface EdgeMover {
  el: Element;
  geo: EdgeGeo;
  path: Element[];
  labels: { el: Element; x: number; y: number }[];
  hops: { el: Element; base: string }[];
  /** endpoint offsets (from the card origin) at the start, when the edge was already drawn */
  o0: [number, number, number, number] | null;
  enter: boolean;
  rest: number;
}

export function createTransition(host: TransitionHost): Transition {
  const ns = "http://www.w3.org/2000/svg";
  const ghosts = host.layers.map((layer) => {
    const g = document.createElementNS(ns, "g");
    g.setAttribute("class", "ghosts");
    g.setAttribute("aria-hidden", "true");
    host.vp.insertBefore(g, host.layers[0]);
    return g;
  });
  let from: Scene | null = null;
  let raf = 0;
  let step: ((now: number) => void) | null = null;
  let done: (() => void) | null = null;

  function clearGhosts(): void {
    for (const g of ghosts) while (g.firstChild) g.removeChild(g.firstChild);
  }

  function finish(): void {
    if (!step) return;
    cancelAnimationFrame(raf);
    step(Infinity);
  }

  function capture(scene: Scene): void {
    finish();
    clearGhosts();
    from = { boxes: { ...scene.boxes }, edges: new Map(scene.edges), view: { ...scene.view } };
    host.layers.forEach((layer, i) => {
      while (layer.firstChild) ghosts[i].appendChild(layer.firstChild);
    });
  }

  function play(to: Scene): void {
    const src = from;
    from = null;
    if (!src) return;
    // Leavers keep their old place and fade; ghosts of survivors are dropped (the new element takes over).
    const leaving: { el: HTMLElement | SVGElement; rest: number }[] = [];
    for (const g of ghosts) {
      for (const el of Array.from(g.children) as SVGElement[]) {
        const nid = el.getAttribute("data-node");
        const eid = el.getAttribute("data-edge");
        const stays = (nid !== null && to.boxes[nid]) || (eid !== null && to.edges.has(eid));
        if (stays) {
          g.removeChild(el);
          continue;
        }
        for (const a of ["data-node", "data-edge", "data-bucket", "data-chip", "tabindex", "role"]) el.removeAttribute(a);
        for (const d of Array.from(el.querySelectorAll("[data-chip],[data-toggle],[tabindex]"))) {
          d.removeAttribute("data-chip");
          d.removeAttribute("data-toggle");
          d.removeAttribute("tabindex");
        }
        leaving.push({ el, rest: parseFloat(getComputedStyle(el).opacity) || 1 });
      }
    }

    // Where an arriving card emerges: an already-visible neighbour (the focus first), else its own place.
    const anchorOf = (id: string): string | null => {
      let best: string | null = null;
      for (const g of to.edges.values()) {
        const other = g.s === id ? g.t : g.t === id ? g.s : null;
        if (!other || !src.boxes[other] || !to.boxes[other]) continue;
        if (other === to.focal) return other;
        best = best ?? other;
      }
      return best;
    };
    const movers: Mover[] = [];
    const fades: { el: HTMLElement | SVGElement; rest: number }[] = [];
    const nodeLayer = host.layers[host.layers.length - 1];
    for (const el of Array.from(nodeLayer.children) as SVGElement[]) {
      const id = el.getAttribute("data-node");
      const box = id !== null ? to.boxes[id] : undefined;
      if (id === null || !box) {
        fades.push({ el, rest: parseFloat(getComputedStyle(el).opacity) || 1 });
        continue;
      }
      const old = src.boxes[id];
      if (old) movers.push({ el, from: old, to: box, enter: false, anchor: null, rest: 1 });
      else {
        const a = anchorOf(id);
        const ab = a ? to.boxes[a] : null;
        // relative to the anchor: start centred on it, end at the final offset
        const from = ab ? { x: (ab.w - box.w) / 2, y: (ab.h - box.h) / 2, w: box.w, h: box.h } : box;
        const rel = ab ? { x: box.x - ab.x, y: box.y - ab.y, w: box.w, h: box.h } : box;
        movers.push({ el, from, to: rel, enter: true, anchor: a, rest: parseFloat(getComputedStyle(el).opacity) || 1 });
      }
    }
    const edgeMovers: EdgeMover[] = [];
    for (const layer of host.layers.slice(0, -1)) {
      for (const el of Array.from(layer.children) as SVGElement[]) {
        const id = el.getAttribute("data-edge");
        const geo = id !== null ? to.edges.get(id) : undefined;
        if (id === null || !geo) {
          fades.push({ el, rest: parseFloat(getComputedStyle(el).opacity) || 1 });
          continue;
        }
        const was = src.edges.get(id);
        const sb = src.boxes[geo.s];
        const tb = src.boxes[geo.t];
        const o0: EdgeMover["o0"] = was && sb && tb ? [was.x1 - sb.x, was.y1 - sb.y, was.x2 - tb.x, was.y2 - tb.y] : null;
        edgeMovers.push({
          el,
          geo,
          path: Array.from(el.querySelectorAll("path")),
          labels: Array.from(el.querySelectorAll("text.elabel")).map((t) => ({ el: t, x: +(t.getAttribute("x") || 0), y: +(t.getAttribute("y") || 0) })),
          hops: Array.from(el.querySelectorAll("g.hop")).map((t) => ({ el: t, base: t.getAttribute("transform") || "" })),
          o0,
          enter: !was,
          rest: parseFloat(getComputedStyle(el).opacity) || 1,
        });
      }
    }

    // Camera: interpolate the world point under the screen centre and the zoom (log space), not tx/ty,
    // so the view travels in a straight line instead of swinging around the origin.
    const s = host.size();
    const c0 = { x: (s.w / 2 - src.view.tx) / src.view.k, y: (s.h / 2 - src.view.ty) / src.view.k };
    const c1 = { x: (s.w / 2 - to.view.tx) / to.view.k, y: (s.h / 2 - to.view.ty) / to.view.k };
    const lk0 = Math.log(src.view.k);
    const lk1 = Math.log(to.view.k);

    const cur: Record<string, Box> = {};
    const moverId = new Map<Mover, string>();
    for (const m of movers) moverId.set(m, m.el.getAttribute("data-node")!);
    movers.sort((a, b) => +a.enter - +b.enter); // anchors (survivors) are placed before what unfolds from them

    const t0 = performance.now();
    const frame = (now: number) => {
      const p = now === Infinity ? 1 : Math.min(1, (now - t0) / DURATION);
      const move = phase(p, 0, 1);
      const out = phase(p, 0, 0.45);
      const grow = phase(p, 0.15, 0.85); // arriving cards
      const inn = phase(p, 0.4, 1); // arriving edges and decoration, once the cards are mostly in place

      const k = Math.exp(lerp(lk0, lk1, move));
      const cx = lerp(c0.x, c1.x, move);
      const cy = lerp(c0.y, c1.y, move);
      host.setView(p >= 1 ? to.view : { k, tx: s.w / 2 - cx * k, ty: s.h / 2 - cy * k });

      for (const l of leaving) (l.el as SVGElement).style.opacity = String(l.rest * (1 - out));
      for (const f of fades) f.el.style.opacity = String(f.rest * inn);
      for (const m of movers) {
        const o = m.anchor ? cur[m.anchor] : null;
        const b = { x: (o ? o.x : 0) + lerp(m.from.x, m.to.x, move), y: (o ? o.y : 0) + lerp(m.from.y, m.to.y, move), w: m.to.w, h: m.to.h };
        cur[moverId.get(m)!] = b;
        if (m.enter) {
          const sc = lerp(0.6, 1, grow);
          m.el.setAttribute("transform", "translate(" + (b.x + (b.w * (1 - sc)) / 2) + "," + (b.y + (b.h * (1 - sc)) / 2) + ") scale(" + sc + ")");
          (m.el as SVGElement).style.opacity = String(m.rest * grow);
        } else m.el.setAttribute("transform", "translate(" + b.x + "," + b.y + ")");
      }
      for (const e of edgeMovers) {
        const g = e.geo;
        const nsb = to.boxes[g.s];
        const ntb = to.boxes[g.t];
        if (!nsb || !ntb) continue;
        const sb = cur[g.s] || nsb;
        const tb = cur[g.t] || ntb;
        // endpoint = animated card origin + anchor offset (blended from the old anchor when the edge was drawn before)
        const off = [g.x1 - nsb.x, g.y1 - nsb.y, g.x2 - ntb.x, g.y2 - ntb.y];
        const o = e.o0 ? off.map((v, i) => lerp(e.o0![i], v, move)) : off;
        const x1 = sb.x + o[0];
        const y1 = sb.y + o[1];
        const x2 = tb.x + o[2];
        const y2 = tb.y + o[3];
        const d = edgePath(x1, y1, x2, y2, g.fwd, g.minDx);
        for (const path of e.path) path.setAttribute("d", d);
        const dx = (x1 - g.x1 + x2 - g.x2) / 2;
        const dy = (y1 - g.y1 + y2 - g.y2) / 2;
        for (const l of e.labels) {
          l.el.setAttribute("x", String(l.x + dx));
          l.el.setAttribute("y", String(l.y + dy));
        }
        for (const hp of e.hops) hp.el.setAttribute("transform", "translate(" + dx + "," + dy + ") " + hp.base);
        if (e.enter) (e.el as SVGElement).style.opacity = String(e.rest * inn);
      }

      if (p >= 1) {
        done!();
        return;
      }
      raf = requestAnimationFrame(frame);
    };
    done = () => {
      clearGhosts();
      for (const f of fades) f.el.style.opacity = "";
      for (const m of movers) (m.el as SVGElement).style.opacity = "";
      for (const e of edgeMovers) (e.el as SVGElement).style.opacity = "";
      host.vp.classList.remove("animating");
      step = null;
      done = null;
    };
    step = frame;
    host.vp.classList.add("animating");
    frame(t0);
  }

  return {
    capture,
    play,
    finish,
    get running() {
      return step !== null;
    },
  };
}
