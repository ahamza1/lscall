import { describe, expect, it } from "vitest";
import { scanJvm } from "./helpers/jvm.js";

// Alone in its file: an earlier Kotlin scan in the same process would hide a dependency on the parse order.
describe("jvm: java classes implementing kotlin interfaces", () => {
  it("does not depend on file order", async () => {
    const { edges } = await scanJvm({
      "s/src/A.java": 'package a;\nimport z.Api;\nimport z.Topics;\nimport org.springframework.kafka.annotation.KafkaListener;\npublic class A implements Api { public String all() { return ""; } @KafkaListener(topics = Topics.PAY) void on(String s) {} }\n',
      "s/src/Z.kt": 'package z\nimport jakarta.ws.rs.GET\nimport jakarta.ws.rs.Path\n@Path("/kt")\ninterface Api {\n  @GET\n  fun all(): String\n}\nobject Topics {\n  const val PAY = "pay"\n}\n',
    });
    expect(edges).toEqual(["http:GET:/kt|http_call|service:s (exact)", "kafka:pay|consumes|service:s (inferred)"]);
  });
});
