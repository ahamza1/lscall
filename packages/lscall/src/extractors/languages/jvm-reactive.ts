import { basename } from "node:path";
import type { Resolved } from "../ts-shared.js";
import type { ExtractContext } from "../types.js";
import { jvmIndex } from "./jvm-index.js";
import { annotatedFields, annotationsOf, dynamicMessage, emptyResolved, importsAny, message, openUnit, reportGap, type Ann, type Jvm, type JvmUnit } from "./jvm-ast.js";
import { configKeys, configValue } from "./jvm-config.js";
import { camelDestination } from "./jvm-jms.js";
import type { SyntaxNode } from "./sitter.js";

/**
 * MicroProfile Reactive Messaging / SmallRye (Quarkus messaging): `@Incoming`, `@Outgoing` and `@Channel` on an
 * Emitter (producer) or a Multi / Publisher (consumer).
 *
 * A channel is a local name. `mp.messaging.<incoming|outgoing>.<channel>.connector` decides the system and the
 * connector's own attribute the destination (see CONNECTORS); without that attribute the channel name is the
 * destination, which is the connectors' documented default (=> inferred). A channel without a connector is
 * in-memory when the service has both ends of it. Otherwise Quarkus attaches it to the only connector on the
 * classpath: taken from the build file, else from the configuration; when that is ambiguous the edge is dynamic.
 */

const REACTIVE = /\breactive\.messaging\b/;
type Dir = "incoming" | "outgoing";

const CONNECTORS: Record<string, { system: string; attrs: Record<Dir, string[]> }> = {
  "smallrye-kafka": { system: "kafka", attrs: { incoming: ["topics", "topic"], outgoing: ["topic"] } },
  "smallrye-rabbitmq": { system: "rabbitmq", attrs: { incoming: ["queue.name"], outgoing: ["exchange.name"] } },
  "smallrye-rabbitmq-og": { system: "rabbitmq", attrs: { incoming: ["queue.name"], outgoing: ["exchange.name"] } },
  "smallrye-amqp": { system: "jms", attrs: { incoming: ["address"], outgoing: ["address"] } },
  "smallrye-jms": { system: "jms", attrs: { incoming: ["destination"], outgoing: ["destination"] } },
  "smallrye-mqtt": { system: "mqtt", attrs: { incoming: ["topic"], outgoing: ["topic"] } },
  "smallrye-sqs": { system: "sqs", attrs: { incoming: ["queue"], outgoing: ["queue"] } },
};

interface ChannelRef {
  dir: Dir;
  name: SyntaxNode;
  at: SyntaxNode;
}

function channelsOf(unit: JvmUnit): ChannelRef[] {
  const out: ChannelRef[] = [];
  const value = (a: Ann) => a.positional[0] ?? a.named.get("value");
  for (const cls of unit.classes()) {
    for (const m of cls.methods) {
      for (const a of annotationsOf(unit.file, m)) {
        const dir = unit.is(a, "Incoming", REACTIVE) ? "incoming" : unit.is(a, "Outgoing", REACTIVE) ? "outgoing" : undefined;
        const name = dir && value(a);
        if (name) out.push({ dir, name, at: m });
      }
    }
  }
  for (const f of annotatedFields(unit.file)) {
    const a = f.anns.find((x) => unit.is(x, "Channel", REACTIVE));
    const name = a && value(a);
    if (name) out.push({ dir: /^(?:[\w.]+\.)?(?:Emitter|MutinyEmitter|KafkaTransactions)\b/.test(f.type ?? "") ? "outgoing" : "incoming", name, at: f.node });
  }
  return out;
}

interface ServiceChannels {
  wired: Record<Dir, Set<string>>;
  /** Connectors in the build files. */
  dependencies: string[];
}
const cache = new WeakMap<ExtractContext, Map<string, ServiceChannels>>();

function serviceChannels(j: Jvm): ServiceChannels {
  let m = cache.get(j.ctx);
  if (!m) cache.set(j.ctx, (m = new Map()));
  let s = m.get(j.service);
  if (s) return s;
  s = { wired: { incoming: new Set(), outgoing: new Set() }, dependencies: [] };
  m.set(j.service, s);
  for (const abs of jvmIndex(j.ctx).files.reactiveMessaging.get(j.service) ?? []) {
    if (/[\\/]src[\\/]test[\\/]/.test(abs)) continue;
    const unit = openUnit(j.ctx, abs);
    if (unit) for (const c of channelsOf(unit)) s.wired[c.dir].add(unit.file.resolve(c.name).text);
  }
  const deps = new Set<string>();
  for (const abs of j.ctx.files) {
    if (!/^(?:pom\.xml|build\.gradle(?:\.kts)?)$/.test(basename(abs)) || j.ctx.serviceOf(abs) !== j.service) continue;
    try {
      for (const d of j.ctx.readText(abs).matchAll(/messaging-(kafka|rabbitmq|amqp|jms|mqtt|sqs)\b/g)) deps.add(`smallrye-${d[1]}`);
    } catch {
      /* unreadable build file */
    }
  }
  s.dependencies = [...deps].sort();
  return s;
}

