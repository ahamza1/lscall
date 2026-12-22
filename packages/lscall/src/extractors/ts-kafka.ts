import { edgeId, kafkaId } from "../core/canonical.js";
import type { CallEdge, CallNode, Confidence } from "../core/types.js";
import type { ExtractContext, ExtractResult, Extractor, Unresolved } from "./types.js";
import { Node, SyntaxKind, evidenceOf, locOf, propertyOf, resolveString, resolveStringList, serviceNode, tsFiles, type Resolved, nodesOfKind } from "./ts-shared.js";

/**
 * kafkajs extraction.
 * - `producer.send({ topic, messages })`, `producer.sendBatch({ topicMessages: [{ topic }] })`
 *   => edge `service:<producer> --publishes--> kafka:<topic>`
 * - `consumer.subscribe({ topic | topics })`
 *   => edge `kafka:<topic> --consumes--> service:<consumer>`
 * - Unresolvable topic => shared sink node `kafka:<dynamic>` (kind queue, confidence dynamic),
 *   edge with `ambiguityReason`, and an `unresolved` entry.
 */
export const DYNAMIC_KAFKA_ID = "kafka:<dynamic>";

export const tsKafkaExtractor: Extractor = {
  name: "ts-kafka",
  extract(ctx: ExtractContext): ExtractResult {
    const nodes: CallNode[] = [];
    const edges: CallEdge[] = [];
    const unresolved: Unresolved[] = [];
    const files = tsFiles(ctx);

    for (const sf of files) {
      const service = ctx.serviceOf(sf.getFilePath());
      const rel = ctx.relPath(sf.getFilePath());

      const emit = (call: Node, dir: "publishes" | "consumes", r: Resolved | undefined, exprText: string) => {
        const loc = locOf(ctx, call);
        const dynamic = !r || r.problems.length > 0 || !r.text;
        const topic = dynamic ? undefined : r!.text;
        const id = topic === undefined ? DYNAMIC_KAFKA_ID : kafkaId(topic);
        const conf: Confidence = dynamic ? "dynamic" : r!.notes.length ? "inferred" : "exact";
        const reason = dynamic
          ? `topic not statically resolvable (${exprText.slice(0, 60)})${r?.problems.length ? ": " + [...new Set(r.problems)].join("; ") : ""}`
          : r!.notes.length
            ? `topic resolved via ${[...new Set(r!.notes)].join(", ")}`
            : undefined;
        if (dynamic) unresolved.push({ file: rel, line: loc.line, reason: reason! });
        nodes.push({ id, kind: "queue", label: topic ?? "<dynamic>", service: "kafka", groupKey: "kafka", confidence: conf, locations: [] });
        nodes.push(serviceNode(service, loc));
        const svc = `service:${service}`;
        const [source, target] = dir === "publishes" ? [svc, id] : [id, svc];
        edges.push({ id: edgeId(source, dir, target), source, target, kind: dir, confidence: conf, locations: [loc], ambiguityReason: reason, resolvedFrom: evidenceOf(r) });
      };

      for (const call of nodesOfKind(sf, SyntaxKind.CallExpression)) {
        const callee = call.getExpression();
        if (!Node.isPropertyAccessExpression(callee)) continue;
        const arg = call.getArguments()[0];
        if (!arg || !Node.isObjectLiteralExpression(arg)) continue;
        const name = callee.getName();

        if (name === "send" && propertyOf(arg, "messages") !== undefined && arg.getProperty("topic")) {
          const t = propertyOf(arg, "topic")!;
          emit(call, "publishes", resolveString(ctx, t), t.getText());
        } else if (name === "sendBatch") {
          const tm = propertyOf(arg, "topicMessages");
          if (tm && Node.isArrayLiteralExpression(tm)) {
            for (const el of tm.getElements()) {
              const t = Node.isObjectLiteralExpression(el) ? propertyOf(el, "topic") : undefined;
              if (t) emit(call, "publishes", resolveString(ctx, t), t.getText());
            }
          }
        } else if (name === "subscribe") {
          const single = propertyOf(arg, "topic");
          const multi = propertyOf(arg, "topics");
          if (single) {
            if (Node.isRegularExpressionLiteral(single)) emit(call, "consumes", undefined, single.getText());
            else emit(call, "consumes", resolveString(ctx, single), single.getText());
          }
          if (multi) {
            const list = resolveStringList(ctx, multi);
            if (list) {
              for (const r of list) emit(call, "consumes", r, multi.getText());
            } else emit(call, "consumes", undefined, multi.getText());
          }
        }
      }
    }
    return { nodes, edges, filesScanned: files.length, unresolved };
  },
};
