/**
 * Shared parts of the infrastructure-as-code extractors (iac-serverless, iac-cloudformation, iac-ingress):
 *   - parseYaml: YAML/JSON -> light value tree (`Y`) with locations; CloudFormation short tags (`!Ref`, `!GetAtt`, ...)
 *     become their long form (`{ "Fn::GetAtt": .. }`), aliases and `<<` merges are applied.
 *   - Text: a string whose pieces remember how they were obtained, so only the pieces that end up in a
 *     name (not the region or account of its ARN) decide the confidence.
 *   - Out: collects nodes and edges with the ids the language extractors and rules use.
 *   - handlerOwner: Lambda handler -> source file / service.
 *   - reconcileIacRoutes: one node per route when code and templates define the same one.
 *
 * Confidence: names written in the template, also through references inside it, are `exact` (as for Terraform);
 * overridable values (stage, parameter defaults, env) and logical ids standing in for generated physical names are
 * `inferred`; anything unresolved is `dynamic` with a reason.
 */
import { join, normalize } from "node:path";
import { LineCounter, isAlias, isMap, isScalar, isSeq, parseAllDocuments, type Document, type Node as YNode } from "yaml";
import { cloudId, dbId, edgeId, httpId, isDataFile, kafkaId, normalizeMethod, normalizePath, normalizeRouteTemplate, queueId } from "../core/canonical.js";
import type { CallEdge, CallNode, Confidence, SourceLocation } from "../core/types.js";
import { finalize, sortUnresolved } from "./prisma-sql.js";
import { serviceNode } from "./ts-shared.js";
import type { ExtractContext, ExtractResult, Unresolved } from "./types.js";

export const uniq = (xs: string[]) => [...new Set(xs)].sort();

/** Generated output of the CDK, SAM and Serverless CLIs. */
const GENERATED = /(?:^|\/)(?:cdk\.out|\.aws-sam|\.serverless)\//;
export const isGenerated = (rel: string) => GENERATED.test(rel);

// ------------------------------------------------------------------ YAML

export interface Y {
  /** Scalar text (absent for null, maps and lists). */
  s?: string;
  m?: Map<string, Y>;
  l?: Y[];
  loc: SourceLocation;
}

/** Child of a map; undefined for anything else. */
export const get = (y: Y | undefined, ...path: string[]): Y | undefined => {
  for (const k of path) y = y?.m?.get(k);
  return y;
};
export const entries = (y: Y | undefined): [string, Y][] => [...(y?.m ?? [])];
/** A list, or a single value as a list of one. */
export const asList = (y: Y | undefined): Y[] => (!y ? [] : (y.l ?? (y.s !== undefined || y.m ? [y] : [])));

const CFN_TAGS = ["Ref", "Condition", "GetAtt", "Sub", "Join", "Select", "Split", "FindInMap", "If", "ImportValue", "Base64", "GetAZs", "Cidr", "Transform", "Equals", "And", "Or", "Not", "ToJsonString", "Length"];
const customTags = CFN_TAGS.flatMap((t) => [
  { tag: `!${t}`, resolve: (s: string) => s },
  { tag: `!${t}`, collection: "seq" as const, resolve: (x: unknown) => x },
  { tag: `!${t}`, collection: "map" as const, resolve: (x: unknown) => x },
]);

