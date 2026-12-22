import type { Resolved } from "../ts-shared.js";
import {
  annotatedFields,
  annotationsOf,
  dynamicMessage,
  importsAny,
  lastSeg,
  message,
  nestedAnnotations,
  stepsOf,
  type Jvm,
} from "./jvm-ast.js";
import { possibleValues, resolveAll, withNote } from "./jvm-branches.js";
import { scopesOf, valueOf } from "./jvm-scope.js";
import { configValue } from "./jvm-config.js";
import type { SyntaxNode } from "./sitter.js";
import type { LangBindingFact } from "./types.js";

/**
 * JMS outside Spring, always `queue:jms:<name>` (Spring's JmsTemplate / @JmsListener live in jvm.ts):
 * - the JMS API (`javax.jms` / `jakarta.jms`): createProducer / createSender / createPublisher(dest),
 *   JMSContext.createProducer().send(dest, ..), createConsumer / createReceiver / createSubscriber /
 *   createDurable* / createShared*(dest). A destination is followed from createQueue / createTopic,
 *   `new ActiveMQQueue(..)`, an `@Resource` field or a JNDI lookup (the last two => inferred);
 * - `@MessageDriven` beans: destinationLookup, destination, mappedName;
 * - Camel endpoints with a JMS scheme in from / to / toD / wireTap / enrich / pollEnrich, ProducerTemplate,
 *   @Consume and @Produce.
 */

const JMS = /^(?:javax|jakarta)\.jms$/;
const JMS_MODULE = /^(?:(?:javax|jakarta)\.jms$|org\.apache\.activemq|org\.apache\.qpid\.jms|org\.messaginghub\.pooled\.jms|com\.ibm\.(?:mq|msg)\b)/;
const DESTINATION_TYPES = new Set(["Queue", "Topic", "Destination"]);
const CREATE_PRODUCER = /^create(?:Producer|Sender|Publisher)$/;
const CREATE_CONSUMER = /^create(?:Consumer|Receiver|Subscriber|DurableSubscriber|DurableConsumer|SharedConsumer|SharedDurableConsumer)$/;

