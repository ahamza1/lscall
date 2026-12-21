import { execFile } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { Command } from "commander";
import { initialMindMapState } from "../core/reducer.js";
import { edgeLayer, layerOfId } from "../core/canonical.js";
import type { CallGraph, DimMode, Layer, MindMapState } from "../core/types.js";
import { DEFAULT_HIDDEN_LAYERS, LAYERS } from "../core/types.js";
import { renderHtmlReport } from "../exporter/html.js";

export interface ExportOptions {
  graph: string;
  out: string;
  focus?: string;
  depth?: string | number;
  dim?: string;
  /** Comma-separated layers to hide; "none" shows everything. Default DEFAULT_HIDDEN_LAYERS. */
  hideLayers?: string;
  /** Alias of hideLayers (spelling used in the Phase 2 spec). */
  /** Comma-separated layers to render dimmed. */
  dimLayers?: string;
  /** Label for the Mindmap's centre pill. Default "Project": the folder name is deliberately not used. */
  name?: string;
}

/** Parse a `--hide-layers`/`--dim-layers` value. `none` (or an empty list) means no layers. */
export function parseLayerList(raw: string, flag: string): Layer[] {
  const parts = String(raw)
    .split(",")
    .map((x) => x.trim().toLowerCase())
    .filter((x) => x.length > 0);
  if (parts.length === 1 && parts[0] === "none") return [];
  const bad = parts.filter((x) => (LAYERS as readonly string[]).indexOf(x) < 0);
  if (bad.length) {
    throw new Error(`${flag}: unknown layer${bad.length > 1 ? "s" : ""} ${bad.map((b) => `"${b}"`).join(", ")}. Valid layers: ${LAYERS.join(", ")} (or "none").`);
  }
  return Array.from(new Set(parts as Layer[])).sort(cmp);
}

/** Resolve the layer flags into the initial hidden/dimmed lists (validated, sorted, disjoint). */
export function resolveLayerOptions(opts: Pick<ExportOptions, "hideLayers" | "dimLayers">): { hiddenLayers: Layer[]; dimmedLayers: Layer[] } {
  const hideRaw = opts.hideLayers;
  const hiddenLayers = hideRaw === undefined ? DEFAULT_HIDDEN_LAYERS.slice().sort(cmp) : parseLayerList(hideRaw, "--hide-layers");
  const dimmedLayers = opts.dimLayers === undefined ? [] : parseLayerList(opts.dimLayers, "--dim-layers");
  const both = dimmedLayers.filter((l) => hiddenLayers.indexOf(l) >= 0);
  if (both.length) {
    const hint = hideRaw === undefined ? ` (${both.join(", ")} ${both.length > 1 ? "are" : "is"} hidden by default; pass --hide-layers none or a list without ${both.length > 1 ? "them" : "it"})` : "";
    throw new Error(`layer${both.length > 1 ? "s" : ""} ${both.join(", ")} cannot be both hidden and dimmed${hint}.`);
  }
  return { hiddenLayers, dimmedLayers };
}

/**
 * Fill missing node/edge `layer` fields in place (schemaVersion 1 graphs predate layers), so the viewer
 * always sees a layer on every node and edge.
 */
export function fillLayers(g: CallGraph): CallGraph {
  for (const id of Object.keys(g.nodesById).sort(cmp)) {
    const n = g.nodesById[id];
    if (n && !n.layer) n.layer = layerOfId(id);
  }
  for (const id of Object.keys(g.edgesById).sort(cmp)) {
    const e = g.edgesById[id];
    if (!e || e.layer) continue;
    const ls = g.nodesById[e.source]?.layer ?? layerOfId(e.source);
    const lt = g.nodesById[e.target]?.layer ?? layerOfId(e.target);
    e.layer = edgeLayer(ls, lt);
  }
  return g;
}

function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function loadGraph(path: string): CallGraph {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    throw new Error(`cannot read graph file ${path}. Run \`lscall scan\` first or pass --graph.`);
  }
  let g: CallGraph;
  try {
    g = JSON.parse(raw) as CallGraph;
  } catch {
    throw new Error(`${path} is not valid JSON.`);
  }
  if (!g || typeof g !== "object" || !g.nodesById || !g.edgesById) throw new Error(`${path} does not look like an lscall graph (missing nodesById/edgesById).`);
  g.outgoingById ??= {};
  g.incomingById ??= {};
  return fillLayers(g);
}

/** Node with no incoming edges and the largest downstream reach; ties broken by id. */
export function defaultRoot(graph: CallGraph): string | null {
  const ids = Object.keys(graph.nodesById).sort(cmp);
  if (!ids.length) return null;
  const noIncoming = ids.filter((id) => !(graph.incomingById[id] && graph.incomingById[id].length));
  const candidates = noIncoming.length ? noIncoming : ids;
  let best: string | null = null;
  let bestReach = -1;
  for (const id of candidates) {
    const seen = new Set<string>([id]);
    const stack = [id];
    while (stack.length) {
      const n = stack.pop()!;
      for (const eid of graph.outgoingById[n] ?? []) {
        const t = graph.edgesById[eid]?.target;
        if (t && !seen.has(t)) {
          seen.add(t);
          stack.push(t);
        }
      }
    }
    if (seen.size > bestReach) {
      bestReach = seen.size;
      best = id;
    }
  }
  return best;
}

