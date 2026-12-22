import { describe, expect, it } from "vitest";
import { reasonOf, routes, scanIac } from "./helpers/iac.js";

// Kubernetes Ingress, Gateway API HTTPRoute and OpenShift Route.

const EXPRESS = (r: string) => `import express from "express"; const a = express(); ${r}`;
const CODE = {
  "services/orders/package.json": '{"name":"orders"}', "services/orders/src/a.ts": EXPRESS('a.get("/:id", h); a.get("/list", h);'),
  "services/web-app/package.json": '{"name":"web-app"}', "services/web-app/src/a.ts": 'fetch("/orders/list");',
};
const workload = (name: string, app = name, container = "main", image = "x/y:1") => `---
apiVersion: v1
kind: Service
metadata: { name: ${name}-svc }
spec: { selector: { app: ${app} }, ports: [{ port: 80 }] }
---
apiVersion: apps/v1
kind: Deployment
metadata: { name: ${name} }
spec: { template: { metadata: { labels: { app: ${app}, tier: x } }, spec: { containers: [{ name: ${container}, image: "${image}" }] } } }
`;
const ingress = (paths: string, extra = "") => `apiVersion: networking.k8s.io/v1
kind: Ingress
metadata: { name: main${extra} }
spec:
  rules:
    - host: shop.example.com
      http:
        paths:
${paths.split("\n").map((l) => `          ${l}`).join("\n")}
`;
const to = (path: string, svc: string, type = "Prefix") => `- { path: '${path}', pathType: ${type}, backend: { service: { name: ${svc}, port: { number: 80 } } } }`;

describe("Ingress", () => {
  it("resolves the backend through selector and workload names", async () => {
    const { graph } = await scanIac({
      ...CODE,
      "k8s/all.yaml": workload("orders-deployment", "o", "orders") + workload("frontend", "frontend", "main", "reg.io/team/web_app:2.1"),
      "k8s/ing.yaml": ingress([to("/orders(/|$)(.*)", "orders-deployment-svc", "ImplementationSpecific"), to("/", "frontend-svc"), to("/healthz", "frontend-svc", "Exact"), to("/x", "gone")].join("\n"), ", annotations: { nginx.ingress.kubernetes.io/rewrite-target: /$2 }"),
    });
    expect(routes(graph).filter((r) => r.includes("ANY"))).toEqual(["ANY /healthz > web-app", "ANY /orders/{wildcard} > orders", "ANY /{wildcard} > web-app", "~ANY /x/{wildcard} > gone"]);
    expect(graph.nodesById["http:ANY:/orders/{wildcard}"].meta).toEqual({ method: "ANY", host: "shop.example.com" });
    expect(Object.keys(graph.nodesById)).not.toContain("http:GET:/orders/{id}"); // no invented joins
    expect(reasonOf(graph, "http:ANY:/x/{wildcard}")).toContain("does not match a scanned service");
  });

  it("v1beta1 and default backends, JSON lists, regex prefixes", async () => {
    const { graph } = await scanIac({
      ...CODE,
      "k8s/w.yaml": workload("orders"),
      "k8s/old.json": JSON.stringify({ apiVersion: "v1", kind: "List", items: [{ apiVersion: "extensions/v1beta1", kind: "Ingress", metadata: { name: "o" }, spec: { backend: { serviceName: "orders-svc", servicePort: 80 }, rules: [{ http: { paths: [{ path: "/api/v1/.*", backend: { serviceName: "orders-svc", servicePort: 80 } }, { path: "/.well-known/*", backend: { serviceName: "orders-svc" } }, { path: "/item-[0-9]+", backend: { serviceName: "orders-svc" } }, { path: "/r", backend: { serviceName: "ssl-redirect", servicePort: "use-annotation" } }] } }] } }] }),
    });
    expect(routes(graph).filter((r) => r.includes("ANY"))).toEqual(["ANY /.well-known/{wildcard} > orders", "ANY /api/v1/{wildcard} > orders", "ANY /{wildcard} > orders"]);
  });

  it("two hosts with one path stay two routes", async () => {
    const { graph } = await scanIac({ ...CODE, "k8s/w.yaml": workload("orders") + workload("web-app"), "k8s/a.yaml": ingress(to("/", "orders-svc")), "k8s/b.yaml": ingress(to("/", "web-app-svc")).replace("shop.", "www.") });
    expect(routes(graph).filter((r) => r.includes("ANY"))).toEqual(["ANY /{wildcard}#orders > orders", "ANY /{wildcard}#web-app > web-app"]);
  });

  it("a prefix route does not make a client's match ambiguous", async () => {
    const files = {
      ...CODE,
      "services/orders/src/b.ts": EXPRESS('a.get("/orders/:id", h);'),
      "services/web-app/src/b.ts": "export const f = (x: string) => fetch(`/orders/${x}`);",
    };
    const edge = "service:web-app|http_call|http:GET:/orders/{id}";
    const before = (await scanIac(files)).graph.edgesById[edge];
    const { graph } = await scanIac({ ...files, "k8s/w.yaml": workload("orders"), "k8s/i.yaml": ingress(to("/orders", "orders-svc")) });
    expect(before).toBeDefined();
    const bare = (e: typeof before) => ({ ...e, locations: e.locations.map((l) => `${l.file}:${l.line}`) });
    expect(bare(graph.edgesById[edge])).toEqual(bare(before));
    expect(graph.nodesById["http:GET:/orders/{id}"].service).toBe("orders");
  });
});

