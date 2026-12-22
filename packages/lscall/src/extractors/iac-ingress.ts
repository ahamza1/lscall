/**
 * Kubernetes Ingress (networking.k8s.io, extensions/v1beta1), Gateway API HTTPRoute and OpenShift Route.
 *
 * Each host + path rule becomes one route owned by the service behind its backend:
 *   prefix path  `http:ANY:<prefix>/{wildcard}`     exact path  `http:ANY:<path>`     (HTTPRoute `method` replaces ANY)
 * with `meta.host`. A prefix exposes whatever the service serves below it. Those routes are NOT joined with the
 * prefix, since a rewrite may strip it; the prefix node only says who answers there. For a regex path (nginx
 * `/orders(/|$)(.*)`) the literal prefix is used.
 *
 * Backend -> scanned service: k8s Service -> workloads its selector matches -> a service that contains code and has the
 * same name (case and punctuation aside) as the workload, one of its containers or its image. Like the config
 * resolver a prefix matches too (`orders` / `orders-api`), but only at a word boundary, or as `inferred`. Without a
 * workload the backend's own name is tried (`inferred`), and failing that it is the owner's name (`inferred`).
 *
 * Helm templates that are not YAML before rendering, and templated names or paths, are reported once per file.
 */
import { dirname } from "node:path";
import { Out, asList, entries, get, isGenerated, lit, parseYaml, uniq, type Y } from "./iac-shared.js";
import type { ExtractContext, ExtractResult, Extractor } from "./types.js";

