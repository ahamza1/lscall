import { edgeId, httpId, normalizeMethod, normalizePath, normalizeRouteTemplate } from "../core/canonical.js";
import type { CallEdge, CallNode, Confidence } from "../core/types.js";
import type { ExtractContext, ExtractResult, Extractor, Unresolved } from "./types.js";
import { Node, SyntaxKind, evidenceOf, locOf, nodesOfKind, resolveString, serviceNode, ts, tsFiles, type Resolved } from "./ts-shared.js";
import { nestRouting } from "./ts-nest-http.js";
import { getOrigins, unwrapRaw } from "./ts-routers.js";

/**
 * Conventions
 * - Client calls: edge `service:<serviceOf(file)> --http_call--> http:METHOD:/path` (route node
 *   with service "unknown" and no locations; the stitcher merges it with the definition).
 * - Unresolvable URL: edge to the shared sink node `http:ANY:<dynamic>` (kind route, confidence
 *   dynamic) with `ambiguityReason`; also reported in `unresolved`. Unknown base URL prefixes
 *   (e.g. a function parameter) are dropped and the edge is `inferred`.
 * - Clients: `fetch`, axios, ky and got, including instances (`axios.create`, `ky.create`, `got.extend`) reached
 *   through imports, class fields or typed parameters. An instance's unknown base URL makes the call inferred.
 *   Request options that are not statically known leave the method open: `ANY`, inferred.
 * - Server routes (Express/Fastify/Hono/Koa/Nest): `route` node owned by the service plus an edge
 *   `http:... --http_call--> service:<owner>`, so downstream calls made by the service connect
 *   after the route. Router detection and mount prefixes live in ts-routers.ts; a route path or mount prefix
 *   that is only partly resolvable is `inferred` with a reason, a wholly unresolvable path is only reported. NestJS: ts-nest-http.ts.
 */
export const DYNAMIC_HTTP_ID = "http:ANY:<dynamic>";

const HTTP_METHODS = new Set(["get", "post", "put", "patch", "delete", "head", "options"]);

interface Target {
  path: string | null; // null => dynamic
  confidence: Confidence;
  reasons: string[];
}

/** Turn a resolved URL/path string into a normalized path + confidence. */
function toTarget(r: Resolved, exprText: string, server = false): Target {
  let text = r.text;
  const reasons = [...r.notes, ...r.problems];
  // drop unresolvable leading placeholders (unknown base URL)
  let dropped = false;
  while (/^\$\{[^}]*\}/.test(text)) {
    text = text.replace(/^\$\{[^}]*\}/, "");
    dropped = true;
  }
  const bare = text.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]*/i, "");
  // only a query is known (`${uri}&page=2`): the path itself is unresolved
  if (!text || (dropped && /^[?&#]/.test(text)) || (/^\$\{/.test(bare) && !bare.includes("/"))) {
    return { path: null, confidence: "dynamic", reasons: [`URL is not statically resolvable: ${exprText.slice(0, 80)}`, ...reasons] };
  }
  if (dropped) reasons.push("unresolved base URL prefix ignored");
  let template = server ? routeTemplate(text) : text;
  const optional = server && template.includes("?"); // Express: `/ab?cd` matches /acd and /abcd
  if (optional) {
    reasons.push(`the route path is a pattern with optional parts: ${text.slice(0, 60)}`);
    template = template.replace(/\?/g, "");
  }
  const path = normalizePath(template);
  const params = [...path.matchAll(/\{(\w+)\}/g)].map((m) => m[1]);
  const pathParamsAmbiguous = !server && params.length > 0;
  if (pathParamsAmbiguous) reasons.push(`path parameter(s) templated: ${params.join(", ")}`);
  const exact = r.notes.length === 0 && r.problems.length === 0 && !pathParamsAmbiguous && !dropped && !optional;
  // placeholders for path params are already described above
  const kept = reasons.filter((x) => server || !(params.length > 0 && /is not a resolvable const|unsupported expression|cannot resolve/.test(x)));
  return { path, confidence: exact ? "exact" : "inferred", reasons: exact ? [] : kept };
}

/**
 * Express/Hono/Koa path syntax -> `{name}` templates: `:id(\\d+)`, `:id{[0-9]+}`, `:from-:to`, `*`, `*splat`.
 * `::` and `\\:` are literal colons.
 */
function routeTemplate(path: string): string {
  return normalizeRouteTemplate(path.replace(/(?<![:\\]):([A-Za-z_]\w*)(?:\((?:[^()]|\([^)]*\))*\)|\{(?:[^{}]|\{[^}]*\})*\})?[?+*]?/g, "{$1}"));
}

/** Axios shorthand method -> HTTP method, plus the index of its config argument. */
function axiosShorthand(name: string): { method: string; cfgIdx: number } | undefined {
  const form = /^(post|put|patch)Form$/.exec(name);
  if (form) return { method: normalizeMethod(form[1]), cfgIdx: 2 };
  if (!HTTP_METHODS.has(name)) return undefined;
  return { method: normalizeMethod(name), cfgIdx: name === "get" || name === "delete" || name === "head" || name === "options" ? 1 : 2 };
}

