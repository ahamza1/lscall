import { dirname, join, sep } from "node:path";
import type { SourceFile } from "ts-morph";
import { edgeId, httpId } from "../core/canonical.js";
import type { CallEdge, CallNode } from "../core/types.js";
import type { ExtractContext, ExtractResult, Extractor, Unresolved } from "./types.js";
import { Node, SyntaxKind, locOf, serviceNode, tsFiles } from "./ts-shared.js";

/**
 * Next.js file-system routes, emitted exactly like Express routes in ts-http: a `route` node owned by the
 * Next.js app's service plus an edge `http:... --http_call--> service:<owner>`, so client `fetch("/api/x")`
 * calls stitch to them and calls made from the handler hang off the same service.
 *
 * - App router: `[src/]app/**​/route.(ts|js|tsx|jsx|mjs|cjs)` exporting `GET`/`POST`/... as a function, a
 *   const, or `export { h as GET }`. One route per exported method, located at the export.
 * - Pages router: `[src/]pages/api/**` files with a default export. Methods come from `req.method === "X"` /
 *   `!==` comparisons and `switch (req.method) { case "X": }` in the file; none found => method ANY.
 * - Segments: `[id]` -> `{id}`, `[...slug]` -> `{slug}`, `[[...slug]]` -> `{slug}` AND the bare parent path
 *   (optional catch-all also matches it), `(group)` and `@slot` dropped, `index` dropped (pages router).
 *   Files under `_private` folders / `_app`-style files and intercepting routes `(.)x` are not routes.
 * - A Next.js app root is a directory holding `next.config.*`, or whose package.json depends on `next`.
 * Not modelled: `basePath`/i18n from next.config (ids stay app-relative, as same-app fetches use them),
 * middleware rewrites, and server actions (`"use server"`): they are invoked through an opaque action id
 * on the page URL, so there is no stable http id a client call could stitch to.
 */
const ROUTE_FILE = /^route\.(?:[cm]?[jt]s|[jt]sx)$/;
const PAGE_FILE = /\.(?:[cm]?[jt]s|[jt]sx)$/;
const APP_METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]);

function hasNextDep(text: string): boolean {
  try {
    const pj = JSON.parse(text);
    return ["dependencies", "devDependencies", "peerDependencies"].some((k) => pj?.[k] && typeof pj[k] === "object" && "next" in pj[k]);
  } catch {
    return false;
  }
}

/** Route segments (already mapped to path pieces) or null when the file is not routable. */
function mapSegments(segs: string[]): { path: string[]; optionalCatchAll: boolean } | null {
  const out: string[] = [];
  let optionalCatchAll = false;
  for (const s of segs) {
    if (/^\(\.{1,3}\)/.test(s) || /^\(\.\.\)/.test(s)) return null; // intercepting route
    if (s.startsWith("_")) return null; // private folder / _app, _document
    if (/^\(.*\)$/.test(s) || s.startsWith("@")) continue; // route group / parallel slot
    let m: RegExpExecArray | null;
    if ((m = /^\[\[\.\.\.(\w+)\]\]$/.exec(s))) {
      out.push(`{${m[1]}}`);
      optionalCatchAll = true;
    } else if ((m = /^\[\.\.\.(\w+)\]$/.exec(s)) || (m = /^\[(\w+)\]$/.exec(s))) out.push(`{${m[1]}}`);
    else out.push(s);
  }
  return { path: out, optionalCatchAll };
}

/** Exported HTTP-method handlers of an app-router route file. */
function appMethods(sf: SourceFile): { method: string; at: Node }[] {
  const out: { method: string; at: Node }[] = [];
  for (const f of sf.getFunctions()) {
    const n = f.getName();
    if (n && APP_METHODS.has(n) && f.isExported()) out.push({ method: n, at: f.getNameNode() ?? f });
  }
  for (const vs of sf.getVariableStatements()) {
    if (!vs.isExported()) continue;
    for (const d of vs.getDeclarations()) if (APP_METHODS.has(d.getName())) out.push({ method: d.getName(), at: d.getNameNode() });
  }
  // `export { h as GET }` and re-exports `export { GET } from "./handlers"` (the names are still the methods)
  for (const ed of sf.getExportDeclarations()) {
    for (const spec of ed.getNamedExports()) {
      const exported = spec.getAliasNode()?.getText() ?? spec.getName();
      if (APP_METHODS.has(exported)) out.push({ method: exported, at: spec });
    }
  }
  return out;
}

/** Methods a pages-router API handler checks for (`req.method === "POST"`, `switch (req.method)`), sorted. */
function pagesMethods(sf: SourceFile): string[] {
  const found = new Set<string>();
  const isMethodRef = (n: Node) => Node.isPropertyAccessExpression(n) && n.getName() === "method";
  const lit = (n: Node) => (Node.isStringLiteral(n) || Node.isNoSubstitutionTemplateLiteral(n) ? n.getLiteralText().toUpperCase() : undefined);
  for (const b of sf.getDescendantsOfKind(SyntaxKind.BinaryExpression)) {
    const k = b.getOperatorToken().getKind();
    if (k !== SyntaxKind.EqualsEqualsEqualsToken && k !== SyntaxKind.EqualsEqualsToken && k !== SyntaxKind.ExclamationEqualsEqualsToken && k !== SyntaxKind.ExclamationEqualsToken) continue;
    const [l, r] = [b.getLeft(), b.getRight()];
    const v = isMethodRef(l) ? lit(r) : isMethodRef(r) ? lit(l) : undefined;
    if (v && APP_METHODS.has(v)) found.add(v);
  }
  for (const sw of sf.getDescendantsOfKind(SyntaxKind.SwitchStatement)) {
    if (!isMethodRef(sw.getExpression())) continue;
    for (const c of sw.getCaseBlock().getClauses()) {
      if (!Node.isCaseClause(c)) continue;
      const v = lit(c.getExpression());
      if (v && APP_METHODS.has(v)) found.add(v);
    }
  }
  // ["GET", "POST"].includes(req.method)
  for (const call of sf.getDescendantsOfKind(SyntaxKind.CallExpression)) {
    const callee = call.getExpression();
    const arg = call.getArguments()[0];
    if (!Node.isPropertyAccessExpression(callee) || callee.getName() !== "includes" || !arg || !isMethodRef(arg)) continue;
    const arr = callee.getExpression();
    if (!Node.isArrayLiteralExpression(arr)) continue;
    for (const e of arr.getElements()) {
      const v = lit(e);
      if (v && APP_METHODS.has(v)) found.add(v);
    }
  }
  return [...found].sort();
}