const CODE = /\.(?:[cm]?[jt]sx?|py|go|java|kts?|cs|rb|rs)$/;
const KINDS = /\bkind["']?\s*:\s*["']?(?:Ingress|HTTPRoute|Route|List)\b/;
const ANY_KIND = /["']?kind["']?\s*:/;
const WORKLOADS: Record<string, string[]> = {
  Pod: [],
  Deployment: ["spec", "template"],
  StatefulSet: ["spec", "template"],
  DaemonSet: ["spec", "template"],
  ReplicaSet: ["spec", "template"],
  DeploymentConfig: ["spec", "template"],
  Rollout: ["spec", "template"],
};

interface Obj {
  y: Y;
  kind: string;
  group: string;
  name: string;
  ns?: string;
  dir: string;
}
interface Workload extends Obj {
  labels: Map<string, string>;
  names: string[];
}
interface Resolved {
  service: string;
  reason?: string;
}

const str = (y: Y | undefined, ...path: string[]) => get(y, ...path)?.s;
const templated = (s: string | undefined) => s !== undefined && s.includes("{{");
const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
const labelsOf = (y: Y | undefined) => new Map(entries(y).flatMap(([k, v]) => (v.s === undefined ? [] : [[k, v.s] as const])));

/** Whether one name starts with the other: "word" at a `-`/`_`/`.` boundary, "loose" otherwise (>= 3 characters). */
function prefixMatch(a: string, b: string): "word" | "loose" | undefined {
  const [short, long] = norm(a).length <= norm(b).length ? [a, b] : [b, a];
  if (norm(short).length < 3 || !norm(long).startsWith(norm(short))) return undefined;
  return long.toLowerCase().startsWith(short.toLowerCase()) && /^[-_.]/.test(long.slice(short.length)) ? "word" : "loose";
}

/** Literal prefix of a path that may be a regex or glob; `cut` when the pattern goes on inside a segment. */
function literalPrefix(path: string): { path: string; regex: boolean; cut: boolean } {
  const m = /[()[\]*+?|\\^$]|\.(?=[*+])/.exec(path.replace(/^\^/, " "));
  if (!m) return { path, regex: false, cut: false };
  let head = path.slice(0, m.index).replace(/^\^/, "");
  const rest = path.slice(m.index);
  if (rest.startsWith("?")) head = head.slice(0, -1);
  const clean = head === "" || head.endsWith("/") || /^(?:\((?:\?:)?(?:\/|\$)|\/|\*|\$|\?|\.\*)/.test(rest);
  return { path: clean ? head : head.slice(0, head.lastIndexOf("/") + 1), regex: true, cut: !clean };
}

class Cluster {
  services: Obj[] = [];
  workloads: Workload[] = [];
  constructor(private scanned: string[]) {}

  add(o: Obj) {
    if (o.kind === "Service" && o.group === "") this.services.push(o);
    const path = WORKLOADS[o.kind];
    if (!path) return;
    const tpl = get(o.y, ...path);
    const cs = asList(get(tpl, "spec", "containers"));
    const images = cs.map((c) => str(c, "image")).filter((i): i is string => !!i && !templated(i)).map((i) => i.replace(/@.*$/, "").replace(/^.*\//, "").replace(/:.*$/, ""));
    this.workloads.push({ ...o, labels: labelsOf(get(tpl, "metadata", "labels")), names: [o.name, ...cs.flatMap((c) => str(c, "name") ?? []), ...images] });
  }

  /** Scanned service named like one of `names` (in order); a tie resolves to nothing. */
  private match(names: string[]): Resolved | undefined {
    for (const n of names) {
      const same = this.scanned.filter((s) => norm(s) === norm(n));
      if (same.length === 1) return { service: same[0] };
    }
    for (const kind of ["word", "loose"] as const) {
      for (const n of names) {
        const hit = this.scanned.filter((s) => prefixMatch(s, n) === kind);
        if (hit.length === 1) return kind === "word" ? { service: hit[0] } : { service: hit[0], reason: `workload ${n} matched to service ${hit[0]} by name prefix` };
      }
    }
    return undefined;
  }

  resolve(name: string, ns: string | undefined, dir: string): Resolved {
    const sameNs = (o: Obj) => ns === undefined || o.ns === undefined || o.ns === ns;
    const near = (l: Obj[]) => (l.some((o) => o.dir === dir) ? l.filter((o) => o.dir === dir) : l); // the manifest's own overlay first
    const found = new Map<string, Resolved>();
    for (const svc of near(this.services.filter((s) => s.name === name && sameNs(s)))) {
      const selector = [...labelsOf(get(svc.y, "spec", "selector"))];
      if (!selector.length) continue;
      const selected = this.workloads.filter((w) => sameNs(w) && selector.every(([k, v]) => w.labels.get(k) === v));
      for (const w of (selected.some((o) => o.dir === svc.dir) ? selected.filter((o) => o.dir === svc.dir) : selected)) {
        const r = this.match(w.names);
        if (r && !(found.has(r.service) && !found.get(r.service)!.reason)) found.set(r.service, r);
      }
    }
    if (found.size === 1) return [...found.values()][0];
    if (found.size > 1) return { service: name, reason: `backend ${name} selects workloads of several services (${uniq([...found.keys()]).join(", ")})` };
    const direct = this.match([name]);
    if (direct) return { service: direct.service, reason: `backend ${name} matched to service ${direct.service} by name; no workload found for it` };
    return { service: name, reason: `backend ${name} does not match a scanned service` };
  }
}

export const iacIngressExtractor: Extractor = {
  name: "iac-ingress",
  extract(ctx: ExtractContext): ExtractResult {
    const out = new Out();
    const texts = new Map<string, string>();
    for (const file of ctx.files) {
      if (!/\.(?:ya?ml|json|tpl)$/i.test(file) || isGenerated(ctx.relPath(file))) continue;
      try {
        const text = ctx.readText(file);
        if (ANY_KIND.test(text) && /apiVersion/.test(text)) texts.set(file, text);
      } catch {
        /* unreadable file: skip */
      }
    }
    if (![...texts.values()].some((t) => KINDS.test(t))) return out.result();

    const cluster = new Cluster(uniq(ctx.files.filter((f) => CODE.test(f) && !f.endsWith(".d.ts")).map((f) => ctx.serviceOf(f))));
    const rules: Obj[] = [];
    for (const [file, text] of texts) {
      const docs = parseYaml(ctx, file, text);
      if (!docs) {
        if (/^\s*["']?kind["']?\s*:\s*["']?(?:Ingress|HTTPRoute|Route)\b/m.test(text)) {
          out.filesScanned++;
          const why = text.includes("{{") ? "Helm template is not valid YAML before rendering" : "Kubernetes manifest could not be parsed";
          out.gap({ repo: ctx.repo, file: ctx.relPath(file), line: 1, column: 1 }, `${why}; its ingress rules are missing`);
        }
        continue;
      }
      let found = false;
      const visit = (y: Y) => {
        const kind = str(y, "kind");
        const api = str(y, "apiVersion");
        if (!kind || !api) return;
        if (kind === "List") return asList(get(y, "items")).forEach(visit);
        const ns = str(y, "metadata", "namespace");
        const o: Obj = { y, kind, group: api.includes("/") ? api.slice(0, api.indexOf("/")) : "", name: str(y, "metadata", "name") ?? "", ns: templated(ns) ? undefined : ns, dir: dirname(file) };
        cluster.add(o);
        if (
          (kind === "Ingress" && (o.group === "networking.k8s.io" || o.group === "extensions")) ||
          (kind === "HTTPRoute" && o.group === "gateway.networking.k8s.io") ||
          (kind === "Route" && (o.group === "route.openshift.io" || api === "v1"))
        ) {
          rules.push(o);
          found = true;
        }
      };
      docs.forEach(visit);
      if (found) out.filesScanned++;
    }

    const helm = new Set<string>();
    for (const o of rules) {
      const spec = get(o.y, "spec");
      const emit = (method: string, host: string | undefined, path: string, exact: boolean, backend: string | undefined, ns: string | undefined, loc: Y["loc"]) => {
        if (backend === undefined) return;
        if (templated(backend) || templated(path)) {
          if (!helm.has(loc.file)) out.gap(loc, "ingress rule uses Helm values that are only known when rendered");
          helm.add(loc.file);
          return;
        }
        const target = cluster.resolve(backend, templated(ns) ? undefined : ns, o.dir);
        const p = literalPrefix(path);
        const reasons = [target.reason, p.cut ? `path pattern ${path} reduced to its literal prefix` : undefined].filter(Boolean);
        const whole = exact && !p.regex;
        const full = whole ? p.path : `${p.path.replace(/\/+$/, "")}/*`;
        out.route(method, lit(full), { service: target.service }, loc, { host: templated(host) ? undefined : host, reason: reasons.join("; ") || undefined });
      };

      if (o.kind === "Ingress") {
        const name = (b: Y | undefined) => (str(b, "service", "port", "name") === "use-annotation" || str(b, "servicePort") === "use-annotation" ? undefined : (str(b, "service", "name") ?? str(b, "serviceName")));
        const dflt = get(spec, "defaultBackend") ?? get(spec, "backend");
        if (dflt) emit("ANY", undefined, "/", false, name(dflt), o.ns, dflt.loc);
        for (const r of asList(get(spec, "rules"))) {
          for (const p of asList(get(r, "http", "paths"))) {
            emit("ANY", str(r, "host"), str(p, "path") ?? "/", str(p, "pathType") === "Exact", name(get(p, "backend")), o.ns, p.loc);
          }
        }
      } else if (o.kind === "HTTPRoute") {
        const hosts = asList(get(spec, "hostnames")).flatMap((h) => h.s ?? []);
        for (const r of asList(get(spec, "rules"))) {
          const backends = asList(get(r, "backendRefs")).filter((b) => (str(b, "kind") ?? "Service") === "Service" && str(b, "weight") !== "0");
          const matches = asList(get(r, "matches"));
          for (const m of matches.length ? matches : [r]) {
            const path = matches.length ? get(m, "path") : undefined;
            const method = (matches.length ? str(m, "method") : undefined) ?? "ANY";
            for (const b of backends) {
              for (const h of hosts.length ? hosts : [undefined]) emit(method, h, str(path, "value") ?? "/", str(path, "type") === "Exact", str(b, "name"), str(b, "namespace") ?? o.ns, m.loc);
            }
          }
        }
      } else {
        for (const b of [get(spec, "to"), ...asList(get(spec, "alternateBackends"))]) {
          if (b && (str(b, "kind") ?? "Service") === "Service" && str(b, "weight") !== "0") emit("ANY", str(spec, "host"), str(spec, "path") ?? "/", false, str(b, "name"), o.ns, b.loc);
        }
      }
    }
    return out.result();
  },
};
