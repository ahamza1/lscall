import { describe, expect, it } from "vitest";
import { scanJvm, withPart } from "./helpers/jvm.js";

const ids = (edges: string[], re: RegExp) => edges.map((e) => re.exec(e)).filter((m) => !!m).map((m) => `${m[1]} ${m[2]}`).sort();
const jms = (edges: string[]) => ids(edges, /queue:jms:([^|\s]+).*\((\w+)\)$/);

describe("jvm: destinations and names chosen by a branch", () => {
  it("java: JMS destinations", async () => {
    const { edges, graph } = await scanJvm({
      "j/src/J.java": `import jakarta.jms.*;
class J {
  Session s;
  Destination field;
  void ifElse(boolean x) throws Exception { Destination d; if (x) { d = s.createQueue("one"); } else { d = s.createQueue("two"); } s.createProducer(d).send(null); }
  void over(int k) throws Exception { Queue q = s.createQueue("base"); if (k == 1) { q = s.createQueue("special"); } s.createConsumer(q); }
  void name(boolean x) throws Exception { String n = x ? "tern_a" : "tern_b"; Queue q = s.createQueue(n); s.createProducer(q); }
  void part(boolean x, String p) throws Exception { Queue q = s.createQueue("known"); if (x) q = s.createQueue(p); s.createProducer(q); }
  void fld(boolean x) throws Exception { field = s.createQueue("f_a"); if (x) this.field = s.createQueue("f_b"); s.createProducer(field); }
  void again() throws Exception { Queue q = s.createQueue("first"); s.createProducer(q); q = s.createQueue("second"); s.createProducer(q); }
}
`,
    });
    expect(jms(edges)).toEqual(
      ["one inferred", "two inferred", "base inferred", "special inferred", "tern_a inferred", "tern_b inferred", "known inferred", "<dynamic> dynamic", "f_a inferred", "f_b inferred", "first exact", "second exact"].sort(),
    );
    expect(graph.edgesById["service:j|publishes|queue:jms:one"].ambiguityReason).toContain("branch");
  });

  it("kotlin and java: JMS, topics, RabbitMQ", async () => {
    const { edges } = await scanJvm({
      "k/src/K.kt": `import jakarta.jms.Session
import org.springframework.kafka.core.KafkaTemplate
class K(private val s: Session, private val k: KafkaTemplate<String, String>) {
  fun a(x: Boolean) {
    val q = if (x) s.createQueue("one") else s.createQueue("two")
    s.createProducer(q)
    var t = "base"
    if (x) t = "special"
    k.send(t, "v")
    k.send(when { x -> "w1"
      else -> "w2" }, "v")
  }
}
`,
      "j/src/J.java": `import io.nats.client.*;
import io.nats.client.api.*;
import io.temporal.client.*;
import org.springframework.kafka.core.KafkaTemplate;
import org.springframework.amqp.rabbit.core.RabbitTemplate;
import org.springframework.jms.core.JmsTemplate;
import org.apache.kafka.clients.producer.*;
class J {
  KafkaTemplate<String, String> k; RabbitTemplate r; JmsTemplate j; Connection nc; WorkflowClient wc; KafkaProducer<String, String> p;
  void f(boolean x, WorkflowOptions o, byte[] b, String q) throws Exception {
    String t = "t_a"; if (x) t = "t_b";
    k.send(t, "v"); r.convertAndSend(t, "v"); j.convertAndSend(t, "v"); nc.publish(t, b);
    p.send(new ProducerRecord<>(x ? "rec_a" : "rec_b", "v"));
    wc.newUntypedWorkflowStub(x ? "WfA" : "WfB", o);
    ConsumerConfiguration.builder().filterSubject(x ? "s_a" : "s_b").build();
    if (q == null) q = "dflt";
    k.send(q, "v");
  }
}
`,
    });
    expect(ids(edges.filter((e) => e.startsWith("service:k|publishes|kafka")), /kafka:([^|\s]+).*\((\w+)\)$/)).toEqual(["base inferred", "special inferred", "w1 inferred", "w2 inferred"]);
    expect(jms(edges.filter((e) => e.startsWith("service:k")))).toEqual(["one inferred", "two inferred"]);
    const j = edges.filter((e) => e.includes("service:j"));
    expect(ids(j, /kafka:([^|\s]+).*\((\w+)\)$/)).toEqual(["<dynamic> dynamic", "dflt inferred", "rec_a inferred", "rec_b inferred", "t_a inferred", "t_b inferred"]);
    for (const sys of ["rabbitmq", "jms"]) expect(ids(j, new RegExp(`publishes\\|queue:${sys}:([^|\\s]+).*\\((\\w+)\\)$`))).toEqual(["t_a inferred", "t_b inferred"]);
  });

  it("negative: other sessions; a value set in another scope", async () => {
    const { edges } = await scanJvm({
      "n/src/N.java": 'import lib.Session;\nclass N { Session s; void f(boolean x) { Object d = x ? s.createQueue("a") : s.createQueue("b"); s.createProducer(d); } }\n',
      "m/src/M.java": 'import jakarta.jms.*;\nclass M { Session s; void f() throws Exception { Queue q = s.createQueue("mine"); s.createProducer(q); } void g() throws Exception { Queue q = s.createQueue("other"); } }\n',
    });
    expect(withPart(edges, "queue:")).toEqual(["service:m|publishes|queue:jms:mine (exact)"]);
  });
});

describe("jvm: JPA schema", () => {
  it("is part of the table name, for the entity, its repository and SQL alike", async () => {
    const { edges } = await scanJvm({
      "j/src/A.java": `import jakarta.persistence.*;
import org.springframework.data.jpa.repository.JpaRepository;
@Entity @Table(name = "ord", schema = "sales") class Ord {}
@Entity @Table(name = "plain", schema = "dbo") class Plain {}
@Entity @Table(schema = Db.SCHEMA) class Derived {}
class Db { static final String SCHEMA = "crm"; }
interface OrdRepo extends JpaRepository<Ord, Long> {}
class S { OrdRepo repo; java.sql.Connection c; void f() throws Exception { repo.findAll(); c.prepareStatement("select * from sales.ord"); } }
`,
      "k/src/A.kt": 'import jakarta.persistence.*\n@Entity\n@Table(name = "kt", schema = "hr")\nclass Kt\n',
      "n/src/N.java": 'import jakarta.persistence.*;\n@Entity @Table(name = "nos") class Nos {}\n',
    });
    expect([...new Set(edges.map((e) => /db:sql:\S+/.exec(e)?.[0]))].sort()).toEqual(["db:sql:crm.derived", "db:sql:hr.kt", "db:sql:nos", "db:sql:plain", "db:sql:sales.ord"]);
  });
});