export const tsNextjsExtractor: Extractor = {
  name: "ts-nextjs",
  extract(ctx: ExtractContext): ExtractResult {
    const nodes: CallNode[] = [];
    const edges: CallEdge[] = [];
    const unresolved: Unresolved[] = [];
    const fileSet = new Set(ctx.files);
    const rootCache = new Map<string, boolean>();

    /** Is `dir` a Next.js app root? */
    const isNextRoot = (dir: string): boolean => {
      let v = rootCache.get(dir);
      if (v !== undefined) return v;
      v = ["next.config.js", "next.config.mjs", "next.config.cjs", "next.config.ts", "next.config.mts"].some((f) => fileSet.has(join(dir, f)));
      const pj = join(dir, "package.json");
      if (!v && fileSet.has(pj)) {
        try {
          v = hasNextDep(ctx.readText(pj));
        } catch {
          v = false;
        }
      }
      rootCache.set(dir, v);
      return v;
    };

    /** Nearest package.json above `file` depends on next. */
    const nearestPkgIsNext = (file: string): boolean => {
      for (let d = dirname(file); ; d = dirname(d)) {
        const pj = join(d, "package.json");
        if (fileSet.has(pj)) {
          try {
            return hasNextDep(ctx.readText(pj));
          } catch {
            return false;
          }
        }
        if (dirname(d) === d || !ctx.roots.some((r) => (d + sep).startsWith(r + sep))) return false;
      }
    };

    let scanned = 0;
    for (const sf of tsFiles(ctx)) {
      const file = sf.getFilePath();
      const parts = file.split("/");
      const base = parts[parts.length - 1];
      // find the router directory: <root>/[src/]app/... or <root>/[src/]pages/api/...
      let routed: { kind: "app" | "pages"; segs: string[] } | undefined;
      for (let i = 1; i < parts.length - 1 && !routed; i++) {
        const seg = parts[i];
        const isApp = seg === "app" && ROUTE_FILE.test(base);
        const isPages = seg === "pages" && parts[i + 1] === "api" && PAGE_FILE.test(base);
        if (!isApp && !isPages) continue;
        let rootDir = parts.slice(0, i).join("/");
        if (parts[i - 1] === "src") rootDir = parts.slice(0, i - 1).join("/");
        if (!(isNextRoot(rootDir) || isNextRoot(parts.slice(0, i).join("/")) || nearestPkgIsNext(file))) continue;
        routed = isApp ? { kind: "app", segs: parts.slice(i + 1, -1) } : { kind: "pages", segs: parts.slice(i + 1, -1).concat(base.replace(PAGE_FILE, "")) };
      }
      if (!routed) continue;
      scanned++;
      if (routed.kind === "pages" && routed.segs[routed.segs.length - 1] === "index") routed.segs.pop();
      const mapped = mapSegments(routed.segs);
      if (!mapped) continue;
      const paths = ["/" + mapped.path.join("/")];
      if (mapped.optionalCatchAll && /^\{\w+\}$/.test(mapped.path[mapped.path.length - 1] ?? "")) paths.push("/" + mapped.path.slice(0, -1).join("/"));

      let handlers: { method: string; at: Node }[];
      if (routed.kind === "app") {
        handlers = appMethods(sf);
        if (!handlers.length) {
          unresolved.push({ file: ctx.relPath(file), line: 1, reason: "Next.js route file exports no HTTP method handler (GET/POST/...)" });
          continue;
        }
      } else {
        const dflt = sf.getExportAssignments().find((e) => !e.isExportEquals()) ?? sf.getFunctions().find((f) => f.isDefaultExport()) ?? sf.getClasses().find((c) => c.isDefaultExport());
        if (!dflt) continue; // helper module inside pages/api: not an endpoint
        const ms = pagesMethods(sf);
        handlers = (ms.length ? ms : ["ANY"]).map((method) => ({ method, at: dflt }));
      }

      const service = ctx.serviceOf(file);
      for (const h of handlers) {
        const loc = locOf(ctx, h.at);
        for (const p of paths) {
          const id = httpId(h.method, p);
          nodes.push({ id, kind: "route", label: `${h.method} ${id.split(":").slice(2).join(":")}`, service, confidence: "exact", locations: [loc], meta: { method: h.method } });
          nodes.push(serviceNode(service, loc));
          edges.push({ id: edgeId(id, "http_call", `service:${service}`), source: id, target: `service:${service}`, kind: "http_call", confidence: "exact", locations: [loc] });
        }
      }
    }
    return { nodes, edges, filesScanned: scanned, unresolved };
  },
};