function methodOf(ctx: ExtractContext, expr: Node | undefined, dflt: string): { method: string; reasons: string[] } {
  if (!expr) return { method: dflt, reasons: [] };
  const r = resolveString(ctx, expr);
  if (r.problems.length) return { method: "ANY", reasons: [`HTTP method not statically resolvable: ${expr.getText().slice(0, 40)}`] };
  return { method: normalizeMethod(r.text), reasons: r.notes };
}

const CALL_NAMES = new Set([...HTTP_METHODS, "all", "del", "route", "on", "openapi", "fetch", "request", "postForm", "putForm", "patchForm", "stream", "paginate", "each"]);

/** Cheap test on the compiler node: only these call shapes are looked at below. */
function mayBeHttp(n: ts.Node, hasClients: boolean): boolean {
  if (!ts.isCallExpression(n) || !n.arguments.length) return false;
  const c = unwrapRaw(n.expression);
  if (ts.isIdentifier(c)) return hasClients || c.text === "fetch" || c.text === "axios";
  return ts.isPropertyAccessExpression(c) ? CALL_NAMES.has(c.name.text) : ts.isElementAccessExpression(c);
}

export const tsHttpExtractor: Extractor = {
  name: "ts-http",
  extract(ctx: ExtractContext): ExtractResult {
    const nodes: CallNode[] = [];
    const edges: CallEdge[] = [];
    const unresolved: Unresolved[] = [];
    const files = tsFiles(ctx);
    const origins = getOrigins(ctx);
    const nest = nestRouting(ctx, origins);
    const hasClients = files.some((sf) => /\baxios\b|["'](?:npm:)?(?:ky|ky-universal|got)["']/.test(sf.getFullText()));

    /** Method set by a request's options; options that are not statically known leave it open. */
    const requestMethod = (options: Node | undefined): { method: string; reasons: string[] } => {
      const open = { method: "ANY", reasons: [`HTTP method not statically resolvable: ${options?.getText().replace(/\s+/g, " ").slice(0, 40)}`] };
      const all = origins.settings(options, "method").map((s) => {
        if (s.unknown) return open;
        const m = methodOf(ctx, s.node, "GET");
        return s.note ? { method: m.method, reasons: [...m.reasons, s.note] } : m;
      });
      return all.every((m) => m.method === all[0].method) ? { method: all[0].method, reasons: [...new Set(all.flatMap((m) => m.reasons))] } : open;
    };

    /** Client behind `x(...)` (name ""), `x.get(...)`, got's `x.stream(...)` / `x.stream.get(...)` / `x.paginate.all(...)`. */
    const clientCall = (callee: Node) => {
      if (!hasClients) return undefined;
      let name = "";
      let recv = callee;
      if (Node.isPropertyAccessExpression(callee)) {
        name = callee.getName();
        if (!HTTP_METHODS.has(name) && !/^(request|(post|put|patch)Form|stream|paginate|all|each)$/.test(name)) return undefined;
        recv = callee.getExpression();
      } else if (!Node.isIdentifier(callee)) return undefined;
      const got = Node.isPropertyAccessExpression(recv) && /^(stream|paginate)$/.test(recv.getName()) ? recv.getExpression() : undefined;
      const client = origins.client(recv) ?? (got && origins.client(got));
      if (!client) return undefined;
      if (client.lib === "axios") return { client, name };
      if (/^(stream|paginate|all|each)$/.test(name)) return client.lib === "got" ? { client, name: "" } : undefined;
      return name === "request" || /Form$/.test(name) || (name === "options" && client.lib === "ky") ? undefined : { client, name };
    };

    for (const sf of files) {
      const service = ctx.serviceOf(sf.getFilePath());
      const rel = ctx.relPath(sf.getFilePath());

      const emitClient = (call: Node, urlExpr: Node, method: string, extraReasons: string[], baseExpr?: Node, unknownBase?: string) => {
        const loc = locOf(ctx, call);
        let res = resolveString(ctx, urlExpr);
        // axios ignores baseURL when the request URL is absolute
        if (/^[a-z][a-z0-9+.-]*:\/\//i.test(res.text)) unknownBase = undefined;
        else if (baseExpr) {
          const b = resolveString(ctx, baseExpr);
          res = { text: b.text.replace(/\/+$/, "") + (res.text.startsWith("/") || /^[a-z]+:\/\//i.test(res.text) ? "" : "/") + res.text, notes: [...b.notes, ...res.notes], problems: [...b.problems, ...res.problems], evidence: [...(b.evidence ?? []), ...(res.evidence ?? [])] };
        }
        const t = toTarget(res, urlExpr.getText());
        const reasons = [...extraReasons, ...t.reasons, ...(unknownBase ? [unknownBase] : [])];
        let conf = t.confidence;
        if (unknownBase && conf === "exact") conf = "inferred";
        if ((method === "ANY" || extraReasons.length) && conf === "exact") conf = "inferred";
        const target = t.path === null ? DYNAMIC_HTTP_ID : httpId(method, t.path);
        if (t.path === null) {
          unresolved.push({ file: rel, line: loc.line, reason: reasons[0] ?? "dynamic URL" });
          nodes.push({ id: target, kind: "route", label: "<dynamic>", service: "unknown", confidence: "dynamic", locations: [] });
        } else {
          nodes.push({ id: target, kind: "route", label: `${method} ${t.path}`, service: "unknown", confidence: conf, locations: [], meta: { method } });
        }
        nodes.push(serviceNode(service, loc));
        edges.push({
          id: edgeId(`service:${service}`, "http_call", target),
          source: `service:${service}`,
          target,
          kind: "http_call",
          confidence: conf,
          locations: [loc],
          ambiguityReason: conf === "exact" ? undefined : [...new Set(reasons)].join("; ") || undefined,
          resolvedFrom: evidenceOf(res),
        });
      };

      const emitRoute = (at: Node, method: string, pathRes: Resolved, anchorText: string) => {
        const loc = locOf(ctx, at);
        const t = toTarget(pathRes, anchorText, true);
        if (t.path === null) {
          unresolved.push({ file: rel, line: loc.line, reason: `server route path not resolvable: ${anchorText.slice(0, 60)}` });
          return;
        }
        const id = httpId(method, t.path);
        nodes.push({ id, kind: "route", label: `${method} ${t.path}`, service, confidence: t.confidence, locations: [loc], meta: { method } });
        nodes.push(serviceNode(service, loc));
        edges.push({
          id: edgeId(id, "http_call", `service:${service}`),
          source: id,
          target: `service:${service}`,
          kind: "http_call",
          confidence: t.confidence,
          locations: [loc],
          ambiguityReason: t.confidence === "exact" ? undefined : t.reasons.join("; ") || undefined,
          resolvedFrom: evidenceOf(pathRes),
        });
      };

      for (const call of nodesOfKind(sf, SyntaxKind.CallExpression, (n) => mayBeHttp(n, hasClients))) {
        const callee = call.getExpression();
        const args = call.getArguments();
        if (args.length === 0) continue;

        // ---- fetch(url, {method}) / window.fetch / globalThis.fetch
        const isFetch = (Node.isIdentifier(callee) && callee.getText() === "fetch") || (Node.isPropertyAccessExpression(callee) && callee.getName() === "fetch" && /^(window|globalThis|self)$/.test(callee.getExpression().getText()));
        if (isFetch) {
          const m = requestMethod(args[1]);
          emitClient(call, args[0], m.method, m.reasons);
          continue;
        }

        // ---- clients known by origin: axios, ky, got and their instances
        const c = clientCall(callee);
        if (c) {
          const { client, name } = c;
          if (client.lib === "axios") {
            const sh = name ? axiosShorthand(name) : undefined;
            const cfg = sh || origins.option(args[0], "url") === undefined ? args[sh ? sh.cfgIdx : 1] : args[0];
            if (name && name !== "request" && !sh) continue;
            const url = cfg === args[0] ? origins.option(cfg, "url") : args[0];
            const m = sh ? { method: sh.method, reasons: [] } : requestMethod(cfg);
            const base = origins.option(cfg, "baseURL");
            if (url) emitClient(call, url, m.method, m.reasons, base ?? client.base, base ? undefined : client.unknownBase);
          } else {
            const url = origins.option(args[0], "url");
            const cfg = url ? args[0] : args[1];
            const m = name ? { method: normalizeMethod(name), reasons: [] } : requestMethod(cfg);
            const base = origins.option(cfg, "prefixUrl");
            // `new URL(path, origin)` replaces the prefix
            const abs = Node.isNewExpression(args[0]) && args[0].getExpression().getText() === "URL" ? args[0].getArguments()[0] : undefined;
            if (abs) emitClient(call, abs, m.method, m.reasons);
            else emitClient(call, url ?? args[0], m.method, m.reasons, base ?? client.base, base ? undefined : client.unknownBase);
          }
          continue;
        }

        // ---- Express / Fastify / Hono / Koa routes
        const routes = origins.routes(call);
        if (!routes) continue;
        for (const h of routes.hits) emitRoute(call, h.method, h.path, h.text);
        for (const reason of routes.problems) unresolved.push({ file: rel, line: locOf(ctx, call).line, reason });
      }

      // ---- NestJS: @Controller('x') + @Get('y')
      for (const cls of sf.getClasses()) {
        for (const r of nest(cls)) emitRoute(r.at, r.method, r.path, r.text);
      }
    }

    return { nodes, edges, filesScanned: files.length, unresolved };
  },
};
