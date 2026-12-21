import { edgeId, httpId, normalizeMethod, normalizePath } from "../core/canonical.js";
import type { CallEdge, CallNode, Confidence } from "../core/types.js";
import type { ExtractContext, ExtractResult, Extractor, Unresolved } from "./types.js";
import { Node, SyntaxKind, evidenceOf, importedSourceFile, locOf, resolveString, serviceNode, tsFiles, type Resolved } from "./ts-shared.js";
import type { SourceFile } from "ts-morph";

/**
 * Conventions
 * - Client calls: edge `service:<serviceOf(file)> --http_call--> http:METHOD:/path` (route node
 *   with service "unknown" and no locations; the stitcher merges it with the definition).
 * - Unresolvable URL: edge to the shared sink node `http:ANY:<dynamic>` (kind route, confidence
 *   dynamic) with `ambiguityReason`; also reported in `unresolved`. Unknown base URL prefixes
 *   (e.g. a function parameter) are dropped and the edge is `inferred`.
 * - Server routes (Express/Fastify/Nest): `route` node owned by the service plus an edge
 *   `http:... --http_call--> service:<owner>`, so downstream calls made by the service connect
 *   after the route.
 */
export const DYNAMIC_HTTP_ID = "http:ANY:<dynamic>";

const HTTP_METHODS = new Set(["get", "post", "put", "patch", "delete", "head", "options"]);
const NEST_METHODS: Record<string, string> = { Get: "GET", Post: "POST", Put: "PUT", Patch: "PATCH", Delete: "DELETE", Head: "HEAD", Options: "OPTIONS", All: "ANY" };
const SERVER_RECEIVER = /^(app|router|server|fastify|api|instance|routes?)$|(router|app|server|fastify)$/i;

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
  if (!text || (/^\$\{/.test(bare) && !bare.includes("/"))) {
    return { path: null, confidence: "dynamic", reasons: [`URL is not statically resolvable: ${exprText.slice(0, 80)}`, ...reasons] };
  }
  if (dropped) reasons.push("unresolved base URL prefix ignored");
  const path = normalizePath(text);
  const params = [...path.matchAll(/\{(\w+)\}/g)].map((m) => m[1]);
  const pathParamsAmbiguous = !server && params.length > 0;
  if (pathParamsAmbiguous) reasons.push(`path parameter(s) templated: ${params.join(", ")}`);
  const exact = r.notes.length === 0 && (server ? true : r.problems.length === 0) && !pathParamsAmbiguous && !dropped;
  // placeholders for path params are already described above
  const kept = reasons.filter((x) => !(params.length > 0 && /is not a resolvable const|unsupported expression|cannot resolve/.test(x)));
  return { path, confidence: exact ? "exact" : "inferred", reasons: exact ? [] : kept };
}

function objArg(call: Node & { getArguments(): Node[] }, i: number): Node | undefined {
  const a = call.getArguments()[i];
  return a && Node.isObjectLiteralExpression(a) ? a : undefined;
}

function prop(obj: Node | undefined, name: string): Node | undefined {
  if (!obj || !Node.isObjectLiteralExpression(obj)) return undefined;
  const p = obj.getProperty(name);
  if (!p) return undefined;
  if (Node.isPropertyAssignment(p)) return p.getInitializer();
  if (Node.isShorthandPropertyAssignment(p)) return p.getNameNode();
  return undefined;
}

// ------------------------------------------------------------------ axios instances

/** `axios.create(...)` call (parens/casts unwrapped), else undefined. */
function axiosCreateCall(n: Node | undefined): (Node & { getArguments(): Node[] }) | undefined {
  while (n && (Node.isParenthesizedExpression(n) || Node.isAsExpression(n) || Node.isNonNullExpression(n) || Node.isSatisfiesExpression(n))) n = n.getExpression();
  if (!n || !Node.isCallExpression(n)) return undefined;
  const c = n.getExpression();
  return Node.isPropertyAccessExpression(c) && c.getName() === "create" && c.getExpression().getText() === "axios" ? n : undefined;
}

/** baseURL expression of an axios instance (undefined => none configured). */
interface AxiosInstance {
  base?: Node;
}

const instanceCache = new WeakMap<SourceFile, { local: Map<string, AxiosInstance>; dflt?: AxiosInstance }>();

/**
 * Axios instances declared in `sf`, keyed by the receiver text used to call them: `const api = axios.create(cfg)`
 * (any scope), `x = axios.create(cfg)`, class fields / `this.http = axios.create(cfg)` (key `this.http`), and
 * `export default axios.create(cfg)` (the `dflt` instance). `api.defaults.baseURL = expr` overrides the base.
 */