/** Physical destination name: scheme prefixes (`queue://`, `/topic/`) and `?options` removed. */
const destinationName = (s: string) =>
  s
    .trim()
    .replace(/^(?:queue|topic):\/{2,3}/, "")
    .replace(/^\/(?:queue|topic)\//, "")
    .replace(/\?.*$/s, "");

/** `java:/jms/queue/orders`, `java:comp/env/jms/orders`, `jms/orders` -> `orders`. */
const jndiName = (s: string) => lastSeg(destinationName(s).replace(/\./g, "\u0000").replace(/[/:]/g, ".")).replace(/\u0000/g, ".");

function asDestination(r: Resolved, jndi: string | undefined): Resolved {
  return { ...r, text: jndi ? jndiName(r.text) : destinationName(r.text), notes: jndi ? [...r.notes, `JNDI name ${jndi}`] : r.notes };
}

const contains = (outer: SyntaxNode, n: SyntaxNode) => outer.startIndex <= n.startIndex && outer.endIndex >= n.endIndex;

/** Names of a destination expression, one per value a branch may give it; undefined for one that cannot be followed. */
const destinationsOf = (j: Jvm, expr: SyntaxNode, depth = 0): (Resolved | undefined)[] =>
  possibleValues(j.file, expr).flatMap((v) => namesOf(j, v.node, depth).map((r) => r && withNote(r, v.note)));

function namesOf(j: Jvm, expr: SyntaxNode, depth: number): (Resolved | undefined)[] {
  const { file } = j;
  const u = file.unwrap(expr);
  if (file.isCall(u)) {
    const c = file.call(u);
    if (!c?.chain) return [undefined];
    const method = c.chain.path[c.chain.path.length - 1] ?? c.chain.root;
    if (/^create(?:Queue|Topic)$/.test(method) && c.args[0]) return resolveAll(file, c.args[0]).map((r) => asDestination(r, undefined));
    if (/^(?:ActiveMQ|Jms|MQ)(?:Queue|Topic)$/.test(c.typeName ?? method) && c.args.length) return resolveAll(file, c.args[c.args.length - 1]).map((r) => asDestination(r, undefined));
    if (/^(?:lookup|doLookup)$/.test(method) && c.args[0]) {
      return resolveAll(file, c.args[0]).map((r) => asDestination(r, r.text));
    }
    return [undefined];
  }
  const name = /^(?:this\.)?(\w+)$/.exec(u.text)?.[1];
  if (!name || depth > 3) return [undefined];
  const decl = scopesOf(file).lookup(u.text, u);
  const res = annotatedFields(file).find((f) => f.name === name && (!decl?.node || contains(f.node, decl.node)));
  const ann = res?.anns.find((a) => j.unit.is(a, "Resource", /^(?:javax|jakarta)\.annotation$/));
  const jndi = ann && (ann.named.get("lookup") ?? ann.named.get("mappedName") ?? ann.named.get("name"));
  if (jndi) {
    const r = file.resolve(jndi);
    return [asDestination(r, r.text)];
  }
  const v = valueOf(file, u.text, u);
  return v ? destinationsOf(j, v, depth + 1) : [undefined];
}

function jmsApi(j: Jvm): void {
  const { file } = j;
  const isDestination = (n: SyntaxNode) => {
    const ch = file.chain(n);
    const b = ch && !ch.path.length ? j.binding(ch.root, n) : undefined;
    return !!b && JMS.test(b.module) && DESTINATION_TYPES.has(b.ctorName ?? "");
  };
  const emit = (dir: "producers" | "consumers", dest: SyntaxNode, at: SyntaxNode) => {
    for (const r of destinationsOf(j, dest))
      if (r) message(j, dir, "jms", r, dest.text, at, "jms");
      else dynamicMessage(j, dir, "jms", `jms destination not statically resolvable: ${dest.text.slice(0, 80)}`, at, "jms");
  };
  file.walk((n) => {
    if (!file.isCall(n)) return;
    const c = file.call(n);
    const b: LangBindingFact | undefined = c?.chain && j.binding(c.chain.root, n);
    if (!c?.chain || !b || !JMS_MODULE.test(b.module) || !c.chain.path.length) return;
    const method = c.chain.path[c.chain.path.length - 1];
    const dest = c.args[0];
    if (!dest) return;
    if (CREATE_CONSUMER.test(method)) emit("consumers", dest, n);
    else if (CREATE_PRODUCER.test(method)) {
      if (dest.text !== "null") emit("producers", dest, n);
    } else if (/^(?:send|publish)$/.test(method) && c.args.length >= 2) {
      // send(dest, message, ..) of a producer without its own destination; send(message, ..) otherwise
      const created = stepsOf(file, n).steps.find((s) => CREATE_PRODUCER.test(s.name));
      const init = !created && c.chain.path.length === 1 ? valueOf(file, c.chain.root.replace(/^this\./, ""), n) : undefined;
      const from = created ?? (init && stepsOf(file, init).steps.find((s) => CREATE_PRODUCER.test(s.name)));
      const anonymous = b.ctorName === "JMSProducer" || (from ? !from.args[0] || from.args[0].text === "null" : false);
      if (anonymous || isDestination(dest) || destinationsOf(j, dest).some(Boolean)) emit("producers", dest, n);
    }
  });
}

function messageDriven(j: Jvm): void {
  const { file, unit } = j;
  for (const cls of unit.classes()) {
    const mdb = cls.anns.find((a) => unit.is(a, "MessageDriven", /^(?:javax|jakarta)\.ejb$/));
    if (!mdb) continue;
    const config = new Map<string, SyntaxNode>();
    for (const p of nestedAnnotations(file, mdb)) {
      const k = p.named.get("propertyName");
      const v = p.named.get("propertyValue");
      if (k && v) config.set(file.resolve(k).text, v);
    }
    const lookup = config.get("destinationLookup") ?? config.get("destinationJndiName");
    const dest = lookup ?? config.get("destination") ?? mdb.named.get("mappedName");
    if (dest) {
      const r = file.resolve(dest);
      // `destination` is a physical name unless it is spelled like a JNDI path
      const jndi = lookup || !config.has("destination") || /^java:|\//.test(r.text);
      message(j, "consumers", "jms", asDestination(r, jndi ? r.text : undefined), dest.text, cls.node, "ejb-mdb");
    } else if (config.has("destinationType") || cls.supers.some((s) => /(?:^|\.)MessageListener$/.test(s))) {
      dynamicMessage(j, "consumers", "jms", `@MessageDriven ${cls.name} has no destination in the source (deployment descriptor?)`, cls.node, "ejb-mdb");
    }
  }
}

// ------------------------------------------------------------------ Camel

const CAMEL = /^org\.apache\.camel\b/;
const CAMEL_JMS = /^(?:activemq6?|jms|amqp|sjms2?):(?:\/\/)?(?:(?:temp-)?(?:queue|topic):(?:\/\/)?)?(.*)$/s;
const CAMEL_TO = /^(?:to|toD|wireTap|enrich|inOnly|inOut)$/;
const CAMEL_TEMPLATE = /^(?:async)?(?:send|request)(?:Body(?:And(?:Header|Headers|Property))?)?$/i;

/** Destination of a JMS endpoint URI (`{{key:default}}` placeholders expanded); undefined for other components. */
export function camelDestination(j: Jvm, r: Resolved): Resolved | undefined {
  const out: Resolved = { ...r, notes: [...r.notes], problems: [...r.problems], evidence: [...(r.evidence ?? [])] };
  out.text = r.text.replace(/\{\{\??([^}:]+)(?::([^}]*))?\}\}/g, (_m, key: string, dflt: string | undefined) => {
    const v = configValue(j.file, key.trim());
    if (v) {
      out.notes.push(...v.notes);
      out.problems.push(...v.problems);
      out.evidence!.push(...(v.evidence ?? []));
      return v.text;
    }
    if (dflt !== undefined) {
      out.notes.push("fallback default used");
      return dflt;
    }
    out.problems.push(`unresolved Camel property: ${key}`);
    return "${" + key + "}";
  });
  const m = CAMEL_JMS.exec(out.text);
  return m ? { ...out, text: destinationName(m[1]) } : undefined;
}

