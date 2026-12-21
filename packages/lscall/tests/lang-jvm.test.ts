import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { runScan } from "../src/cli/scan.js";
import { getLanguageFacts } from "../src/extractors/languages/index.js";
import { makeCtx } from "./helpers.js";

async function scan(files: Record<string, string>) {
  const { dir } = makeCtx(files);
  const { graph } = await runScan([dir], join(dir, ".lscall/graph.json"), dir, {});
  return { dir, graph, edges: Object.keys(graph.edgesById).sort() };
}

const POM = (name: string) => `<project><modelVersion>4.0.0</modelVersion><groupId>a</groupId><artifactId>${name}</artifactId></project>`;

describe("jvm: Spring MVC routes", () => {
  it("class prefixes, verb mappings, RequestMapping(method), arrays, constants", async () => {
    const { graph, edges } = await scan({
      "svc/pom.xml": POM("svc"),
      "svc/src/main/java/a/Api.java": [
        "package a;",
        "import org.springframework.web.bind.annotation.*;",
        "@RestController",
        '@RequestMapping(value = {"/v1", "/v2"})',
        "public class Api {",
        '  static final String ITEMS = "/items";',
        "  @GetMapping(ITEMS + \"/{id:\\\\d+}\")",
        "  public String get(@PathVariable String id) { return id; }",
        '  @RequestMapping(path = "/x", method = RequestMethod.POST)',
        "  public void x() {}",
        '  @DeleteMapping(value = {"/a", "/b"})',
        "  public void del() {}",
        '  @RequestMapping(value = "/any")',
        "  public void any() {}",
        "  @PutMapping",
        "  public void root() {}",
        "}",
      ].join("\n"),
    });
    for (const p of ["/v1", "/v2"]) {
      expect(edges).toContain(`http:GET:${p}/items/{id}|http_call|service:svc`);
      expect(edges).toContain(`http:POST:${p}/x|http_call|service:svc`);
      expect(edges).toContain(`http:DELETE:${p}/a|http_call|service:svc`);
      expect(edges).toContain(`http:DELETE:${p}/b|http_call|service:svc`);
      expect(edges).toContain(`http:ANY:${p}/any|http_call|service:svc`);
      expect(edges).toContain(`http:PUT:${p}|http_call|service:svc`);
    }
    const r = graph.nodesById["http:POST:/v1/x"];
    expect(r).toMatchObject({ kind: "route", service: "svc", confidence: "exact", meta: { method: "POST" } });
    expect(r.locations[0]).toMatchObject({ file: "svc/src/main/java/a/Api.java", line: 9 });
    // const-derived route path => inferred (same as the TS extractors)
    expect(graph.nodesById["http:GET:/v1/items/{id}"].confidence).toBe("inferred");
  });

  it("kotlin: @RestController + @GetMapping/@PostMapping", async () => {
    const { edges, graph } = await scan({
      "kt/settings.gradle.kts": 'rootProject.name = "kt-svc"\n',
      "kt/src/main/kotlin/a/Api.kt": [
        "package a",
        "import org.springframework.web.bind.annotation.*",
        "@RestController",
        '@RequestMapping("/k")',
        "class Api {",
        '  @GetMapping("/{id}")',
        "  fun get(@PathVariable id: String): String = id",
        '  @PostMapping(value = ["/p", "/q"])',
        "  fun post() {}",
        "}",
      ].join("\n"),
    });
    expect(edges).toEqual(expect.arrayContaining(["http:GET:/k/{id}|http_call|service:kt", "http:POST:/k/p|http_call|service:kt", "http:POST:/k/q|http_call|service:kt"]));
    expect(graph.nodesById["http:GET:/k/{id}"].confidence).toBe("exact");
    expect(graph.meta.languages).toEqual(["kotlin"]);
  });

  it("feign clients are client calls, not routes", async () => {
    const { edges } = await scan({
      "f/pom.xml": POM("f"),
      "f/src/B.java": [
        "import org.springframework.cloud.openfeign.FeignClient;",
        "import org.springframework.web.bind.annotation.*;",
        '@FeignClient(name = "billing", path = "/billing")',
        "interface BillingApi {",
        '  @PostMapping("/charges") String charge(@RequestBody String body);',
        "}",
      ].join("\n"),
    });
    expect(edges).toContain("service:f|http_call|http:POST:/billing/charges");
    expect(edges.some((e) => e.startsWith("http:POST:/billing/charges|"))).toBe(false);
  });
});