/** All documents of a YAML or JSON text; undefined when it does not parse. */
export function parseYaml(ctx: ExtractContext, file: string, text: string): Y[] | undefined {
  const lc = new LineCounter();
  let docs: Document.Parsed[];
  try {
    const parsed = parseAllDocuments(text, { lineCounter: lc, customTags: customTags as never, uniqueKeys: false, merge: true, logLevel: "silent" });
    docs = Array.isArray(parsed) ? (parsed as Document.Parsed[]) : [];
    if (docs.some((d) => d.errors.length)) return undefined;
  } catch {
    return undefined;
  }
  const rel = ctx.relPath(file);
  const locAt = (n: unknown): SourceLocation => {
    const { line, col } = lc.linePos((n as YNode | undefined)?.range?.[0] ?? 0);
    return { repo: ctx.repo, file: rel, line: line || 1, column: col || 1 };
  };
  return docs.map((doc) => {
    const seen = new Map<unknown, Y>(); // shared by aliases: no expansion blow-up, cycles end at the first visit
    const conv = (n: unknown): Y => {
      const prev = seen.get(n);
      if (prev) return prev;
      const y: Y = { loc: locAt(n) };
      if (n) seen.set(n, y);
      if (isAlias(n)) return conv(n.resolve(doc));
      if (isScalar(n)) {
        if (n.value !== null && n.value !== undefined) y.s = typeof n.value === "number" && n.source !== undefined ? n.source : String(n.value);
      } else if (isSeq(n)) y.l = n.items.map(conv);
      else if (isMap(n)) {
        const own = new Map<string, Y>();
        const merged = new Map<string, Y>();
        for (const p of n.items) {
          const key = isScalar(p.key) ? String(p.key.value) : undefined;
          if (key === undefined) continue;
          const v = conv(p.value);
          if (!p.value) v.loc = locAt(p.key);
          if (key === "<<" || key === "Symbol(<<)") for (const src of asList(v)) for (const [k, x] of entries(src)) merged.has(k) || merged.set(k, x);
          else own.set(key, v);
        }
        y.m = new Map([...own, ...[...merged].filter(([k]) => !own.has(k))]);
      }
      const tag = (n as { tag?: string } | null)?.tag;
      if (tag && /^![A-Z]/.test(tag)) {
        const name = tag.slice(1);
        const inner: Y = { ...y };
        delete y.s;
        delete y.l;
        y.m = new Map([[name === "Ref" || name === "Condition" ? name : `Fn::${name}`, inner]]);
      }
      return y;
    };
    return conv(doc.contents);
  });
}

// ------------------------------------------------------------------ text with provenance

export interface Piece {
  t: string;
  /** How an overridable or derived value was obtained (=> inferred). */
  notes?: string[];
  /** Why the piece is unknown; `t` is then a `${name}` placeholder without separators. */
  problem?: string;
  evidence?: string[];
}
export type Text = Piece[];

export const lit = (t: string): Text => [{ t }];
export const unknown = (name: string, problem: string): Text => [{ t: "${" + (name.replace(/[^A-Za-z0-9_]+/g, "_").replace(/^_+|_+$/g, "") || "param") + "}", problem }];
export const withNote = (x: Text, note: string): Text => x.map((p) => (p.problem ? p : { ...p, notes: [...(p.notes ?? []), note] }));
export const flat = (x: Text) => x.map((p) => p.t).join("");
export const problemsOf = (x: Text) => uniq(x.flatMap((p) => (p.problem ? [p.problem] : [])));
const notesOf = (x: Text) => uniq(x.flatMap((p) => p.notes ?? []));
const evidenceOf = (x: Text) => uniq(x.flatMap((p) => p.evidence ?? []));

/** Pieces covering [from, to) of the flattened text. */
export function slice(x: Text, from: number, to = Infinity): Text {
  const out: Text = [];
  let at = 0;
  for (const p of x) {
    const a = Math.max(from - at, 0);
    const b = Math.min(to - at, p.t.length);
    if (a < b) out.push(p.problem ? p : { ...p, t: p.t.slice(a, b) });
    at += p.t.length;
  }
  return out;
}

