import { edgeId, kafkaId, queueId } from "../core/canonical.js";
import type { CallEdge, CallNode, Confidence } from "../core/types.js";
import type { ExtractContext, ExtractResult, Extractor, Unresolved } from "./types.js";
import { Node, SyntaxKind, evidenceOf, locOf, propertyOf, resolveString, serviceNode, tsFiles, type Resolved } from "./ts-shared.js";
import type { ClassDeclaration, SourceFile } from "ts-morph";

/**
 * NestJS messaging extraction (HTTP @Controller/@Get routes live in ts-http).
 *
 * 1. @nestjs/microservices
 *    - Consumers: methods decorated `@MessagePattern(p)` / `@EventPattern(p)` => edge `<node> --consumes--> service`.
 *    - Producers: `this.<client>.send(p, data)` / `.emit(p, data)` where `<client>` is a ClientProxy injected via
 *      `@Inject(TOKEN) private client: ClientProxy` (also ClientKafka/ClientRMQ/... types), declared with `@Client({...})`,
 *      or a local `ClientProxyFactory.create({...})` binding => edge `service --publishes--> <node>`.
 *      Request/response `send` and fire-and-forget `emit` share the `publishes` edge kind (the graph models the
 *      message flow, not the reply channel).
 *    - Transport => node id. Producer transport: the `@Client({ transport })` / `ClientProxyFactory.create` config, or the
 *      `ClientsModule.register([{ name: TOKEN, transport, options }])` entry for the injected token (same-service entry
 *      preferred). Consumer transport: `@MessagePattern(p, Transport.X)` second argument, else the service's
 *      `NestFactory.createMicroservice(...)` / `app.connectMicroservice(...)` configs (hybrid apps => one edge per
 *      transport, inferred).
 *        KAFKA => kafka:<p> (same id as the kafkajs extractor)   RMQ   => queue:rabbitmq:<options.queue> (Nest default "default")
 *        REDIS => queue:redis:<p>   NATS => queue:nats:<p>   MQTT => queue:mqtt:<p>
 *        TCP / custom strategy / not resolvable => queue:nest:<p> (inferred unless TCP was explicit)
 *      Object patterns `{ cmd: "sum" }` render as `{cmd:sum}` (keys sorted) so both sides stitch.
 * 2. @nestjs/bullmq and @nestjs/bull (ids identical to the bullmq rules in rules/messaging.yaml)
 *    - `@Processor("q")` / `@Processor({ name: "q" })` class => `queue:bullmq:q --consumes--> service`.
 *    - `@InjectQueue("q") private q: Queue` then `this.q.add(...)` / `addBulk(...)` => `service --publishes--> queue:bullmq:q`.
 *      When the service registers queues via `BullModule.registerQueue(...)` and "q" is not among them, the edge is inferred.
 * Unresolvable patterns/queue names => `<id prefix><dynamic>` sink, confidence dynamic, plus an `unresolved` entry.
 */

const MS_PKG = "@nestjs/microservices";
const BULL_PKGS = new Set(["@nestjs/bullmq", "@nestjs/bull"]);
const CLIENT_TYPE = /^Client(?:Proxy|Kafka|RMQ|Redis|Nats|Mqtt|TCP)$/;

interface TransportCfg {
  /** Upper-case Transport member (KAFKA, RMQ, ...), or undefined when not statically known. */
  transport?: string;
  /** RMQ options.queue. */
  queue?: Resolved;
}

interface Target {
  id: string;
  label: string;
  service: string;
  conf: Confidence;
  reasons: string[];
  rs: (Resolved | undefined)[];
  dynamic: boolean;
}

function importsFrom(sf: SourceFile, pkgs: Set<string> | string): boolean {
  const set = typeof pkgs === "string" ? new Set([pkgs]) : pkgs;
  return sf.getImportDeclarations().some((d) => set.has(d.getModuleSpecifierValue()));
}

function unwrap(n: Node): Node {
  for (;;) {
    if (Node.isParenthesizedExpression(n) || Node.isAsExpression(n) || Node.isNonNullExpression(n) || Node.isSatisfiesExpression(n)) n = n.getExpression();
    else return n;
  }
}