describe("jvm: messaging", () => {
  it("@KafkaListener topics (string, array, const, property), KafkaTemplate.send, ProducerRecord, topicPattern", async () => {
    const { graph, edges } = await scan({
      "m/pom.xml": POM("m"),
      "m/src/main/resources/application.properties": "app.topic=audit.events\n",
      "m/src/main/java/a/L.java": [
        "package a;",
        "import org.springframework.kafka.annotation.KafkaListener;",
        "import org.springframework.kafka.core.KafkaTemplate;",
        "import org.apache.kafka.clients.producer.ProducerRecord;",
        "public class L {",
        '  public static final String T = "t.const";',
        "  private final KafkaTemplate<String, String> kafka;",
        "  L(KafkaTemplate<String, String> kafka) { this.kafka = kafka; }",
        '  @KafkaListener(topics = {"a.one", "a.two"}, groupId = "g")',
        "  void a(String m) {}",
        "  @KafkaListener(topics = T)",
        "  void b(String m) {}",
        '  @KafkaListener(topics = "${app.topic}")',
        "  void c(String m) {}",
        '  @KafkaListener(topicPattern = "x.*")',
        "  void d(String m) {}",
        "  void send(String v) {",
        '    kafka.send("out.literal", v);',
        '    this.kafka.send(new ProducerRecord<>("out.record", v));',
        "    kafka.send(topicFor(v), v);",
        "  }",
        "}",
      ].join("\n"),
    });
    expect(edges).toEqual(
      expect.arrayContaining([
        "kafka:a.one|consumes|service:m",
        "kafka:a.two|consumes|service:m",
        "kafka:t.const|consumes|service:m",
        "kafka:audit.events|consumes|service:m",
        "kafka:<dynamic>|consumes|service:m",
        "service:m|publishes|kafka:out.literal",
        "service:m|publishes|kafka:out.record",
        "service:m|publishes|kafka:<dynamic>",
      ]),
    );
    expect(graph.edgesById["kafka:a.one|consumes|service:m"].confidence).toBe("exact");
    expect(graph.edgesById["kafka:t.const|consumes|service:m"].confidence).toBe("inferred");
    const prop = graph.edgesById["kafka:audit.events|consumes|service:m"];
    expect(prop.confidence).toBe("inferred");
    expect(prop.resolvedFrom).toEqual(["m/src/main/resources/application.properties:1"]);
    expect(prop.ambiguityReason).toContain("spring property app.topic");
    expect(graph.edgesById["kafka:<dynamic>|consumes|service:m"].ambiguityReason).toContain("topicPattern");
  });

  it("kotlin: @KafkaListener(topics = [..]) and constructor-injected KafkaTemplate.send", async () => {
    const { edges } = await scan({
      "k/settings.gradle": "rootProject.name = 'k'\n",
      "k/src/L.kt": [
        "import org.springframework.kafka.annotation.KafkaListener",
        "import org.springframework.kafka.core.KafkaTemplate",
        "class L(private val kafka: KafkaTemplate<String, String>) {",
        "  companion object { const val OUT = \"payments.out\" }",
        '  @KafkaListener(topics = ["payments.settled"], groupId = "g")',
        "  fun on(m: String) { kafka.send(OUT, m) }",
        "}",
      ].join("\n"),
    });
    expect(edges).toEqual(expect.arrayContaining(["kafka:payments.settled|consumes|service:k", "service:k|publishes|kafka:payments.out"]));
  });

  it("@SqsListener / @RabbitListener consumers", async () => {
    const { edges } = await scan({
      "q/pom.xml": POM("q"),
      "q/src/Q.java": [
        "import io.awspring.cloud.sqs.annotation.SqsListener;",
        "import org.springframework.amqp.rabbit.annotation.RabbitListener;",
        "class Q {",
        '  @SqsListener("https://sqs.us-east-1.amazonaws.com/123/order-jobs") void a(String m) {}',
        '  @RabbitListener(queues = "emails") void b(String m) {}',
        "}",
      ].join("\n"),
    });
    expect(edges).toEqual(expect.arrayContaining(["queue:sqs:order-jobs|consumes|service:q", "queue:rabbitmq:emails|consumes|service:q"]));
  });
});