function editDistance(a: string, b: string): number {
  const prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let diag = prev[0];
    prev[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = prev[j];
      prev[j] = Math.min(prev[j] + 1, prev[j - 1] + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1));
      diag = tmp;
    }
  }
  return prev[b.length];
}

export function closeMatches(graph: CallGraph, wanted: string, limit = 5): string[] {
  const w = wanted.toLowerCase();
  return Object.keys(graph.nodesById)
    .sort(cmp)
    .map((id) => {
      const l = id.toLowerCase();
      const score = l.includes(w) || w.includes(l) ? 0 : editDistance(l, w) / Math.max(l.length, w.length, 1);
      return { id, score };
    })
    .filter((x) => x.score < 0.6)
    .sort((a, b) => a.score - b.score || cmp(a.id, b.id))
    .slice(0, limit)
    .map((x) => x.id);
}

export function buildInitialState(graph: CallGraph, opts: Pick<ExportOptions, "focus" | "depth" | "dim" | "hideLayers" | "dimLayers">): MindMapState {
  const root = defaultRoot(graph);
  if (root === null) throw new Error("the graph has no nodes; nothing to export.");
  let radius: 1 | 2 | 3 = 2;
  if (opts.depth !== undefined) {
    const d = Number(opts.depth);
    if (!Number.isInteger(d) || d < 1 || d > 3) throw new Error(`--depth must be an integer from 1 to 3 (got "${opts.depth}").`);
    radius = d as 1 | 2 | 3;
  }
  let dim: DimMode = "semantic";
  if (opts.dim !== undefined) {
    if (opts.dim !== "semantic" && opts.dim !== "isolate") throw new Error(`--dim must be "semantic" or "isolate" (got "${opts.dim}").`);
    dim = opts.dim;
  }
  const layers = resolveLayerOptions(opts);
  // First open lands in the project mindmap; --focus lands directly in Focus Mode.
  // Diff graphs keep the node-level view: Diff Focus and blast radius are element-level.
  if (opts.focus === undefined) return initialMindMapState(root, graph.meta.diff ? layers : { ...layers, viewMode: "mindmap" });
  if (!Object.prototype.hasOwnProperty.call(graph.nodesById, opts.focus)) {
    const close = closeMatches(graph, opts.focus);
    throw new Error(
      `--focus "${opts.focus}" is not a node id in the graph.` +
        (close.length ? ` Did you mean:\n  ${close.join("\n  ")}` : " No similar node ids found; inspect nodesById in the graph file."),
    );
  }
  // Rooting at the focus node keeps the pinned root inside the focus neighbourhood.
  return initialMindMapState(opts.focus, { focus: { nodeId: opts.focus, radius, dim }, ...layers });
}

export function runExport(opts: ExportOptions, cwd = process.cwd()): { outPath: string; html: string } {
  const graph = loadGraph(resolve(cwd, opts.graph));
  const state = buildInitialState(graph, opts);
  const html = renderHtmlReport(graph, state, { ...(opts.name !== undefined && opts.name.trim() ? { projectName: opts.name.trim() } : {}) });
  const outPath = resolve(cwd, opts.out);
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, html);
  return { outPath, html };
}

export function launchBrowser(file: string, platform: NodeJS.Platform = process.platform): Promise<void> {
  const url = pathToFileURL(file).href;
  const [cmd, args] =
    platform === "darwin" ? ["open", [url]] : platform === "win32" ? ["cmd", ["/c", "start", "", url]] : ["xdg-open", [url]];
  return new Promise((res, rej) => execFile(cmd, args, (err) => (err ? rej(err) : res())));
}

function addOptions(c: Command): Command {
  return c
    .option("--graph <file>", "input graph JSON", ".lscall/graph.json")
    .option("--out <file>", "output HTML file", ".lscall/graph.html")
    .option("--focus <nodeId>", "start in focus mode on this node (also used as root)")
    .option("--depth <k>", "focus hop radius 1-3 (default 2)")
    .option("--dim <mode>", "focus dimming: semantic | isolate (default semantic)")
    .option("--name <label>", `project name shown in the centre of the Mindmap (default "Project")`)
    .option("--hide-layers <list>", `comma-separated layers to hide initially (${LAYERS.join(", ")}); "none" shows all (default ${DEFAULT_HIDDEN_LAYERS.join(",")})`)
    .option("--dim-layers <list>", "comma-separated layers to show dimmed initially (default none)");
}

function fail(e: unknown): never {
  console.error(`lscall: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
}

export function register(program: Command): void {
  addOptions(program.command("export").description("Write the single-file HTML viewer")).action((opts: ExportOptions) => {
    try {
      const { outPath } = runExport(opts);
      console.log(`lscall: wrote ${outPath}`);
    } catch (e) {
      fail(e);
    }
  });

  addOptions(program.command("open").description("Write the HTML viewer and open it in the default browser (file://)"))
    .option("--no-launch", "write the file and print its path without opening a browser")
    .action(async (opts: ExportOptions & { launch: boolean }) => {
      try {
        const { outPath } = runExport(opts);
        console.log(`lscall: wrote ${outPath}`);
        console.log(pathToFileURL(outPath).href);
        if (opts.launch) {
          try {
            await launchBrowser(outPath);
          } catch (e) {
            console.error(`lscall: could not launch a browser (${e instanceof Error ? e.message : String(e)}); open the path above manually.`);
          }
        }
      } catch (e) {
        fail(e);
      }
    });
}