/** Identifier bound to a same-file `const X = { ... }` => that object literal; otherwise the node itself. */
function derefObject(n: Node | undefined): Node | undefined {
  if (!n) return undefined;
  n = unwrap(n);
  if (Node.isIdentifier(n)) {
    const d = n.getSourceFile().getVariableDeclaration(n.getText());
    const init = d?.getInitializer();
    if (init) return unwrap(init);
  }
  return n;
}

/** `Transport.KAFKA` (or a bare `KAFKA` member) => "KAFKA". */
function transportOf(n: Node | undefined): string | undefined {
  if (!n) return undefined;
  const m = /(?:^|\.)([A-Z][A-Z_]*)$/.exec(unwrap(n).getText().trim());
  return m ? m[1] : undefined;
}

function configOf(ctx: ExtractContext, obj: Node | undefined): TransportCfg | undefined {
  const o = derefObject(obj);
  if (!o || !Node.isObjectLiteralExpression(o)) return undefined;
  const t = propertyOf(o, "transport");
  const opts = derefObject(propertyOf(o, "options"));
  const q = opts && Node.isObjectLiteralExpression(opts) ? propertyOf(opts, "queue") : undefined;
  return { transport: t ? transportOf(t) : propertyOf(o, "strategy") ? "CUSTOM" : "TCP", queue: q ? resolveString(ctx, q) : undefined };
}