describe("jvm: HTTP clients", () => {
  it("RestTemplate verbs + exchange, WebClient with @Value base (unresolved), inline WebClient.create, RestClient", async () => {
    const { graph, edges } = await scan({
      "c/pom.xml": POM("c"),
      "c/src/C.java": [
        "import org.springframework.beans.factory.annotation.Value;",
        "import org.springframework.http.HttpMethod;",
        "import org.springframework.web.client.RestTemplate;",
        "import org.springframework.web.client.RestClient;",
        "import org.springframework.web.reactive.function.client.WebClient;",
        "class C {",
        "  private final RestTemplate rest = new RestTemplate();",
        "  private final WebClient billing;",
        "  private final RestClient rc;",
        '  @Value("${billing.url}") private String billingUrl;',
        "  C(WebClient.Builder b, RestClient.Builder rb) {",
        "    this.billing = b.baseUrl(billingUrl).build();",
        '    this.rc = rb.baseUrl("http://ledger:80").build();',
        "  }",
        "  void f(String id) {",
        '    rest.getForObject("http://orders/orders/{id}", String.class, id);',
        '    rest.exchange("/orders/" + id, HttpMethod.PUT, null, String.class);',
        '    billing.post().uri("/billing/charges").retrieve();',
        '    WebClient.create("http://x").delete().uri("/things/1").retrieve();',
        '    rc.get().uri("/ledger/entries").retrieve();',
        "  }",
        "}",
      ].join("\n"),
    });
    expect(edges).toEqual(
      expect.arrayContaining([
        "service:c|http_call|http:GET:/orders/{id}",
        "service:c|http_call|http:PUT:/orders/{id}",
        "service:c|http_call|http:POST:/billing/charges",
        "service:c|http_call|http:DELETE:/things/1",
        "service:c|http_call|http:GET:/ledger/entries",
      ]),
    );
    const post = graph.edgesById["service:c|http_call|http:POST:/billing/charges"];
    expect(post.confidence).toBe("inferred");
    expect(post.ambiguityReason).toContain("unresolved Spring property: billing.url");
    expect(post.ambiguityReason).toContain("unresolved base URL prefix ignored");
    expect(graph.edgesById["service:c|http_call|http:DELETE:/things/1"].confidence).toBe("exact");
  });

  it("WebClient base URL from an env var via Spring relaxed binding", async () => {
    const { graph } = await scan({
      "e/pom.xml": POM("e"),
      "e/.env": "ORDERS_URL=http://orders:8000\n",
      "e/src/E.kt": [
        "import org.springframework.web.reactive.function.client.WebClient",
        "class E(@Value(\"\\${orders.url}\") private val url: String) {",
        "  private val client = WebClient.builder().baseUrl(url).build()",
        '  fun f(id: String) = client.get().uri("/orders/{id}", id).retrieve()',
        "}",
      ].join("\n"),
    });
    const e = graph.edgesById["service:e|http_call|http:GET:/orders/{id}"];
    expect(e).toBeDefined();
    expect(e.resolvedFrom).toEqual(["e/.env:1"]);
  });
});

