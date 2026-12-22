import { getTsFacts, type CallFact } from "./ts-facts.js";
import { getOrigins } from "./ts-routers.js";
import { follow, nameOf, Output, queueTarget, type Name } from "./ts-sdk.js";
import { Node } from "./ts-shared.js";
import type { ExtractContext, ExtractResult, Extractor } from "./types.js";

/**
 * STOMP clients -> `queue:jms:<destination>`, the id the JVM (JMS), .NET and Python (stomp.py) extractors use, so the
 * `/queue/`, `/topic/`, `queue://` and `topic://` prefixes are dropped.
 *
 * - @stomp/stompjs: `client.publish({ destination })`, `client.subscribe(destination, cb)`; the older
 *   `Stomp.client|over(...)` client also has `send(destination, headers, body)`.
 * - stompit: `client.send({ destination })`, `client.subscribe({ destination }, cb)`, also on a ChannelFactory channel.
 * - stomp-client: `client.publish(destination, body)`, `client.subscribe(destination, cb)`.
 */
const MODULES = /^(?:@stomp\/stompjs|stompjs|stompit|stomp-client)(?:\/|$)/;
const METHODS: Record<string, "publishes" | "consumes"> = { publish: "publishes", send: "publishes", subscribe: "consumes" };

export const destinationName = (s: string): string =>
  s
    .trim()
    .replace(/^(?:queue|topic):\/{2,3}/, "")
    .replace(/^\/(?:queue|topic)\//, "")
    .replace(/\?.*$/s, "");

export const tsJmsExtractor: Extractor = {
  name: "ts-jms",
  extract(ctx: ExtractContext): ExtractResult {
    const out = new Output(ctx);
    const { files } = getTsFacts(ctx);
    for (const f of files) {
      for (const c of f.calls) {
        const method = c.calleePath[c.calleePath.length - 1] ?? "";
        if (c.isNew || !MODULES.test(c.binding.module) || !Object.hasOwn(METHODS, method)) continue;
        const kind = METHODS[method];
        const name = destinationOf(ctx, c);
        out.link(f.service, kind, queueTarget("jms", "JMS", name.text), name, c.node, kind === "consumes");
      }
    }
    return out.result(files.length);
  },
};

function destinationOf(ctx: ExtractContext, c: CallFact): Name {
  const arg = c.args[0];
  const isObject = arg && Node.isObjectLiteralExpression(follow(ctx, arg));
  const n = nameOf(ctx, isObject ? getOrigins(ctx).option(arg, "destination") : arg, "STOMP destination", c.node);
  return n.confidence === "dynamic" ? n : { ...n, text: destinationName(n.text) };
}