function camel(j: Jvm): void {
  const { file, unit } = j;
  if (!importsAny(unit, CAMEL)) return;
  const emit = (dir: "producers" | "consumers", uri: SyntaxNode | undefined, at: SyntaxNode) => {
    for (const v of uri && file.view(uri).isStringLike() ? resolveAll(file, uri) : []) {
      const r = camelDestination(j, v);
      if (r) message(j, dir, "jms", r, uri!.text, at, "camel");
    }
  };
  for (const n of file.nodesOfType(j.java ? "method_invocation" : "call_expression")) {
    const c = file.call(n);
    if (!c?.chain) continue;
    const method = c.chain.path[c.chain.path.length - 1] ?? c.chain.root;
    if (method === "from" || method === "pollEnrich") c.args.forEach((a) => emit("consumers", a, n));
    else if (CAMEL_TO.test(method)) c.args.forEach((a) => emit("producers", a, n));
    else if (CAMEL_TEMPLATE.test(method) && /ProducerTemplate$/.test(j.binding(c.chain.root, n)?.ctorName ?? "")) emit("producers", c.args[0], n);
  }
  const uriOf = (anns: ReturnType<typeof annotationsOf>, name: string) => {
    const a = anns.find((x) => unit.is(x, name, CAMEL));
    return a && (a.positional[0] ?? a.named.get("value") ?? a.named.get("uri"));
  };
  for (const cls of unit.classes()) for (const m of cls.methods) emit("consumers", uriOf(annotationsOf(file, m), "Consume"), m);
  for (const f of annotatedFields(file)) emit("producers", uriOf(f.anns, "Produce"), f.node);
}

export function jms(j: Jvm): void {
  jmsApi(j);
  messageDriven(j);
  camel(j);
}
