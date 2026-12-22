import { describe, expect, it } from "vitest";
import { tsEdges } from "./helpers/ts-scan.js";

describe("STOMP", () => {
  it("stompjs, compat client, stompit and stomp-client", async () => {
    expect(
      await tsEdges({
        "src/a.ts": `import { Client as Stomp } from "@stomp/stompjs";
const ORDERS = "/queue/orders";
const client = new Stomp({ brokerURL: "ws://x" });
client.onConnect = () => { client.subscribe("/topic/prices", () => {}); };
client.publish({ destination: "/queue/direct", body: "x" });
client.publish({ destination: ORDERS });
class S { private c = new Stomp(); go(d: string) { this.c.publish({ destination: d }); } }`,
        "src/b.ts": `import { Stomp } from "@stomp/stompjs";\nconst c = Stomp.over(() => new WebSocket("ws://x"));\nc.send("/queue/legacy", {}, "x");`,
        "src/c.js": `const stompit = require("stompit");
stompit.connect({ host: "h" }, (err, client) => {
  const frame = client.send({ destination: "/queue/it" });
  client.subscribe({ destination: "queue://in", ack: "auto" }, () => {});
});`,
        "src/d.js": `const StompClient = require("stomp-client");\nconst c = new StompClient("h", 61613);\nc.connect(() => { c.subscribe("/queue/jobs", () => {}); c.publish("/queue/done", "x"); });`,
      }),
    ).toEqual([
      "publishes queue:jms:<dynamic> ?",
      "publishes queue:jms:direct",
      "publishes queue:jms:done",
      "publishes queue:jms:it",
      "publishes queue:jms:legacy",
      "publishes queue:jms:orders ~",
      "queue:jms:in consumes",
      "queue:jms:jobs consumes",
      "queue:jms:prices consumes",
    ]);
  });
  it("negative", async () => {
    expect(await tsEdges(`import { Client } from "acme";\nconst client = new Client();\nclient.publish({ destination: "/queue/x" });\nclient.subscribe("/queue/x", () => {});`)).toEqual([]);
  });
});