describe("HTTPRoute and OpenShift Route", () => {
  it("hostnames, matches, methods, weights and redirects", async () => {
    const { graph } = await scanIac({
      ...CODE,
      "k8s/w.yaml": workload("orders") + workload("web-app"),
      "k8s/r.yaml": `apiVersion: gateway.networking.k8s.io/v1
kind: HTTPRoute
metadata: { name: r }
spec:
  hostnames: [b.example.com, a.example.com]
  rules:
    - matches: [{ path: { type: PathPrefix, value: /o } }, { path: { type: Exact, value: /one }, method: POST }]
      backendRefs: [{ name: orders-svc, port: 80, weight: 9 }, { name: web-app-svc, port: 80, weight: 0 }]
    - backendRefs: [{ name: web-app-svc, port: 80 }]
    - matches: [{ path: { value: /old } }]
      filters: [{ type: RequestRedirect }]
---
apiVersion: route.openshift.io/v1
kind: Route
metadata: { name: os }
spec: { host: os.example.com, path: /os, to: { kind: Service, name: orders-svc } }
---
apiVersion: serving.knative.dev/v1
kind: Route
metadata: { name: kn }
spec: { path: /knative, to: { kind: Service, name: orders-svc } }
`,
    });
    expect(routes(graph).filter((r) => !r.includes("GET"))).toEqual(["ANY /o/{wildcard} > orders", "ANY /os/{wildcard} > orders", "ANY /{wildcard} > web-app", "POST /one > orders"]);
    expect((graph.nodesById["http:ANY:/o/{wildcard}"].meta as { host?: string }).host).toBe("a.example.com, b.example.com");
  });
});

describe("ingress gaps and negatives", () => {
  it("Helm templates are reported once per file; other kinds are ignored", async () => {
    const { graph, unresolved } = await scanIac({
      ...CODE,
      "chart/templates/ingress.yaml": "{{- if .Values.ingress.enabled }}\napiVersion: networking.k8s.io/v1\nkind: Ingress\nmetadata:\n  name: {{ .Release.Name }}\nspec:\n  rules:\n  {{- range .Values.hosts }}\n    - host: {{ . }}\n  {{- end }}\n{{- end }}\n",
      "chart/templates/quoted.yaml": ingress([to("{{ .Values.path }}", "orders"), to("/y", '"{{ .Values.svc }}"')].join("\n")),
      "chart/templates/deploy.yaml": "apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: {{ .Release.Name }}\n",
      "crd/x.yaml": ingress(to("/crd", "orders")).replace("networking.k8s.io/v1", "example.com/v1"),
      "odd/a.yaml": "apiVersion: networking.k8s.io/v1\nkind: Ingress\nspec: { rules: [1, { http: { paths: [{}, { backend: 2 }] } }] }\n",
    });
    expect(routes(graph).filter((r) => r.includes("ANY"))).toEqual([]);
    expect(unresolved.map((u) => u.file)).toEqual(["chart/templates/ingress.yaml", "chart/templates/quoted.yaml"]);
  });
});
