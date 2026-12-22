import { dirname, join, sep } from "node:path";
import { LineCounter, isMap, isScalar, isSeq, parseDocument, type YAMLMap } from "yaml";
import { edgeId, httpId } from "../core/canonical.js";
import type { CallEdge, CallNode } from "../core/types.js";
import { serviceNode } from "./ts-shared.js";
import type { ExtractContext, ExtractResult, Extractor, Unresolved } from "./types.js";

const METHODS = ["get", "post", "put", "patch", "delete", "head", "options"];
const SPEC_NAME = /^(openapi|swagger)[^/]*\.(ya?ml|json)$/i;
const DATA_EXT = /\.(ya?ml|json)$/i;
const OPENAPI3 = /^\s*["']?openapi["']?\s*:\s*["']?3\./m;
const SWAGGER2 = /^\s*["']?swagger["']?\s*:\s*["']?2\./m;

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");

function str(m: YAMLMap | null | undefined, key: string): string | undefined {
  const v = m?.get(key);
  return typeof v === "string" && v ? v : undefined;
}

/** Resolve `{var}` server variables to their defaults. */
function serverUrl(srv: unknown): string | undefined {
  if (!isMap(srv)) return undefined;
  let url = str(srv, "url");
  if (url === undefined) return undefined;
  const vars = srv.get("variables");
  url = url.replace(/\{(\w+)\}/g, (m, name: string) => {
    const v = isMap(vars) ? vars.get(name) : undefined;
    const d = isMap(v) ? v.get("default") : undefined;
    return typeof d === "string" || typeof d === "number" ? String(d) : m;
  });
  return url;
}

/**
 * Path prefix of a URL or base path: origin, query and trailing slash dropped, "" for the root.
 * Unresolved `{var}` segments are kept (they become path parameters).
 */
function pathPrefix(url: string | undefined): string {
  if (!url) return "";
  const p = url.trim().replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]*/i, "").replace(/^\/\/[^/]*/, "").replace(/[?#].*$/, "");
  const norm = ("/" + p).replace(/\/{2,}/g, "/").replace(/\/+$/, "");
  return norm;
}

/** Prefix from an OpenAPI 3 `servers` array: the FIRST server wins (documented), absent => undefined. */
function serversPrefix(servers: unknown): string | undefined {
  if (!isSeq(servers) || servers.items.length === 0) return undefined;
  return pathPrefix(serverUrl(servers.items[0]));
}

const BUILD_FILES = ["pom.xml", "build.gradle", "build.gradle.kts"];
/** openapi-generator server generators for the JVM (client generators such as `java` or `kotlin` do not count). */
const SERVER_GENERATOR = /\b(?:spring|kotlin-spring|jaxrs-[a-z-]+|kotlin-server|java-helidon-server|java-micronaut-server|java-vertx-web)\b/;

/** Whether the build generates from `spec`: some `inputSpec` ends with its path, or none names a file literally. */
function isInputSpec(buildText: string, spec: string): boolean {
  const literal = [...buildText.matchAll(/<inputSpec>\s*([^<]+?)\s*<|inputSpec(?:\.set\(|\s*=)?[^"'\n]*["']([^"']+)/g)]
    // `${project.basedir}/src/api.yaml`, `$rootDir/src/api.yaml`, `./src/api.yaml` -> `src/api.yaml`
    .map((m) => (m[1] ?? m[2]).replace(/^.*(?:\$\{[^}]*\}|\$\w+)/, "").replace(/^(?:\.*\/)+/, ""))
    .filter((p) => /\.(?:ya?ml|json)$/i.test(p));
  const posix = spec.split(sep).join("/");
  return !literal.length || literal.some((p) => posix.endsWith(`/${p}`));
}

/**
 * Contract-first JVM services: the spec sits in the module that serves it and the build generates the server
 * interface, so no route annotation exists in the sources. Returns that module's build file when it configures a
 * server generator (Quarkus `quarkus-openapi-generator-server`, or openapi-generator with a server generatorName).
 */