/** The one connector an unconfigured channel can be attached to. */
function defaultConnector(j: Jvm): string | undefined {
  const { dependencies } = serviceChannels(j);
  if (dependencies.length) return dependencies.length === 1 ? dependencies[0] : undefined;
  const found = new Set<string>();
  for (const k of configKeys(j.file)) {
    if (/^mp\.messaging\.(?:incoming|outgoing)\..+\.connector$/.test(k)) found.add(configValue(j.file, k)?.text ?? "");
    const c = /^mp\.messaging\.connector\.(smallrye-[a-z-]+)\./.exec(k)?.[1];
    if (c) found.add(c);
    if (k === "kafka.bootstrap.servers") found.add("smallrye-kafka");
  }
  found.delete("smallrye-in-memory");
  return found.size === 1 ? [...found][0] : undefined;
}

export function reactiveMessaging(j: Jvm): void {
  if (!importsAny(j.unit, REACTIVE) && !(jvmIndex(j.ctx).files.reactiveMessaging.get(j.service) ?? []).includes(j.file.abs)) return;
  for (const c of channelsOf(j.unit)) channel(j, c);
}

function channel(j: Jvm, c: ChannelRef): void {
  const facts = c.dir === "outgoing" ? "producers" : "consumers";
  const name = j.file.resolve(c.name);
  if (name.problems.length) return dynamicMessage(j, facts, "kafka", `channel name not statically resolvable: ${c.name.text.slice(0, 60)}`, c.at, "reactive-messaging");
  const attr = (key: string): Resolved | undefined => configValue(j.file, `mp.messaging.${c.dir}.${name.text}.${key}`);
  const configured = attr("connector");
  const other: Dir = c.dir === "incoming" ? "outgoing" : "incoming";
  if (configured?.text === "smallrye-in-memory") return;
  if (!configured && serviceChannels(j).wired[other].has(name.text)) return; // both ends in this service
  const connector = configured?.text ?? defaultConnector(j);
  if (connector === undefined) return dynamicMessage(j, facts, "kafka", `channel ${name.text} has no connector in the module's configuration`, c.at, "reactive-messaging");
  if (connector === "smallrye-camel") {
    const uri = attr("endpoint-uri");
    const dest = uri && camelDestination(j, uri);
    if (dest) message(j, facts, "jms", dest, name.text, c.at, "reactive-messaging");
    else reportGap(j, `channel ${name.text} uses a Camel endpoint that is not modelled`, c.at, "reactive-messaging");
    return;
  }
  const spec = CONNECTORS[connector];
  if (!spec) return reportGap(j, `channel ${name.text} uses connector ${connector}, which is not modelled`, c.at, "reactive-messaging");

  const via = configured ? configured.notes : [`channel ${name.text} attached to the only connector ${connector}`];
  const evidence = configured?.evidence ?? [];
  if (connector === "smallrye-kafka" && c.dir === "incoming" && attr("pattern")?.text === "true") {
    return dynamicMessage(j, facts, "kafka", `channel ${name.text} subscribes to a topic pattern`, c.at, "reactive-messaging");
  }
  const dest = spec.attrs[c.dir].map(attr).find((v) => v?.text) ?? { ...emptyResolved(name.text), notes: [`no destination configured: channel name ${name.text} used`] };
  const clean = (s: string) => (spec.system === "jms" ? s.replace(/^(?:queue|topic):\/\/|^\/(?:queue|topic)\//, "") : s);
  const names = connector === "smallrye-kafka" && c.dir === "incoming" && !dest.problems.length ? dest.text.split(",") : [dest.text];
  for (const n of names) {
    if (n.trim()) message(j, facts, spec.system, { ...dest, text: clean(n.trim()), notes: [...via, ...dest.notes], evidence: [...evidence, ...(dest.evidence ?? [])] }, name.text, c.at, "reactive-messaging");
  }
}