function localInstances(sf: SourceFile): { local: Map<string, AxiosInstance>; dflt?: AxiosInstance } {
  const hit = instanceCache.get(sf);
  if (hit) return hit;
  const local = new Map<string, AxiosInstance>();
  const fromCreate = (call: Node & { getArguments(): Node[] }): AxiosInstance => ({ base: prop(objArg(call, 0), "baseURL") });
  for (const d of sf.getDescendantsOfKind(SyntaxKind.VariableDeclaration)) {
    const c = axiosCreateCall(d.getInitializer());
    if (c && Node.isIdentifier(d.getNameNode())) local.set(d.getName(), fromCreate(c));
  }
  for (const p of sf.getDescendantsOfKind(SyntaxKind.PropertyDeclaration)) {
    const c = axiosCreateCall(p.getInitializer());
    if (c) local.set(`this.${p.getName()}`, fromCreate(c));
  }
  const assigns = sf.getDescendantsOfKind(SyntaxKind.BinaryExpression).filter((b) => b.getOperatorToken().getKind() === SyntaxKind.EqualsToken);
  for (const b of assigns) {
    const c = axiosCreateCall(b.getRight());
    if (c) local.set(b.getLeft().getText(), fromCreate(c));
  }
  for (const b of assigns) {
    const m = /^(.+)\.defaults\.baseURL$/.exec(b.getLeft().getText().replace(/\s+/g, ""));
    const inst = m ? local.get(m[1]) : undefined;
    if (inst) inst.base = b.getRight();
  }
  let dflt: AxiosInstance | undefined;
  for (const ea of sf.getExportAssignments()) {
    if (ea.isExportEquals()) continue;
    const e = ea.getExpression();
    const c = axiosCreateCall(e);
    dflt = c ? fromCreate(c) : Node.isIdentifier(e) ? local.get(e.getText()) : undefined;
  }
  const res = { local, dflt };
  instanceCache.set(sf, res);
  return res;
}

/**
 * All axios instances usable in `sf`: its own plus instances imported from relative modules
 * (`import { api } from "./http"`, `import { api as client }`, `import http from "./http"` for a default export).
 */