/** Service and resource name of an ARN or queue URL; a plain name is returned as is. */
export function arnName(x: Text): { service?: string; name: Text } {
  const s = flat(x);
  const m = /^arn:[^:]*:([^:]*):[^:]*:[^:]*:/.exec(s);
  if (!m) {
    if (/^https?:\/\//.test(s)) return { service: /^https?:\/\/sqs\b/.test(s) ? "sqs" : undefined, name: slice(x, s.lastIndexOf("/") + 1) };
    return { name: x };
  }
  const rest = s.slice(m[0].length);
  const r = /^(?:table|stream|event-bus|function|broker|cluster)[/:]([^/:]+)/.exec(rest);
  const from = m[0].length + (r ? r[0].length - r[1].length : 0);
  return { service: m[1], name: r ? slice(x, from, from + r[1].length) : slice(x, from) };
}

// ------------------------------------------------------------------ graph output

export type Source = "sqs" | "sns" | "kinesis" | "dynamodb" | "eventbridge" | "kafka" | "rabbitmq" | "jms" | "s3";

/** Owner of a function: its service, plus the source file when the handler was found. */
export interface Owner {
  service: string;
  handler?: SourceLocation;
  handlerName?: string;
}

function sourceNode(system: Source, name: string | undefined, confidence: Confidence, loc: SourceLocation): CallNode {
  const n = name ?? "<dynamic>";
  const base = { label: n, confidence, locations: [loc] };
  if (system === "s3") return { ...base, id: cloudId("s3", n), kind: "cloud_resource", service: "s3", layer: "cloud", label: `S3 ${n}` };
  if (system === "dynamodb") return { ...base, id: dbId("dynamodb", n), kind: "table", service: "dynamodb", layer: "data", label: `DynamoDB ${n}` };
  return { ...base, id: system === "kafka" ? kafkaId(n) : queueId(system, n), kind: "queue", service: system, groupKey: system, layer: "messaging" };
}

export class Out {
  nodes: CallNode[] = [];
  edges: CallEdge[] = [];
  unresolved: Unresolved[] = [];
  filesScanned = 0;

  gap(loc: SourceLocation, reason: string) {
    if (!this.unresolved.some((u) => u.file === loc.file && u.line === loc.line && u.reason === reason)) this.unresolved.push({ file: loc.file, line: loc.line, reason });
  }

  private grade(name: Text, what: string): { confidence: Confidence; reason?: string; resolvedFrom?: string[] } {
    const problems = problemsOf(name);
    const ev = evidenceOf(name);
    const resolvedFrom = ev.length ? ev : undefined;
    if (problems.length || !flat(name).trim()) return { confidence: "dynamic", reason: `${what} not statically resolvable: ${problems.join("; ") || "no value"}`, resolvedFrom };
    const notes = notesOf(name);
    return notes.length ? { confidence: "inferred", reason: `${what} resolved via ${notes.join(", ")}`, resolvedFrom } : { confidence: "exact", resolvedFrom };
  }

  /** Node of a message source; an unresolved name goes to the `<dynamic>` sink of its system. */
  source(system: Source, name: Text, loc: SourceLocation) {
    const g = this.grade(name, `${system} source name`);
    const node = sourceNode(system, g.confidence === "dynamic" ? undefined : flat(name).trim(), g.confidence, loc);
    this.nodes.push(node);
    if (g.confidence === "dynamic") this.gap(loc, g.reason!);
    return { ...g, node };
  }

  /** `<source> --consumes--> service:<owner>`; `note` marks a guess about the system itself. */
  consume(system: Source, name: Text, service: string, loc: SourceLocation, note?: string) {
    this.nodes.push(serviceNode(service, loc));
    this.link(system, name, `service:${service}`, loc, note);
  }

  /** `<source> --consumes--> <target node>` (also used for a queue subscribed to a topic). */
  link(system: Source, name: Text, target: string, loc: SourceLocation, note?: string, also?: { confidence: Confidence; reason?: string }) {
    const s = this.source(system, note ? withNote(name, note) : name, loc);
    const worst = [s, ...(also ? [also] : [])].sort((a, b) => RANK[a.confidence] - RANK[b.confidence])[0];
    this.edges.push({
      id: edgeId(s.node.id, "consumes", target),
      source: s.node.id,
      target,
      kind: "consumes",
      confidence: worst.confidence,
      layer: s.node.layer,
      locations: [loc],
      ambiguityReason: worst.reason,
      resolvedFrom: s.resolvedFrom,
    });
  }

  /** Route owned by a service. `path` uses API Gateway syntax (`{id}`, `{proxy+}`, `*`). */
  route(method: string, path: Text, owner: Owner, loc: SourceLocation, extra: { host?: string; reason?: string } = {}) {
    const g = this.grade(path, "route path");
    const known = path.some((p) => !p.problem && /[^/\s]/.test(p.t));
    if (g.confidence === "dynamic" && !known) return this.gap(loc, g.reason!);
    if (g.confidence === "dynamic") this.gap(loc, g.reason!);
    const M = normalizeMethod(method === "*" ? "ANY" : method);
    const p = normalizePath(normalizeRouteTemplate(flat(path).trim()));
    const id = httpId(M, p);
    const reason = [g.reason, extra.reason].filter(Boolean).join("; ") || undefined;
    const confidence: Confidence = reason ? "inferred" : "exact"; // an unknown segment is a `{param}` (decision D6)
    // The handler is part of the definition: it makes the route code-backed for the stitcher.
    const locations = owner.handler ? [loc, owner.handler] : [loc];
    const meta: NonNullable<CallNode["meta"]> & { host?: string } = { method: M };
    if (owner.handlerName) meta.handler = owner.handlerName;
    if (extra.host) meta.host = extra.host;
    this.nodes.push({ id, kind: "route", label: `${M} ${p}`, service: owner.service, confidence, locations, meta });
    this.nodes.push(serviceNode(owner.service, loc));
    const target = `service:${owner.service}`;
    this.edges.push({ id: edgeId(id, "http_call", target), source: id, target, kind: "http_call", confidence, locations: [loc], ambiguityReason: reason, resolvedFrom: g.resolvedFrom });
  }

  result(): ExtractResult {
    // Several services may define one route id here, so nodes are deduplicated per (id, service).
    const byOwner = new Map<string, CallNode[]>();
    for (const n of this.nodes) {
      const k = n.kind === "route" ? n.service : "";
      byOwner.set(k, [...(byOwner.get(k) ?? []), n]);
    }
    const nodes: CallNode[] = [];
    for (const k of [...byOwner.keys()].sort()) {
      const list = byOwner.get(k)!;
      const hosts = new Map<string, Set<string>>();
      for (const n of list) for (const h of hostOf(n)?.split(", ") ?? []) hosts.set(n.id, (hosts.get(n.id) ?? new Set()).add(h));
      for (const n of finalize(list, []).nodes) {
        const h = hosts.get(n.id);
        nodes.push(h ? { ...n, meta: { ...n.meta, host: [...h].sort().join(", ") } } : n);
      }
    }
    const { edges } = finalize([], this.edges);
    for (const e of edges) if (e.confidence === "exact") delete e.ambiguityReason;
    return { nodes, edges, filesScanned: this.filesScanned, unresolved: sortUnresolved(this.unresolved) };
  }
}
const RANK: Record<Confidence, number> = { dynamic: 0, inferred: 1, exact: 2 };
const hostOf = (n: CallNode) => n.meta?.host;

// ------------------------------------------------------------------ handlers

const fileSets = new WeakMap<ExtractContext, Set<string>>();
export function hasFile(ctx: ExtractContext, abs: string): boolean {
  let s = fileSets.get(ctx);
  if (!s) fileSets.set(ctx, (s = new Set(ctx.files)));
  return s.has(abs);
}

const HANDLER_EXT = [".ts", ".tsx", ".mts", ".cts", ".js", ".mjs", ".cjs", ".jsx", ".py", ".rb", ".go"];
const BUILD_DIR = /^(?:\.\/)?(?:dist|build|lib|out|\.build|\.dist)\//;

/**
 * Owner of a Lambda function: the service of its handler source file, else of the code directory, else of the
 * template. `codeDir` (absolute) is the SAM CodeUri / CloudFormation Code; handlers are
 *   `src/orders.list` (Node, Python, Ruby), `pkg.mod.fn` (Python), `com.acme.Orders::handle` (JVM),
 *   `Assembly::Ns.Orders::Handle` (.NET).
 */
export function handlerOwner(ctx: ExtractContext, templateFile: string, baseDir: string, handler: string | undefined, codeDir?: string): Owner {
  const roots = uniqDirs([codeDir ?? baseDir, baseDir]);
  const at = (file: string): Owner => ({ service: ctx.serviceOf(file), handler: { repo: ctx.repo, file: ctx.relPath(file), line: 1, column: 1 }, handlerName: handler });
  if (handler && !handler.includes("${")) {
    const dot = handler.lastIndexOf(".");
    const mod = dot > 0 && !handler.includes("::") ? handler.slice(0, dot) : undefined;
    if (mod) {
      const names = [mod, mod.replace(BUILD_DIR, "src/"), mod.replace(BUILD_DIR, "")];
      if (!mod.includes("/")) names.push(mod.replace(/\./g, "/"));
      for (const r of roots) for (const n of uniqDirs(names)) for (const ext of HANDLER_EXT) if (hasFile(ctx, join(r, n + ext))) return at(join(r, n + ext));
    }
    // JVM / .NET class name: a unique source file, inside the code directory first
    const parts = handler.split("::");
    const cls = (parts.length === 3 ? parts[1] : parts[0]).split(/[+$]/)[0];
    if (/^[\w.]+$/.test(cls)) {
      const path = cls.replace(/\./g, "/");
      const suffixes = parts.length === 3 ? [`/${path.slice(path.lastIndexOf("/") + 1)}.cs`] : ["java", "kt", "scala", "groovy"].map((e) => `/${path}.${e}`);
      if (path.includes("/") || parts.length > 1) {
        for (const r of roots) {
          const hits = ctx.files.filter((f) => f.startsWith(r + "/") && suffixes.some((s) => f.endsWith(s)));
          if (hits.length === 1) return at(hits[0]);
        }
      }
    }
  }
  if (codeDir && codeDir !== baseDir && ctx.files.some((f) => f.startsWith(codeDir + "/"))) return { service: ctx.serviceOf(join(codeDir, "_")), handlerName: handler };
  return { service: ctx.serviceOf(templateFile), handlerName: handler };
}
const uniqDirs = (xs: string[]) => [...new Set(xs.map((x) => normalize(x).replace(/(.)\/$/, "$1")))];

// ------------------------------------------------------------------ reconciliation

export const IAC_EXTRACTORS: readonly string[] = ["iac-serverless", "iac-cloudformation", "iac-ingress"];

const shape = (id: string) => id.replace(/\{[^}]*\}/g, "{}");
const isRoute = (n: CallNode) => n.kind === "route" && n.id.startsWith("http:") && !n.id.includes("<dynamic>");
const dataOnly = (n: CallNode) => n.locations.every((l) => isDataFile(l.file));
const CATCH_ALL = /\{(?:wildcard|proxy)\}$/;

