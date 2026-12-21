import type { CallGraph, DiffMeta, DiffStatus, MindMapState } from "../core/types.js";
import { CLIENT_RUNTIME_JS } from "./client-runtime.js";
import { escapeHtml, renderShell } from "./template.js";

function sortKeys(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v && typeof v === "object") {
    const o: Record<string, unknown> = {};
    for (const k of Object.keys(v as object).sort()) {
      const x = (v as Record<string, unknown>)[k];
      if (x !== undefined) o[k] = sortKeys(x);
    }
    return o;
  }
  return v;
}

/** JSON safe to embed inside <script type="application/json">: still valid JSON after escaping. */
export function embedJson(value: unknown): string {
  return JSON.stringify(sortKeys(value))
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

export interface HtmlReportOptions {
  /** Diff graphs only: start with Diff Focus on (only changed + blast-radius elements shown). */
  diffFocus?: boolean;
  /** Label for the Mindmap's centre pill (the viewer falls back to "Project"). Viewer-only: never written to graph.json. */
  projectName?: string;
}

const MAX_BANNER_IDS = 8;

function idList(ids: string[]): string {
  if (!ids.length) return '<span class="dlbl">none</span>';
  const shown = ids.slice(0, MAX_BANNER_IDS).map((id) => `<code>${escapeHtml(id)}</code>`);
  if (ids.length > MAX_BANNER_IDS) shown.push(`<span class="dlbl" title="${escapeHtml(ids.slice(MAX_BANNER_IDS).join(", "))}">+${ids.length - MAX_BANNER_IDS} more</span>`);
  return shown.join(" ");
}

/** Compact diff summary banner (static HTML; every interpolated value is escaped). */
export function renderDiffBanner(d: DiffMeta): string {
  const s = d.summary;
  const stat = (cls: string, sign: string, n: number, word: string) => `<span class="dstat diff-${cls}" title="${n} ${word}">${sign}${n}</span>`;
  const counts = (c: Record<DiffStatus, number>) =>
    `${stat("added", "+", c.added, "added")} ${stat("removed", "\u2212", c.removed, "removed")} ${stat("modified", "~", c.modified, "modified")}`;
  return (
    `<div id="diff-banner" role="region" aria-label="Diff summary">` +
    `<span class="dtitle">Diff</span>` +
    `<span class="dgrp"><span class="dlbl">edges</span> ${counts(s.edges)}</span>` +
    `<span class="dgrp"><span class="dlbl">nodes</span> ${counts(s.nodes)}</span>` +
    `<span class="dgrp" id="diff-new-deps"><span class="dlbl">new SaaS/cloud deps (${s.newExternalDependencies.length})</span> ${idList(s.newExternalDependencies)}</span>` +
    `<span class="dgrp" id="diff-new-dynamic"><span class="dlbl">new dynamic edges (${s.newDynamicEdges.length})</span> ${idList(s.newDynamicEdges)}</span>` +
    `<span class="dgrp dlbl">blast radius ${d.radius} &middot; base ${escapeHtml(String(d.baseDigest).slice(0, 12))} &rarr; head ${escapeHtml(String(d.headDigest).slice(0, 12))}</span>` +
    `</div>\n`
  );
}

/** Pure: same inputs always yield byte-identical output. */
export function renderHtmlReport(graph: CallGraph, initialState: MindMapState, opts: HtmlReportOptions = {}): string {
  const m = graph.meta;
  const diff = m.diff;
  // Visible: what a reader needs. The digest/schema/tool version are for comparing snapshots: tooltip only.
  // generatedAt is deterministic (SOURCE_DATE_EPOCH or the scanned HEAD commit time); the Unix-epoch
  // placeholder used when neither exists is not a real date, so it is not shown.
  const when = m.generatedAt && !/^1970-01-01T00:00:00(\.000)?Z$/.test(m.generatedAt) ? m.generatedAt : "";
  const asOf = when ? when.replace("T", " ").replace(/:\d\d(\.\d+)?(Z|[+-]\d\d:\d\d)$/, (_x, _ms, tz) => (tz === "Z" ? " UTC" : " " + tz)) : "";
  const metaLine =
    `${m.coverage.filesScanned} files scanned \u00b7 ${m.coverage.unresolvedCount} unresolved` +
    (m.commitSha ? ` \u00b7 commit ${String(m.commitSha).slice(0, 7)}` : "") +
    (asOf ? ` \u00b7 as of ${asOf}` : "");
  const metaDetail =
    metaLine +
    `\nsnapshot digest ${m.contentDigest}\nschema ${m.schemaVersion} \u00b7 lscall ${m.toolVersion}` +
    (m.commitSha ? `\ncommit ${m.commitSha}` : "") +
    (when ? "" : "\nno commit time or SOURCE_DATE_EPOCH available");
  return renderShell({
    title: diff ? "lscall diff" : "lscall call graph",
    metaLine,
    metaDetail,
    dataJson: embedJson({ graph, state: initialState, ...(diff && opts.diffFocus ? { diffFocus: true } : {}), ...(opts.projectName ? { projectName: opts.projectName } : {}) }),
    scriptJs: CLIENT_RUNTIME_JS,
    diffBannerHtml: diff ? renderDiffBanner(diff) : undefined,
  });
}

export { escapeHtml };