function axiosInstances(ctx: ExtractContext, sf: SourceFile): Map<string, AxiosInstance> {
  const out = new Map(localInstances(sf).local);
  for (const imp of sf.getImportDeclarations()) {
    const spec = imp.getModuleSpecifierValue();
    if (!spec.startsWith(".")) continue;
    const target = importedSourceFile(ctx, sf, spec);
    if (!target) continue;
    const t = localInstances(target);
    const d = imp.getDefaultImport();
    if (d && t.dflt) out.set(d.getText(), t.dflt);
    for (const ni of imp.getNamedImports()) {
      const inst = t.local.get(ni.getName());
      if (inst) out.set(ni.getAliasNode()?.getText() ?? ni.getName(), inst);
    }
  }
  return out;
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

export const tsHttpExtractor: Extractor = {
  name: "ts-http",
  extract(ctx: ExtractContext): ExtractResult {
    const nodes: CallNode[] = [];
    const edges: CallEdge[] = [];
    const unresolved: Unresolved[] = [];
    const files = tsFiles(ctx);

    for (const sf of files) {
      const service = ctx.serviceOf(sf.getFilePath());
      const rel = ctx.relPath(sf.getFilePath());

      const emitClient = (call: Node, urlExpr: Node, method: string, extraReasons: string[], baseExpr?: Node) => {
        const loc = locOf(ctx, call);
        let res = resolveString(ctx, urlExpr);
        // axios ignores baseURL when the request URL is absolute
        if (baseExpr && !/^[a-z][a-z0-9+.-]*:\/\//i.test(res.text)) {
          const b = resolveString(ctx, baseExpr);
          res = { text: b.text.replace(/\/+$/, "") + (res.text.startsWith("/") || /^[a-z]+:\/\//i.test(res.text) ? "" : "/") + res.text, notes: [...b.notes, ...res.notes], problems: [...b.problems, ...res.problems], evidence: [...(b.evidence ?? []), ...(res.evidence ?? [])] };
        }
        const t = toTarget(res, urlExpr.getText());
        const reasons = [...extraReasons, ...t.reasons];
        let conf = t.confidence;
        if (method === "ANY" && conf === "exact") conf = "inferred";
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

      const instances = axiosInstances(ctx, sf);

      for (const call of sf.getDescendantsOfKind(SyntaxKind.CallExpression)) {
        const callee = call.getExpression();
        const args = call.getArguments();
        if (args.length === 0) continue;

        // ---- axios instance: api(config|url) / api.request(config) / api.<method>(url, ...)
        //      (const api = axios.create({ baseURL }), possibly imported from another module)
        const directInst = instances.size ? instances.get(callee.getText()) : undefined;
        const viaInst = !directInst && instances.size && Node.isPropertyAccessExpression(callee) ? instances.get(callee.getExpression().getText()) : undefined;
        const inst = directInst ?? viaInst;
        if (inst) {
          const direct = !!directInst;
          const name = !direct && Node.isPropertyAccessExpression(callee) ? callee.getName() : "";
          const sh = direct ? undefined : axiosShorthand(name);
          if (direct || name === "request") {
            const cfg = objArg(call, 0);
            if (cfg) {
              const u = prop(cfg, "url");
              if (u) {
                const m = methodOf(ctx, prop(cfg, "method"), "GET");
                emitClient(call, u, m.method, m.reasons, prop(cfg, "baseURL") ?? inst.base);
              }
            } else if (direct) {
              const c1 = objArg(call, 1);
              const m = methodOf(ctx, prop(c1, "method"), "GET");
              emitClient(call, args[0], m.method, m.reasons, prop(c1, "baseURL") ?? inst.base);
            }
          } else if (sh) {
            emitClient(call, args[0], sh.method, [], prop(objArg(call, sh.cfgIdx), "baseURL") ?? inst.base);
          }
          continue;
        }

        // ---- fetch(url, {method}) / window.fetch / globalThis.fetch
        const isFetch = (Node.isIdentifier(callee) && callee.getText() === "fetch") || (Node.isPropertyAccessExpression(callee) && callee.getName() === "fetch" && /^(window|globalThis|self)$/.test(callee.getExpression().getText()));
        if (isFetch) {
          const m = methodOf(ctx, prop(objArg(call, 1), "method"), "GET");
          emitClient(call, args[0], m.method, m.reasons);
          continue;
        }

        // ---- axios(config|url) / axios.request(config) / axios.<method>(url, ...)
        if (Node.isIdentifier(callee) && callee.getText() === "axios") {
          const cfg = objArg(call, 0);
          if (cfg) {
            const u = prop(cfg, "url");
            if (u) {
              const m = methodOf(ctx, prop(cfg, "method"), "GET");
              emitClient(call, u, m.method, m.reasons, prop(cfg, "baseURL"));
            }
          } else {
            const m = methodOf(ctx, prop(objArg(call, 1), "method"), "GET");
            emitClient(call, args[0], m.method, m.reasons);
          }
          continue;
        }
        if (Node.isPropertyAccessExpression(callee) && callee.getExpression().getText() === "axios") {
          const name = callee.getName();
          if (name === "request") {
            const cfg = objArg(call, 0);
            const u = prop(cfg, "url");
            if (cfg && u) {
              const m = methodOf(ctx, prop(cfg, "method"), "GET");
              emitClient(call, u, m.method, m.reasons, prop(cfg, "baseURL"));
            }
          } else {
            const sh = axiosShorthand(name);
            if (sh) emitClient(call, args[0], sh.method, [], prop(objArg(call, sh.cfgIdx), "baseURL"));
          }
          continue;
        }

        if (!Node.isPropertyAccessExpression(callee)) continue;
        const name = callee.getName();
        const recv = callee.getExpression();
        const recvName = Node.isIdentifier(recv) ? recv.getText() : Node.isPropertyAccessExpression(recv) ? recv.getName() : "";

        // ---- Express / Fastify: app.get('/x', handler)
        if (HTTP_METHODS.has(name) || name === "all") {
          if (!SERVER_RECEIVER.test(recvName) || args.length < 2) continue;
          const r = resolveString(ctx, args[0]);
          if (!/^\//.test(r.text) && !/^\$\{/.test(r.text)) continue;
          emitRoute(call, name === "all" ? "ANY" : normalizeMethod(name), r, args[0].getText());
          continue;
        }

        // ---- Fastify: fastify.route({ method, url })
        if (name === "route" && SERVER_RECEIVER.test(recvName)) {
          const cfg = objArg(call, 0);
          const u = prop(cfg, "url") ?? prop(cfg, "path");
          if (!cfg || !u) continue;
          const mExpr = prop(cfg, "method");
          let methods: string[] = ["ANY"];
          if (mExpr && Node.isArrayLiteralExpression(mExpr)) methods = mExpr.getElements().map((e) => methodOf(ctx, e, "ANY").method);
          else if (mExpr) methods = [methodOf(ctx, mExpr, "ANY").method];
          const r = resolveString(ctx, u);
          for (const m of methods) emitRoute(call, m, r, u.getText());
        }
      }

      // ---- NestJS: @Controller('x') + @Get('y')
      for (const cls of sf.getClasses()) {
        const ctrl = cls.getDecorator("Controller");
        if (!ctrl) continue;
        const carg = ctrl.getArguments()[0];
        let prefix: Resolved = { text: "", notes: [], problems: [] };
        if (carg) {
          const e = Node.isObjectLiteralExpression(carg) ? prop(carg, "path") : carg;
          if (e) prefix = resolveString(ctx, e);
        }
        for (const m of cls.getMethods()) {
          for (const d of m.getDecorators()) {
            const verb = NEST_METHODS[d.getName()];
            if (!verb) continue;
            const a = d.getArguments()[0];
            const sub: Resolved = a ? resolveString(ctx, a) : { text: "", notes: [], problems: [] };
            const joined: Resolved = {
              text: "/" + [prefix.text, sub.text].map((s) => s.replace(/^\/+|\/+$/g, "")).filter(Boolean).join("/"),
              notes: [...prefix.notes, ...sub.notes],
              problems: [...prefix.problems, ...sub.problems],
              evidence: [...(prefix.evidence ?? []), ...(sub.evidence ?? [])],
            };
            emitRoute(d, verb, joined, `@${d.getName()}(${a?.getText() ?? ""})`);
          }
        }
      }
    }

    return { nodes, edges, filesScanned: files.length, unresolved };
  },
};