describe("jvm: JPA, gRPC, rule pack", () => {
  it("JPA entities (with/without @Table), Spring Data repository calls across files", async () => {
    const { graph, edges } = await scan({
      "d/pom.xml": POM("d"),
      "d/src/Order.java": "import jakarta.persistence.*;\n@Entity\npublic class OrderLine { @Id Long id; }\n",
      "d/src/Pay.kt": 'import javax.persistence.Entity\nimport javax.persistence.Table\n@Entity @Table(name = "PAYMENTS") class Payment(val id: Long)\n',
      "d/src/Repo.java": "import org.springframework.data.jpa.repository.JpaRepository;\npublic interface PaymentRepository extends JpaRepository<Payment, Long> {}\n",
      "d/src/Svc.java": "class Svc {\n  private final PaymentRepository payments;\n  void f() { payments.findAll(); }\n}\n",
    });
    expect(edges).toEqual(expect.arrayContaining(["service:d|queries|db:sql:orderline", "service:d|queries|db:sql:payments"]));
    expect(graph.edgesById["service:d|queries|db:sql:orderline"]).toMatchObject({ confidence: "inferred", rule: "jvm/jpa-entity" });
    const pay = graph.edgesById["service:d|queries|db:sql:payments"];
    expect(pay.confidence).toBe("exact"); // repository call (exact) merged with the entity mapping (inferred)
    expect(pay.locations.map((l) => l.file).sort()).toEqual(["d/src/Pay.kt", "d/src/Svc.java"]);
  });

  it("gRPC: blocking stub calls, stub fields, with* options, server ImplBase; proto package from the scan", async () => {
    const { graph, edges } = await scan({
      "g/pom.xml": POM("g"),
      "g/src/main/proto/b.proto": "syntax = \"proto3\";\npackage acme.billing;\nservice Billing { rpc Charge (A) returns (B); rpc Refund (A) returns (B); }\n",
      "g/src/Client.java": [
        "import acme.billing.BillingGrpc;",
        "class Client {",
        "  private final BillingGrpc.BillingBlockingStub stub;",
        "  void f() {",
        "    BillingGrpc.newBlockingStub(channel).withDeadlineAfter(1, SECONDS).charge(req);",
        "    stub.refund(req);",
        "    Other.newBlockingStub(channel).charge(req);",
        "  }",
        "}",
      ].join("\n"),
      "g/src/Server.java": [
        "import acme.billing.BillingGrpc;",
        "class Server extends BillingGrpc.BillingImplBase {",
        "  @Override public void charge(A r, StreamObserver<B> o) {}",
        "  private void helper() {}",
        "}",
      ].join("\n"),
      "g/src/Inv.java": "class Inv { void f() { InvoicesGrpc.newStub(ch).issue(r); } }\n",
    });
    expect(edges).toEqual(
      expect.arrayContaining([
        "service:g|rpc_call|grpc:acme.billing.Billing/Charge",
        "service:g|rpc_call|grpc:acme.billing.Billing/Refund",
        "grpc:acme.billing.Billing/Charge|rpc_call|service:g",
        "service:g|rpc_call|grpc:Invoices/Issue",
      ]),
    );
    expect(graph.edgesById["service:g|rpc_call|grpc:acme.billing.Billing/Refund"].confidence).toBe("exact");
    // g also serves Charge (ImplBase): calling it from g is a self-call, demoted by classifyGrpcBoilerplate
    expect(graph.edgesById["service:g|rpc_call|grpc:acme.billing.Billing/Charge"]).toMatchObject({ confidence: "inferred", ambiguityReason: expect.stringMatching(/serves itself/) });
    const inv = graph.edgesById["service:g|rpc_call|grpc:Invoices/Issue"];
    expect(inv.confidence).toBe("inferred");
    expect(inv.ambiguityReason).toContain("no .proto");
    expect(edges.some((e) => e.includes("Helper") || e.includes("Other"))).toBe(false);
  });

  it("rules/jvm.yaml: S3 builder bucket, JdbcTemplate SQL, Stripe, Redis, SQS", async () => {
    const { graph, edges } = await scan({
      "r/pom.xml": POM("r"),
      "r/src/R.java": [
        "import software.amazon.awssdk.services.s3.S3Client;",
        "import software.amazon.awssdk.services.s3.model.PutObjectRequest;",
        "import software.amazon.awssdk.services.sqs.SqsClient;",
        "import software.amazon.awssdk.services.sqs.model.SendMessageRequest;",
        "import org.springframework.jdbc.core.JdbcTemplate;",
        "import org.springframework.data.redis.core.StringRedisTemplate;",
        "import com.stripe.model.PaymentIntent;",
        "class R {",
        "  private final JdbcTemplate jdbc;",
        "  private final StringRedisTemplate redis;",
        "  void f() {",
        "    S3Client s3 = S3Client.create();",
        '    s3.putObject(PutObjectRequest.builder().bucket("order-receipts").key("k").build(), body);',
        '    s3.getObject(b -> b.bucket("archive").key("k"));',
        '    jdbc.query("SELECT * FROM invoices WHERE id = ?", mapper, 1);',
        '    jdbc.update("UPDATE Ledger SET x = 1");',
        '    redis.opsForValue().set("k", "v");',
        "    PaymentIntent.create(params);",
        "    var sqs = SqsClient.builder().build();",
        '    sqs.sendMessage(SendMessageRequest.builder().queueUrl("https://sqs/123/jobs").messageBody("x").build());',
        "  }",
        "}",
      ].join("\n"),
    });
    expect(edges).toEqual(
      expect.arrayContaining([
        "service:r|writes_to|cloud:s3:order-receipts",
        "service:r|reads_from|cloud:s3:archive",
        "service:r|queries|db:sql:invoices",
        "service:r|queries|db:sql:ledger",
        "service:r|queries|db:redis",
        "service:r|http_call|saas:stripe",
        "service:r|publishes|queue:sqs:jobs",
      ]),
    );
    expect(graph.edgesById["service:r|writes_to|cloud:s3:order-receipts"]).toMatchObject({ rule: "jvm/aws-sdk2-s3-write", confidence: "exact", layer: "cloud" });
  });

  it("facts: imports, typed bindings (constructor = type), Kotlin import aliases", async () => {
    const { ctx } = makeCtx({
      "x/pom.xml": POM("x"),
      "x/src/X.java": [
        "import org.springframework.kafka.core.KafkaTemplate;",
        "import org.springframework.web.bind.annotation.*;",
        "class X {",
        "  private final KafkaTemplate<String, String> kafka;",
        '  void f() { this.kafka.send("t", "v"); }',
        "}",
      ].join("\n"),
      "x/src/Y.kt": "import org.springframework.kafka.core.KafkaTemplate as KT\nclass Y(private val k: KT<String, String>)\n",
    });
    const files = await getLanguageFacts(ctx);
    const x = files.find((f) => f.rel.endsWith("X.java"))!;
    expect(x.language).toBe("java");
    expect(x.imports.map((i) => [i.module, i.kind, i.importedName])).toEqual([
      ["org.springframework.kafka.core", "named", "KafkaTemplate"],
      ["org.springframework.web.bind.annotation", "namespace", "*"],
    ]);
    expect(x.bindings.find((b) => b.name === "kafka")).toMatchObject({ module: "org.springframework.kafka.core", ctorName: "KafkaTemplate", origin: "inject" });
    expect(x.calls.map((c) => [c.root, c.calleePath.join("."), c.loc.line])).toEqual([["this.kafka", "send", 5]]);
    const y = files.find((f) => f.rel.endsWith("Y.kt"))!;
    expect(y.language).toBe("kotlin");
    expect(y.bindings.find((b) => b.name === "k")).toMatchObject({ module: "org.springframework.kafka.core", ctorName: "KafkaTemplate", origin: "inject" });
  });
});