function serverModule(ctx: ExtractContext, files: ReadonlySet<string>, spec: string): string | undefined {
  for (let dir = dirname(spec); ; dir = dirname(dir)) {
    const build = BUILD_FILES.map((b) => join(dir, b)).find((f) => files.has(f));
    if (build) {
      const text = ctx.readText(build).replace(/<!--[\s\S]*?-->/g, "");
      if (/quarkus-openapi-generator-server\b/.test(text)) return build;
      const names = [...text.matchAll(/<generatorName>\s*([^<\s]+)|generatorName(?:\.set\(|\s*=)?\s*["']([^"']+)/g)].map((m) => m[1] ?? m[2]);
      // a module generating both sides (or several specs) does not say which one this spec is
      return names.length && names.every((n) => SERVER_GENERATOR.test(n)) && isInputSpec(text, spec) ? build : undefined;
    }
    if (ctx.roots.includes(dir) || dirname(dir) === dir) return undefined;
  }
}

/**
 * OpenAPI 3.x / Swagger 2.0 extractor. Emits one exact `route` node per path+method, located at the method key.
 * Service precedence: operation/path/root `x-lscall-service` > the module that generates its SERVER from the spec
 * (see serverModule) > slug(info.title) > ctx.serviceOf(file).
 *
 * Base paths: route ids carry the server path prefix, so a spec with `servers: [{url: https://h/api/v1}]`
 * and path `/users` defines `http:GET:/api/v1/users` (what clients actually call). OpenAPI 3 uses the FIRST
 * entry of `servers` (operation-level > path-level > root-level, as the spec says), with `{var}` replaced by
 * the variable's default; Swagger 2.0 uses `basePath`. Hosts are ignored (ids are host-less).
 *
 * Webhooks (OpenAPI 3.1 `webhooks`): requests the API SENDS to endpoints its consumers must serve. The
 * consumer path is not part of the contract, so they are NOT http routes (that would mis-stitch); each one
 * is a `route` node `webhook:<METHOD>:<owner>/<name>` owned by "unknown" (the consumer), plus an exact edge
 * `service:<owner> --http_call--> webhook:...` located at the method key.
 */
export const openapiExtractor: Extractor = {
  name: "openapi",
  extract(ctx: ExtractContext): ExtractResult {
    const nodes: CallNode[] = [];
    const edges: CallEdge[] = [];
    const unresolved: Unresolved[] = [];
    let filesScanned = 0;
    const files = new Set(ctx.files);

    for (const file of ctx.files) {
      const base = file.slice(file.lastIndexOf("/") + 1);
      if (!DATA_EXT.test(base)) continue;
      const named = SPEC_NAME.test(base);
      let text: string;
      try {
        text = ctx.readText(file);
      } catch {
        continue;
      }
      if (!named && !(OPENAPI3.test(text) || /"openapi"\s*:\s*"3\./.test(text) || SWAGGER2.test(text) || /"swagger"\s*:\s*"2\./.test(text))) continue;
      const rel = ctx.relPath(file);
      const lc = new LineCounter();
      const doc = parseDocument(text, { lineCounter: lc });
      filesScanned++;
      const root = doc.contents;
      if (doc.errors.length || !isMap(root)) {
        if (named) unresolved.push({ file: rel, line: 1, reason: "OpenAPI document could not be parsed" });
        continue;
      }
      const v3 = String(root.get("openapi") ?? "").startsWith("3.");
      const v2 = String(root.get("swagger") ?? "").startsWith("2.");
      if (!v3 && !v2) continue;
      const info = root.get("info");
      const title = isMap(info) ? str(info, "title") : undefined;
      const build = serverModule(ctx, files, file);
      const served = build ? ctx.serviceOf(build) : undefined;
      const rootService = str(root, "x-lscall-service") ?? served ?? (title ? slug(title) : undefined) ?? ctx.serviceOf(file);
      const rootPrefix = v3 ? (serversPrefix(root.get("servers")) ?? "") : pathPrefix(str(root, "basePath"));
      const locOf = (n: { range?: [number, number, number] | null }) => {
        const { line, col } = lc.linePos(n.range?.[0] ?? 0);
        return { repo: ctx.repo, file: rel, line, column: col };
      };

      const paths = root.get("paths", true);
      if (isMap(paths)) {
        for (const p of paths.items) {
          if (!isScalar(p.key) || !isMap(p.value)) continue;
          const path = String(p.key.value);
          const pathService = str(p.value, "x-lscall-service") ?? rootService;
          const pathPrefixV = v3 ? (serversPrefix(p.value.get("servers")) ?? rootPrefix) : rootPrefix;
          for (const m of p.value.items) {
            if (!isScalar(m.key)) continue;
            const method = String(m.key.value).toLowerCase();
            if (!METHODS.includes(method)) continue;
            const service = (isMap(m.value) ? str(m.value, "x-lscall-service") : undefined) ?? pathService;
            const prefix = v3 && isMap(m.value) ? (serversPrefix(m.value.get("servers")) ?? pathPrefixV) : pathPrefixV;
            const id = httpId(method, prefix + (path.startsWith("/") ? "" : "/") + path);
            nodes.push({
              id,
              kind: "route",
              label: `${method.toUpperCase()} ${id.split(":").slice(2).join(":")}`,
              service,
              confidence: "exact",
              locations: [locOf(m.key)],
              meta: { method: method.toUpperCase() },
            });
            if (build && service === served) {
              const loc = locOf(m.key);
              const target = `service:${service}`;
              nodes.push(serviceNode(service, loc));
              edges.push({
                id: edgeId(id, "http_call", target),
                source: id,
                target,
                kind: "http_call",
                confidence: "inferred",
                locations: [loc],
                ambiguityReason: `server code is generated from this spec (${ctx.relPath(build)})`,
              });
            }
          }
        }
      }

      const hooks = v3 ? root.get("webhooks", true) : undefined;
      if (isMap(hooks)) {
        for (const h of hooks.items) {
          if (!isScalar(h.key) || !isMap(h.value)) continue;
          const name = String(h.key.value);
          const hookService = str(h.value, "x-lscall-service") ?? rootService;
          for (const m of h.value.items) {
            if (!isScalar(m.key)) continue;
            const method = String(m.key.value).toLowerCase();
            if (!METHODS.includes(method)) continue;
            const owner = (isMap(m.value) ? str(m.value, "x-lscall-service") : undefined) ?? hookService;
            const M = method.toUpperCase();
            const id = webhookId(M, owner, name);
            const loc = locOf(m.key);
            nodes.push({ id, kind: "route", label: `${M} webhook ${name}`, service: "unknown", confidence: "exact", locations: [loc], meta: { method: M } });
            nodes.push({ id: `service:${owner}`, kind: "service", label: owner, service: owner, confidence: "exact", locations: [loc] });
            edges.push({ id: edgeId(`service:${owner}`, "http_call", id), source: `service:${owner}`, target: id, kind: "http_call", confidence: "exact", locations: [loc] });
          }
        }
      }
    }
    return { nodes, edges, filesScanned, unresolved };
  },
};

/** Canonical id of an OpenAPI 3.1 webhook: `webhook:<METHOD>:<owner>/<name>`. */
export function webhookId(method: string, owner: string, name: string): string {
  return `webhook:${method.toUpperCase()}:${owner}/${name.trim()}`;
}