/**
 * Joins the routes of the IaC extractors with the routes defined elsewhere. Run on all results, before stitching;
 * `names[i]` is the extractor of `results[i]`. Pure and deterministic; without IaC routes the input is returned.
 *
 * 1. A template route that code also defines (same method and path, parameter names aside) is the code's route: the
 *    template node and owner edge go, its location is added to the code's node. Exception: the template names a handler
 *    file of ANOTHER service, i.e. both define the route; the stitcher then scopes them as `<id>#<service>`.
 *    A route only a contract (OpenAPI) defines takes the contract's id and keeps the template's owner edge.
 * 2. A route only templates define, in several services (two hosts with the path `/`): `<id>#<service>` each, and client
 *    edges to the bare id are capped at `inferred`, exactly as the stitcher does for code. An ANY route beside code
 *    routes that several services define is scoped too.
 * 3. A client call whose parameter names differ (`/orders/{param}`) and that fits one code route is bound to it here,
 *    because an ANY or prefix route of a template fits it too and would make the stitcher see an ambiguity.
 */
export function reconcileIacRoutes(names: readonly string[], results: ExtractResult[]): ExtractResult[] {
  const iac = (i: number) => IAC_EXTRACTORS.includes(names[i]);
  if (!results.some((r, i) => iac(i) && r.nodes.some(isRoute))) return results;

  interface Def { id: string; service: string }
  const code = new Map<string, Def[]>(); // shape -> code routes
  const contract = new Map<string, Def[]>();
  results.forEach((r, i) => {
    if (iac(i)) return;
    for (const n of r.nodes) {
      if (!isRoute(n) || n.service === "unknown") continue;
      const m = dataOnly(n) ? contract : code;
      const l = m.get(shape(n.id)) ?? [];
      if (!l.some((d) => d.id === n.id && d.service === n.service)) l.push({ id: n.id, service: n.service });
      m.set(shape(n.id), l.sort((a, b) => (a.id + "\0" + a.service < b.id + "\0" + b.service ? -1 : 1)));
    }
  });

  // --- 1. same route as code / contract
  const seenAt = new Map<string, SourceLocation[]>(); // `<code id>\0<service>` -> template locations
  const moved = new Map<string, string | null>(); // `<iac id>\0<service>` -> contract id, or null = dropped
  const kept = new Map<string, Map<string, boolean>>(); // final id -> service -> code-backed
  results.forEach((r, i) => {
    if (!iac(i)) return;
    for (const n of r.nodes) {
      if (!isRoute(n)) continue;
      const same = (m: Map<string, Def[]>) => {
        const all = m.get(shape(n.id)) ?? [];
        const exact = all.filter((d) => d.id === n.id);
        return exact.length || CATCH_ALL.test(n.id) ? exact : all;
      };
      const key = `${n.id}\0${n.service}`;
      const defs = same(code);
      const mine = defs.filter((d) => d.service === n.service);
      const backed = !dataOnly(n);
      const hit = mine[0] ?? (backed ? undefined : defs[0]);
      let id = n.id;
      if (hit) {
        moved.set(key, null);
        const k = `${hit.id}\0${hit.service}`;
        seenAt.set(k, [...(seenAt.get(k) ?? []), ...n.locations.filter((l) => isDataFile(l.file))]);
        continue;
      }
      const other = (defs[0] ?? same(contract)[0])?.id;
      if (other && other !== id) moved.set(key, (id = other));
      const k = kept.get(id) ?? new Map<string, boolean>();
      k.set(n.service, backed || k.get(n.service) === true);
      kept.set(id, k);
    }
  });

  // --- 2. defined by templates of several services only
  const shared = new Map<string, string[]>();
  for (const [id, svcs] of kept) if (svcs.size > 1 && !(code.get(shape(id)) ?? []).some((d) => d.id === id) && [...svcs.values()].includes(false)) shared.set(id, [...svcs.keys()].sort());

  // Code routes of several services get scoped ids in the stitcher, which no longer match by shape. An ANY route beside
  // them would then look like the only candidate for a client call and take it: scope it as well.
  const methodOf = (id: string) => id.slice(5, id.indexOf(":", 5));
  const pathOf = (id: string) => id.slice(id.indexOf(":", 5));
  for (const [id, svcs] of kept) {
    if (!id.includes("{") || code.get(shape(id))?.some((d) => d.id === id)) continue;
    for (const [k, defs] of code) {
      if (pathOf(k) !== pathOf(shape(id)) || (methodOf(k) !== "ANY" && methodOf(id) !== "ANY")) continue;
      if (defs.some((d) => defs.some((o) => o.id === d.id && o.service !== d.service))) shared.set(id, [...svcs.keys()].sort());
    }
  }

  // --- 3. clients that fit exactly one code route
  const iacShapes = new Set([...kept.keys()].map(shape));
  const defined = new Set([...[...code.values(), ...contract.values()].flat().map((d) => d.id), ...kept.keys()]);
  const bound = new Map<string, string>();
  for (const id of uniq(results.flatMap((r, i) => (iac(i) ? [] : r.nodes.filter((n) => isRoute(n) && n.service === "unknown").map((n) => n.id))))) {
    const m = /^http:([A-Z]+):(.*\{.*)$/.exec(id);
    if (!m || defined.has(id)) continue;
    const tail = ":" + shape(m[2]);
    const fits = (k: string) => (m[1] === "ANY" ? pathOf(k) === tail : k === `http:${m[1]}${tail}` || k === `http:ANY${tail}`);
    if (![...iacShapes].some(fits)) continue;
    const cands = [...code, ...contract].filter(([k]) => fits(k)).flatMap(([, d]) => d);
    const ids = uniq(cands.map((d) => d.id));
    // several services defining the one id: the stitcher scopes it, and the call stays unowned
    if (ids.length === 1 && uniq((code.get(shape(ids[0])) ?? []).map((d) => d.service)).length <= 1) bound.set(id, ids[0]);
  }

  return results.map((r, i) => {
    const nodes: CallNode[] = [];
    for (const n of r.nodes) {
      if (!isRoute(n)) nodes.push(n);
      else if (iac(i)) {
        const to = moved.get(`${n.id}\0${n.service}`);
        if (to === null) continue;
        const id = to ?? n.id;
        const label = to ? `${n.meta?.method ?? id.split(":")[1]} ${id.split(":").slice(2).join(":")}` : n.label;
        nodes.push({ ...n, id: shared.has(id) ? `${id}#${n.service}` : id, label });
      } else if (n.service === "unknown" && bound.has(n.id)) continue;
      else {
        const extra = n.service !== "unknown" && !dataOnly(n) ? seenAt.get(`${n.id}\0${n.service}`) : undefined;
        nodes.push(extra ? { ...n, locations: [...n.locations, ...extra] } : n);
      }
    }
    const edges: CallEdge[] = [];
    for (const e of r.edges) {
      if (iac(i) && e.kind === "http_call") {
        const svc = e.target.slice("service:".length);
        const to = moved.get(`${e.source}\0${svc}`);
        if (to === null) continue;
        const id = to ?? e.source;
        const source = shared.has(id) ? `${id}#${svc}` : id;
        edges.push({ ...e, source, id: edgeId(source, e.kind, e.target) });
      } else if (e.kind === "http_call" && bound.has(e.target)) {
        const to = bound.get(e.target)!;
        edges.push({
          ...e,
          id: edgeId(e.source, e.kind, to),
          target: to,
          confidence: e.confidence === "exact" ? "inferred" : e.confidence,
          ambiguityReason: e.ambiguityReason ?? `route parameter names differ: ${e.target} matched to ${to} by path shape`,
        });
      } else if (e.kind === "http_call" && shared.has(e.target)) {
        edges.push({
          ...e,
          confidence: e.confidence === "exact" ? "inferred" : e.confidence,
          ambiguityReason: e.ambiguityReason ?? `route ${e.target.slice(5)} is defined by ${shared.get(e.target)!.join(", ")}; the callee cannot be told apart`,
        });
      } else edges.push(e);
    }
    return { ...r, nodes, edges };
  });
}