describe("jvm: polyglot-estate/java-notify fixture", () => {
  const FIXTURE = resolve(__dirname, "../fixtures/polyglot-estate/java-notify");

  it("emits the estate's canonical ids", async () => {
    const out = join(makeCtx({}).dir, "graph.json");
    const { graph } = await runScan([FIXTURE], out, FIXTURE, {});
    const edges = Object.keys(graph.edgesById).sort();
    expect(graph.nodesById["service:java-notify"]).toBeDefined();
    expect(edges).toEqual(
      expect.arrayContaining([
        "http:POST:/notifications|http_call|service:java-notify",
        "service:java-notify|http_call|http:GET:/orders/{id}",
        "kafka:orders.created|consumes|service:java-notify",
        "kafka:payments.settled|consumes|service:java-notify",
        "service:java-notify|queries|db:sql:notifications",
        "service:java-notify|rpc_call|grpc:billing.Billing/Charge",
      ]),
    );
    expect(graph.nodesById["http:POST:/notifications"]).toMatchObject({ kind: "route", service: "java-notify", confidence: "exact" });
    const orders = graph.edgesById["service:java-notify|http_call|http:GET:/orders/{id}"];
    expect(orders.confidence).toBe("inferred");
    expect(orders.resolvedFrom).toEqual(["src/main/resources/application.yml:5"]);
    expect(graph.edgesById["service:java-notify|rpc_call|grpc:billing.Billing/Charge"].confidence).toBe("exact");
    expect(graph.meta.languages).toEqual(["java", "kotlin"]);
    // no unresolved noise from the fixture
    expect(graph.meta.coverage.unresolvedCount).toBe(0);
  });

  it("is deterministic", async () => {
    const dir = makeCtx({}).dir;
    const a = await runScan([FIXTURE], join(dir, "a.json"), FIXTURE, {});
    const b = await runScan([FIXTURE], join(dir, "b.json"), FIXTURE, {});
    expect(readFileSync(join(dir, "b.json"), "utf8")).toBe(readFileSync(join(dir, "a.json"), "utf8"));
    expect(b.graph.meta.contentDigest).toBe(a.graph.meta.contentDigest);
  });
});
