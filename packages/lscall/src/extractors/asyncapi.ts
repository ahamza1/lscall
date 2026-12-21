import { LineCounter, isMap, isScalar, isSeq, parseDocument, type YAMLMap } from "yaml";
import { edgeId, kafkaId, queueId } from "../core/canonical.js";
import type { CallEdge, CallNode, SourceLocation } from "../core/types.js";
import type { ExtractContext, ExtractResult, Extractor, Unresolved } from "./types.js";
import { serviceNode } from "./ts-shared.js";
import { finalize, sortUnresolved } from "./prisma-sql.js";

/**
 * AsyncAPI 2.x/3.x extractor (YAML or JSON with a top-level `asyncapi:` key). Owner = serviceOf(file).
 * - v2: `channels.<ch>.subscribe` => the app PUBLISHES (`service:<owner> --publishes--> channel`);
 *   `channels.<ch>.publish` => the app CONSUMES (`channel --consumes--> service:<owner>`).
 * - v3: `operations.*.action` send => publishes, receive => consumes; channel from `$ref: #/channels/<key>`,
 *   named by the channel `address` (fallback: key).
 * Channel id by server protocol (channel-level `servers` first, else the first server by sorted key):
 * kafka* -> kafka:<ch>; amqp* -> queue:rabbitmq:<ch>; sqs/sns -> queue:sqs|sns:<ch>; else queue:asyncapi:<ch>.
 */

const DATA_EXT = /\.(ya?ml|json)$/i;
const HAS_KEY = /^\s*["']?asyncapi["']?\s*:/m;

type Kind = "publishes" | "consumes";

function channelSystem(protocol: string | undefined): (ch: string) => { id: string; system: string } {
  const p = (protocol ?? "").toLowerCase();
  if (p.startsWith("kafka")) return (ch) => ({ id: kafkaId(ch), system: "kafka" });
  if (p.startsWith("amqp")) return (ch) => ({ id: queueId("rabbitmq", ch), system: "rabbitmq" });
  if (p === "sqs" || p === "sns") return (ch) => ({ id: queueId(p, ch), system: p });
  return (ch) => ({ id: queueId("asyncapi", ch), system: "asyncapi" });
}

function str(m: unknown, key: string): string | undefined {
  if (!isMap(m)) return undefined;
  const v = m.get(key);
  return typeof v === "string" && v ? v : undefined;
}

export const asyncapiExtractor: Extractor = {
  name: "asyncapi",
  extract(ctx: ExtractContext): ExtractResult {
    const nodes: CallNode[] = [];
    const edges: CallEdge[] = [];
    const unresolved: Unresolved[] = [];
    let filesScanned = 0;

    for (const file of ctx.files) {
      if (!DATA_EXT.test(file)) continue;
      let text: string;
      try {
        text = ctx.readText(file);
      } catch {
        continue;
      }
      if (!HAS_KEY.test(text) && !/"asyncapi"\s*:/.test(text)) continue;
      const rel = ctx.relPath(file);
      const lc = new LineCounter();
      let root: unknown;
      let errors = 0;
      try {
        const doc = parseDocument(text, { lineCounter: lc });
        root = doc.contents;
        errors = doc.errors.length;
      } catch {
        errors = 1;
      }
      if (errors || !isMap(root) || root.get("asyncapi") === undefined) {
        if (errors || (isMap(root) && root.has("asyncapi"))) {
          filesScanned++;
          unresolved.push({ file: rel, line: 1, reason: "AsyncAPI document could not be parsed" });
        }
        continue;
      }
      const top = root as YAMLMap;
      filesScanned++;
      const version = String(top.get("asyncapi"));
      const service = ctx.serviceOf(file);
      const owner = `service:${service}`;
      const locAt = (n: { range?: [number, number, number] | null } | null | undefined): SourceLocation => {
        const { line, col } = lc.linePos(n?.range?.[0] ?? 0);
        return { repo: ctx.repo, file: rel, line, column: col };
      };

      // servers: name -> protocol
      const servers = new Map<string, string>();
      const sv = top.get("servers");
      if (isMap(sv)) {
        for (const it of sv.items) if (isScalar(it.key)) servers.set(String(it.key.value), str(it.value, "protocol") ?? "");
      }
      const defaultProto = [...servers.keys()].sort().map((k) => servers.get(k)!).find((p) => p) ?? undefined;
      const protoFor = (channel: unknown): string | undefined => {
        const list = isMap(channel) ? channel.get("servers") : undefined;
        if (isSeq(list)) {
          for (const s of list.items) {
            const name = isScalar(s) ? String(s.value) : str(s, "$ref")?.replace(/^#\/servers\//, "");
            const p = name ? servers.get(name) : undefined;
            if (p) return p;
          }
        }
        return defaultProto;
      };

      const emit = (chName: string, channel: unknown, chLoc: SourceLocation, kind: Kind, opLoc: SourceLocation) => {
        const { id, system } = channelSystem(protoFor(channel))(chName);
        nodes.push({ id, kind: "queue", label: chName, service: system, groupKey: system, confidence: "exact", layer: "messaging", locations: [chLoc] });
        nodes.push({ ...serviceNode(service, opLoc), layer: "domain" });
        const [source, target] = kind === "publishes" ? [owner, id] : [id, owner];
        edges.push({ id: edgeId(source, kind, target), source, target, kind, confidence: "exact", layer: "messaging", locations: [opLoc] });
      };

      const channels = top.get("channels");
      if (version.startsWith("2")) {
        if (!isMap(channels)) continue;
        for (const it of channels.items) {
          if (!isScalar(it.key) || !isMap(it.value)) continue;
          const name = String(it.key.value);
          const chLoc = locAt(it.key);
          for (const op of it.value.items) {
            if (!isScalar(op.key)) continue;
            const k = String(op.key.value);
            if (k === "subscribe") emit(name, it.value, chLoc, "publishes", locAt(op.key));
            else if (k === "publish") emit(name, it.value, chLoc, "consumes", locAt(op.key));
          }
        }
      } else if (version.startsWith("3")) {
        const ops = top.get("operations");
        if (!isMap(ops)) continue;
        for (const it of ops.items) {
          if (!isScalar(it.key) || !isMap(it.value)) continue;
          const op = it.value;
          const action = str(op, "action");
          const opLoc = locAt(it.key);
          const ref = str(op.get("channel"), "$ref");
          const key = ref?.startsWith("#/channels/") ? decodeURIComponent(ref.slice("#/channels/".length).replace(/~1/g, "/").replace(/~0/g, "~")) : undefined;
          const chPair = key !== undefined && isMap(channels) ? channels.items.find((c) => isScalar(c.key) && String(c.key.value) === key) : undefined;
          if (action !== "send" && action !== "receive") {
            unresolved.push({ file: rel, line: opLoc.line, reason: `AsyncAPI operation ${String(it.key.value)} has unknown action ${action ?? "<missing>"}` });
            continue;
          }
          if (!chPair || key === undefined) {
            unresolved.push({ file: rel, line: opLoc.line, reason: `AsyncAPI operation ${String(it.key.value)} channel reference not resolvable: ${ref ?? "<missing>"}` });
            continue;
          }
          const address = str(chPair.value, "address") ?? key;
          emit(address, chPair.value, locAt(chPair.key as never), action === "send" ? "publishes" : "consumes", opLoc);
        }
      } else {
        unresolved.push({ file: rel, line: 1, reason: `unsupported AsyncAPI version ${version}` });
      }
    }

    return { ...finalize(nodes, edges), filesScanned, unresolved: sortUnresolved(unresolved) };
  },
};
