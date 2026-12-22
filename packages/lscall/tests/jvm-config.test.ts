import { describe, expect, it } from "vitest";
import { buildConfigResolver } from "../src/resolvers/config.js";
import { parseProperties } from "../src/resolvers/properties.js";
import { join } from "node:path";
import { makeCtx } from "./helpers.js";
import { scanJvm } from "./helpers/jvm.js";

const lookup = (files: Record<string, string>, from: string, key: string) => {
  const { ctx, dir } = makeCtx(files);
  const h = buildConfigResolver(ctx).property!(key, join(dir, from));
  return h && `${h.value} @${h.file}:${h.line}`;
};
const P = "<project><artifactId>x</artifactId></project>";

describe("application configuration (application.properties / yml, microprofile-config)", () => {
  it("parses continuations, escapes and separators", () => {
    expect(parseProperties("# c\na=1\nb : two words\nc three\nd=x\\\n   y\ne\\:f=\\u0041\nempty=\n")).toEqual([
      ["a", "1", 2],
      ["b", "two words", 3],
      ["c", "three", 4],
      ["d", "xy", 5],
      ["e:f", "A", 7],
      ["empty", "", 8],
    ]);
  });

  it("profiles: prod beats default, dev/test ignored, others only as a fallback", () => {
    const f = {
      "s/pom.xml": P,
      "s/src/main/resources/application.properties": "a=d\n%prod.a=p\n%dev.a=x\n%dev.only=x\nb=d\n%{prod,staging}.c=multi\n",
      "s/src/main/resources/application-prod.yml": "b: file-prod\n",
      "s/src/main/resources/application-dev.yml": "devfile: x\n",
      "s/src/main/resources/application-docker.yml": "a: docker\ndock: docker\n",
      "s/src/main/resources/META-INF/microprofile-config.properties": "a=mp\nmp=1\n",
      "s/src/test/resources/application.properties": "a=test\nt=test\n",
    };
    const get = (k: string) => lookup(f, "s/src/main/java/A.java", k)?.split(" @")[0];
    expect(["a", "b", "c", "only", "devfile", "dock", "mp", "t"].map(get)).toEqual(["p", "file-prod", "multi", undefined, undefined, "docker", "1", undefined]);
  });

  it("YAML documents activated on a profile, lists, invalid YAML (Maven filtering)", () => {
    const f = {
      "s/pom.xml": P,
      "s/src/main/resources/application.yml": "url: base\nhosts: [h0, h1]\nlocal: base\n---\nspring.config.activate.on-profile: prod\nurl: prod\n---\nspring:\n  config:\n    activate:\n      on-profile: dev\nlocal: dev\n",
      "m/pom.xml": P,
      "m/src/main/resources/application.yml": "app:\n  version: @project.version@\n  url: http://x\n",
    };
    const at = "s/src/main/java/A.java";
    expect([lookup(f, at, "url"), lookup(f, at, "hosts[1]"), lookup(f, at, "local")]).toEqual(["prod @s/src/main/resources/application.yml:6", "h1 @s/src/main/resources/application.yml:2", "base @s/src/main/resources/application.yml:3"]);
    expect(lookup(f, "m/src/main/java/A.java", "app.url")).toBe("http://x @m/src/main/resources/application.yml:3");
  });

  it("scope: only the module containing the source file", () => {
    const f = {
      "a/pom.xml": P,
      "a/src/main/resources/application.properties": "k=a\nonly.a=1\n",
      "b/pom.xml": P,
      "b/src/main/resources/application.properties": "k=b\n",
      "a/sub/pom.xml": P,
      "a/sub/src/main/java/A.java": "class A {}",
    };
    expect(lookup(f, "a/src/main/java/A.java", "k")).toMatch(/^a @/);
    expect(lookup(f, "b/src/main/java/A.java", "k")).toMatch(/^b @/);
    expect(lookup(f, "b/src/main/java/A.java", "only.a")).toBeUndefined();
    expect(lookup(f, "a/sub/src/main/java/A.java", "k")).toBeUndefined();
  });

  it("placeholders: nested, defaults, cycles; constants of other classes", async () => {
    const { edges, graph } = await scanJvm({
      "s/src/main/resources/application.properties": "env=eu\ntopics.orders=${env}.${base:${fallback:orders}}\nloop.a=${loop.b}\nloop.b=${loop.a}\n",
      "s/src/main/java/a/Topics.java": 'package a;\npublic final class Topics { public static final String PAY = "pay"; public static final String REF = "ref"; }\n',
      "s/src/main/java/a/L.java": `package a;
import static a.Topics.REF;
import org.springframework.kafka.annotation.KafkaListener;
class L {
  @KafkaListener(topics = "\${topics.orders}") void a(String s) {}
  @KafkaListener(topics = Topics.PAY) void b(String s) {}
  @KafkaListener(topics = REF) void c(String s) {}
  @KafkaListener(topics = "\${loop.a}") void d(String s) {}
}
`,
      "k/src/main/kotlin/a/T.kt": 'package a\nobject T {\n  const val X = "kt"\n}\n',
      "k/src/main/kotlin/a/L.kt": "package a\nimport org.springframework.kafka.annotation.KafkaListener\nclass L {\n  @KafkaListener(topics = [T.X])\n  fun a(s: String) {}\n}\n",
    });
    expect(edges).toEqual([
      "kafka:<dynamic>|consumes|service:s (dynamic)",
      "kafka:eu.orders|consumes|service:s (inferred)",
      "kafka:kt|consumes|service:k (inferred)",
      "kafka:pay|consumes|service:s (inferred)",
      "kafka:ref|consumes|service:s (inferred)",
    ]);
    expect(graph.edgesById["kafka:<dynamic>|consumes|service:s"].ambiguityReason).toContain("cyclic");
  });

  it("@ConfigProperty (name, default, derived key) and ConfigProvider", async () => {
    const { edges } = await scanJvm({
      "s/src/main/resources/META-INF/microprofile-config.properties": "in.topic=in\na.L.derived=derived\nprovided=provided\n",
      "s/src/main/java/a/L.java": `package a;
import org.apache.kafka.clients.producer.*;
import org.eclipse.microprofile.config.ConfigProvider;
import org.eclipse.microprofile.config.inject.ConfigProperty;
class L {
  @ConfigProperty(name = "in.topic") String in;
  @ConfigProperty(name = "missing", defaultValue = "dflt") String d;
  @ConfigProperty String derived;
  KafkaProducer<String, String> p;
  void f() {
    p.send(new ProducerRecord<>(in, "x"));
    p.send(new ProducerRecord<>(d, "x"));
    p.send(new ProducerRecord<>(derived, "x"));
    p.send(new ProducerRecord<>(ConfigProvider.getConfig().getValue("provided", String.class), "x"));
  }
}
`,
    });
    expect(edges).toEqual(["derived", "dflt", "in", "provided"].map((t) => `service:s|publishes|kafka:${t} (inferred)`));
  });
});

describe("jvm: @Table names", () => {
  it("literal is exact, constant and class-derived are inferred", async () => {
    const { edges } = await scanJvm({
      "s/src/A.java": 'import jakarta.persistence.*;\n@Entity @Table(name = "q_orders") class A {}\n',
      "s/src/B.java": 'import jakarta.persistence.*;\n@Entity @Table(name = B.T) class B { static final String T = "b_tbl"; }\n',
      "s/src/C.java": "import jakarta.persistence.*;\n@Entity class C {}\n",
    });
    expect(edges).toEqual(["service:s|queries|db:sql:b_tbl (inferred)", "service:s|queries|db:sql:c (inferred)", "service:s|queries|db:sql:q_orders (exact)"]);
  });
});