/** Pattern => key string. Strings resolve via resolveString; objects render as `{k:v,...}` with sorted keys. */
function patternOf(ctx: ExtractContext, n: Node, depth = 0): Resolved {
  const o = derefObject(n)!;
  if (depth < 4 && Node.isObjectLiteralExpression(o)) {
    const out: Resolved = { text: "", notes: [], problems: [], evidence: [] };
    const parts: [string, string][] = [];
    for (const p of o.getProperties()) {
      if (!Node.isPropertyAssignment(p) && !Node.isShorthandPropertyAssignment(p)) {
        out.problems.push("unsupported pattern member");
        continue;
      }
      const v = Node.isPropertyAssignment(p) ? p.getInitializer()! : p.getNameNode();
      const r = patternOf(ctx, v, depth + 1);
      out.notes.push(...r.notes);
      out.problems.push(...r.problems);
      out.evidence!.push(...(r.evidence ?? []));
      parts.push([p.getName().replace(/^["']|["']$/g, ""), r.text]);
    }
    parts.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    out.text = "{" + parts.map(([k, v]) => `${k}:${v}`).join(",") + "}";
    return out;
  }
  if (Node.isNumericLiteral(o) || o.getKind() === SyntaxKind.TrueKeyword || o.getKind() === SyntaxKind.FalseKeyword) {
    return { text: o.getText(), notes: [], problems: [], evidence: [] };
  }
  return resolveString(ctx, n);
}

/** Node id for a pattern on a given transport. */
function targetFor(pattern: Resolved | undefined, cfg: TransportCfg | undefined, patternText: string): Target {
  const reasons: string[] = [];
  const rs: (Resolved | undefined)[] = [pattern];
  const t = cfg?.transport;
  let key: Resolved | undefined = pattern;
  let what = "pattern";
  let mk: (k: string) => string;
  let label: (k: string) => string;
  let service: string;
  if (t === "KAFKA") {
    mk = kafkaId;
    label = (k) => k;
    service = "kafka";
  } else if (t === "RMQ") {
    mk = (k) => queueId("rabbitmq", k);
    label = (k) => `RabbitMQ ${k}`;
    service = "rabbitmq";
    what = "RMQ queue";
    if (cfg!.queue) key = cfg!.queue;
    else {
      key = { text: "default", notes: ["Nest RMQ default queue"], problems: [] };
      reasons.push("RMQ options.queue not set; Nest default queue assumed");
    }
    rs.push(cfg!.queue);
  } else if (t === "REDIS" || t === "NATS" || t === "MQTT") {
    const sys = t.toLowerCase();
    mk = (k) => queueId(sys, k);
    label = (k) => `${t === "REDIS" ? "Redis" : t} ${k}`;
    service = sys;
  } else {
    mk = (k) => queueId("nest", k);
    label = (k) => `Nest ${k}`;
    service = "nest";
    if (t !== "TCP") reasons.push(t ? `transport ${t} not modelled` : "microservice transport not statically resolvable");
  }
  const dynamic = !key || key.problems.length > 0 || !key.text;
  let conf: Confidence = "exact";
  if (dynamic) {
    conf = "dynamic";
    reasons.unshift(`${what} not statically resolvable (${patternText.slice(0, 60)})${key?.problems.length ? ": " + [...new Set(key.problems)].join("; ") : ""}`);
  } else {
    if (key!.notes.length || pattern?.notes.length) reasons.push(`resolved via ${[...new Set([...(pattern?.notes ?? []), ...key!.notes])].join(", ")}`);
    if (reasons.length) conf = "inferred";
  }
  const k = dynamic ? "<dynamic>" : key!.text;
  return { id: mk(k), label: label(k), service, conf, reasons, rs, dynamic };
}

export const tsNestExtractor: Extractor = {
  name: "ts-nest",
  extract(ctx: ExtractContext): ExtractResult {
    const nodes: CallNode[] = [];
    const edges: CallEdge[] = [];
    const unresolved: Unresolved[] = [];
    const files = tsFiles(ctx);

    // ---------------------------------------------------------- pass 1: module-level registries
    /** ClientsModule.register entries: token => configs (with owning service). */
    const clients = new Map<string, { service: string; cfg: TransportCfg }[]>();
    /** service => microservice server configs (createMicroservice / connectMicroservice). */
    const servers = new Map<string, TransportCfg[]>();
    /** service => BullModule.registerQueue names. */
    const bullQueues = new Map<string, Set<string>>();

    for (const sf of files) {
      const service = ctx.serviceOf(sf.getFilePath());
      const ms = importsFrom(sf, MS_PKG) || /createMicroservice|connectMicroservice/.test(sf.getFullText());
      const bull = importsFrom(sf, BULL_PKGS);
      if (!ms && !bull) continue;
      for (const call of sf.getDescendantsOfKind(SyntaxKind.CallExpression)) {
        const callee = call.getExpression();
        if (!Node.isPropertyAccessExpression(callee)) continue;
        const name = callee.getName();
        const recv = callee.getExpression().getText();
        if (ms && recv === "ClientsModule" && (name === "register" || name === "registerAsync")) {
          let list = derefObject(call.getArguments()[0]);
          if (list && Node.isObjectLiteralExpression(list)) list = derefObject(propertyOf(list, "clients"));
          if (!list || !Node.isArrayLiteralExpression(list)) continue;
          for (const el of list.getElements()) {
            const entry = derefObject(el);
            if (!entry || !Node.isObjectLiteralExpression(entry)) continue;
            const nm = propertyOf(entry, "name");
            if (!nm) continue;
            const r = resolveString(ctx, nm);
            if (r.problems.length || !r.text) continue;
            // registerAsync: the config is the object (with `transport`) returned by useFactory.
            const cfgObj = entry.getProperty("transport")
              ? entry
              : entry.getDescendantsOfKind(SyntaxKind.ObjectLiteralExpression).find((o) => o.getProperty("transport"));
            const cfg = configOf(ctx, cfgObj) ?? { transport: undefined };
            const arr = clients.get(r.text) ?? [];
            arr.push({ service, cfg });
            clients.set(r.text, arr);
          }
        } else if (ms && (name === "createMicroservice" || name === "connectMicroservice")) {
          const arg = call.getArguments()[name === "createMicroservice" ? 1 : 0];
          const cfg = configOf(ctx, arg);
          if (!cfg) continue;
          const arr = servers.get(service) ?? [];
          arr.push(cfg);
          servers.set(service, arr);
        } else if (bull && recv === "BullModule" && /^registerQueue(?:Async)?$/.test(name)) {
          const set = bullQueues.get(service) ?? new Set<string>();
          for (const a of call.getArguments()) {
            const o = derefObject(a);
            const nm = o && Node.isObjectLiteralExpression(o) ? propertyOf(o, "name") : undefined;
            const r = nm ? resolveString(ctx, nm) : undefined;
            if (r && !r.problems.length && r.text) set.add(r.text);
          }
          bullQueues.set(service, set);
        }
      }
    }

    // ---------------------------------------------------------- pass 2: edges
    for (const sf of files) {
      const service = ctx.serviceOf(sf.getFilePath());
      const rel = ctx.relPath(sf.getFilePath());
      const ms = importsFrom(sf, MS_PKG);
      const bull = importsFrom(sf, BULL_PKGS);
      if (!ms && !bull) continue;

      const emit = (at: Node, dir: "publishes" | "consumes", t: Target, extra: string[] = []) => {
        const loc = locOf(ctx, at);
        const reasons = [...t.reasons, ...extra];
        let conf = t.conf;
        if (extra.length && conf === "exact") conf = "inferred";
        const reason = reasons.length ? reasons.join("; ") : undefined;
        if (t.dynamic) unresolved.push({ file: rel, line: loc.line, reason: reason! });
        const node: CallNode = { id: t.id, kind: "queue", label: t.label, service: t.service, confidence: conf, locations: [], layer: "messaging" };
        if (t.service === "kafka") node.groupKey = "kafka";
        nodes.push(node);
        nodes.push(serviceNode(service, loc));
        const svc = `service:${service}`;
        const [source, target] = dir === "publishes" ? [svc, t.id] : [t.id, svc];
        const edge: CallEdge = { id: edgeId(source, dir, target), source, target, kind: dir, confidence: conf, locations: [loc], layer: "messaging" };
        if (reason) edge.ambiguityReason = reason;
        const ev = evidenceOf(...t.rs);
        if (ev) edge.resolvedFrom = ev;
        edges.push(edge);
      };

      const bullTarget = (r: Resolved | undefined, text: string): Target => {
        const dynamic = !r || r.problems.length > 0 || !r.text;
        const reasons: string[] = [];
        if (dynamic) reasons.push(`queue name not statically resolvable (${text.slice(0, 60)})${r?.problems.length ? ": " + [...new Set(r.problems)].join("; ") : ""}`);
        else if (r!.notes.length) reasons.push(`queue resolved via ${[...new Set(r!.notes)].join(", ")}`);
        const q = dynamic ? "<dynamic>" : r!.text;
        return { id: queueId("bullmq", q), label: `BullMQ ${q}`, service: "bullmq", conf: dynamic ? "dynamic" : reasons.length ? "inferred" : "exact", reasons, rs: [r], dynamic };
      };

      /** Client config for an injection token (same-service registration preferred). */
      const clientCfg = (token: Resolved | undefined): { cfg?: TransportCfg; extra: string[] } => {
        if (!token || token.problems.length || !token.text) return { extra: ["client injection token not statically resolvable"] };
        const regs = clients.get(token.text) ?? [];
        const own = regs.filter((x) => x.service === service);
        const pick = own.length ? own : regs;
        const kinds = new Set(pick.map((x) => x.cfg.transport ?? "?"));
        if (!pick.length) return { extra: [`no ClientsModule registration found for ${token.text}`] };
        if (kinds.size > 1) return { extra: [`conflicting ClientsModule registrations for ${token.text}`] };
        return { cfg: pick[0].cfg, extra: own.length ? [] : [`ClientsModule registration for ${token.text} found in another service`] };
      };

      for (const cls of sf.getDescendantsOfKind(SyntaxKind.ClassDeclaration) as ClassDeclaration[]) {
        // ---- bull consumers
        if (bull) {
          const proc = cls.getDecorator("Processor");
          if (proc) {
            const a = proc.getArguments()[0];
            const o = a ? derefObject(a) : undefined;
            const nm = o && Node.isObjectLiteralExpression(o) ? propertyOf(o, "name") : a;
            if (nm) emit(proc, "consumes", bullTarget(resolveString(ctx, nm), nm.getText()));
            // `@Processor()` without a name consumes the default queue — not modelled.
          }
        }

        // ---- injected members: this.<name> => client config / bull queue
        const members = new Map<string, { kind: "client"; cfg?: TransportCfg; extra: string[] } | { kind: "queue"; r: Resolved; text: string }>();
        const consider = (name: string, decorators: import("ts-morph").Decorator[], typeText: string) => {
          const injectQ = decorators.find((d) => d.getName() === "InjectQueue");
          if (bull && injectQ) {
            const a = injectQ.getArguments()[0];
            if (a) members.set(name, { kind: "queue", r: resolveString(ctx, a), text: a.getText() });
            return;
          }
          if (!ms) return;
          const client = decorators.find((d) => d.getName() === "Client");
          if (client) {
            members.set(name, { kind: "client", cfg: configOf(ctx, client.getArguments()[0]), extra: [] });
            return;
          }
          const inject = decorators.find((d) => d.getName() === "Inject");
          const typeName = typeText.replace(/<.*$/, "").trim();
          if (inject && inject.getArguments()[0]) {
            const tok = resolveString(ctx, inject.getArguments()[0]);
            if (CLIENT_TYPE.test(typeName) || (!tok.problems.length && clients.has(tok.text))) members.set(name, { kind: "client", ...clientCfg(tok) });
          } else if (CLIENT_TYPE.test(typeName)) {
            members.set(name, { kind: "client", extra: ["ClientProxy provider not traceable to a ClientsModule registration"] });
          }
        };
        for (const ctor of cls.getConstructors())
          for (const p of ctor.getParameters()) consider(p.getName(), p.getDecorators(), p.getTypeNode()?.getText() ?? "");
        for (const p of cls.getProperties()) consider(p.getName(), p.getDecorators(), p.getTypeNode()?.getText() ?? "");

        // ---- microservice consumers
        if (ms) {
          for (const m of cls.getMethods()) {
            for (const d of m.getDecorators()) {
              if (d.getName() !== "MessagePattern" && d.getName() !== "EventPattern") continue;
              const [pa, ta] = d.getArguments();
              const pat = pa ? patternOf(ctx, pa) : undefined;
              const ptext = pa?.getText() ?? `@${d.getName()}()`;
              const explicit = ta && !Node.isObjectLiteralExpression(unwrap(ta)) ? transportOf(ta) : undefined;
              const srv = servers.get(service) ?? [];
              let cfgs: (TransportCfg | undefined)[];
              const extra: string[] = [];
              if (explicit) cfgs = [srv.find((s) => s.transport === explicit) ?? { transport: explicit }];
              else if (srv.length) {
                const uniq = new Map(srv.map((s) => [`${s.transport}|${s.queue?.text ?? ""}`, s]));
                cfgs = [...uniq.values()];
                if (cfgs.length > 1) extra.push("hybrid app: pattern bound on every configured transport");
              } else cfgs = [undefined];
              for (const c of cfgs) {
                const t = targetFor(pat, c, ptext);
                emit(d, "consumes", t, extra);
              }
            }
          }
        }

        // ---- producers: this.<member>.send/emit/add/addBulk
        if (!members.size) continue;
        for (const call of cls.getDescendantsOfKind(SyntaxKind.CallExpression)) {
          const callee = call.getExpression();
          if (!Node.isPropertyAccessExpression(callee)) continue;
          const recv = unwrap(callee.getExpression());
          if (!Node.isPropertyAccessExpression(recv) || recv.getExpression().getKind() !== SyntaxKind.ThisKeyword) continue;
          const mem = members.get(recv.getName());
          if (!mem) continue;
          const name = callee.getName();
          if (mem.kind === "queue") {
            if (name !== "add" && name !== "addBulk") continue;
            const t = bullTarget(mem.r, mem.text);
            const reg = bullQueues.get(service);
            const extra = reg && reg.size && !t.dynamic && !reg.has(mem.r.text) ? [`queue ${mem.r.text} not registered via BullModule.registerQueue`] : [];
            emit(call, "publishes", t, extra);
          } else {
            if (name !== "send" && name !== "emit") continue;
            const a = call.getArguments()[0];
            if (!a) continue;
            const t = targetFor(patternOf(ctx, a), mem.cfg, a.getText());
            emit(call, "publishes", t, mem.extra);
          }
        }
      }

      // ---- local `const client = ClientProxyFactory.create({...}); client.send(...)`
      if (ms) {
        for (const call of sf.getDescendantsOfKind(SyntaxKind.CallExpression)) {
          const callee = call.getExpression();
          if (!Node.isPropertyAccessExpression(callee) || (callee.getName() !== "send" && callee.getName() !== "emit")) continue;
          const recv = unwrap(callee.getExpression());
          if (!Node.isIdentifier(recv)) continue;
          const init = sf.getVariableDeclaration(recv.getText())?.getInitializer();
          const ci = init ? unwrap(init) : undefined;
          if (!ci || !Node.isCallExpression(ci) || ci.getExpression().getText() !== "ClientProxyFactory.create") continue;
          const a = call.getArguments()[0];
          if (!a) continue;
          const cfg = configOf(ctx, ci.getArguments()[0]);
          const t = targetFor(patternOf(ctx, a), cfg, a.getText());
          emit(call, "publishes", t);
        }
      }
    }
    return { nodes, edges, filesScanned: files.length, unresolved };
  },
};
