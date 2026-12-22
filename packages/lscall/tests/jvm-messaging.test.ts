import { describe, expect, it } from "vitest";
import { scanJvm } from "./helpers/jvm.js";

describe("jvm: plain JMS", () => {
  it.each(["javax", "jakarta"])("java, %s.jms: Session producers / consumers, topics, durable subscribers", async (ns) => {
    const { edges } = await scanJvm({
      "j/src/A.java": `import ${ns}.jms.*;
class A {
  static final String AUDIT = "audit";
  private Queue field;
  private MessageProducer keep;
  void init(Session session) throws JMSException { this.field = session.createQueue("from.ctor"); }
  void send(ConnectionFactory cf) throws JMSException {
    Connection connection = cf.createConnection();
    Session session = connection.createSession(false, Session.AUTO_ACKNOWLEDGE);
    Queue queue = session.createQueue("orders?consumer.prefetchSize=1");
    MessageProducer producer = session.createProducer(queue);
    producer.send(session.createTextMessage("x"));
    producer.send(session.createTextMessage("x"), 1, 2, 3L);
    session.createProducer(field).send(null);
    session.createProducer(session.createTopic(AUDIT));
    MessageProducer anon = session.createProducer(null);
    anon.send(session.createQueue("late"), session.createTextMessage("x"));
  }
  void receive(Session session, TopicSession ts) throws JMSException {
    Queue queue = session.createQueue("returns");
    MessageConsumer c = session.createConsumer(queue, "a = 1");
    ts.createSubscriber(ts.createTopic("topic://news"));
    session.createDurableSubscriber(session.createTopic("prices"), "sub");
  }
  void reply(Session session, Message m) throws JMSException { session.createProducer(m.getJMSReplyTo()); }
}
`,
    });
    expect(edges).toEqual([
      "queue:jms:news|consumes|service:j (exact)",
      "queue:jms:prices|consumes|service:j (exact)",
      "queue:jms:returns|consumes|service:j (exact)",
      "service:j|publishes|queue:jms:<dynamic> (dynamic)",
      "service:j|publishes|queue:jms:audit (inferred)",
      "service:j|publishes|queue:jms:from.ctor (exact)",
      "service:j|publishes|queue:jms:late (exact)",
      "service:j|publishes|queue:jms:orders (exact)",
    ]);
  });

  it("JMSContext, @Resource and JNDI destinations, ActiveMQQueue, config values", async () => {
    const { edges } = await scanJvm({
      "j/src/main/resources/application.properties": "queues.bills=billing.in\n",
      "j/src/main/java/A.java": `import jakarta.annotation.Resource;
import jakarta.inject.Inject;
import jakarta.jms.*;
import org.apache.activemq.command.ActiveMQQueue;
import org.eclipse.microprofile.config.inject.ConfigProperty;
class A {
  @Inject JMSContext context;
  @Resource(lookup = "java:/jms/queue/orders") private Queue orders;
  @ConfigProperty(name = "queues.bills") String bills;
  void f(javax.naming.Context jndi) throws Exception {
    context.createProducer().setPriority(3).send(orders, "x");
    JMSProducer p = context.createProducer();
    p.send(context.createQueue(bills), "x");
    p.send(new ActiveMQQueue("native"), "x");
    Topic t = (Topic) jndi.lookup("jms/news.topic");
    context.createConsumer(t);
    context.createConsumer(other());
  }
}
`,
      "k/src/main/kotlin/K.kt": `import jakarta.annotation.Resource
import jakarta.jms.ConnectionFactory
import jakarta.jms.JMSContext
import jakarta.jms.Queue
class K(private val context: JMSContext) {
  @Resource(lookup = "jms/returns")
  private lateinit var returns: Queue
  fun f(cf: ConnectionFactory) {
    val q = context.createQueue("orders.k")
    context.createProducer().send(q, "x")
    context.createConsumer(returns)
    val session = cf.createConnection().createSession(false, 1)
    val producer = session.createProducer(session.createQueue("kt"))
    producer.send(session.createTextMessage("x"))
  }
}
`,
    });
    expect(edges).toEqual([
      "queue:jms:<dynamic>|consumes|service:j (dynamic)",
      "queue:jms:news.topic|consumes|service:j (inferred)",
      "queue:jms:returns|consumes|service:k (inferred)",
      "service:j|publishes|queue:jms:billing.in (inferred)",
      "service:j|publishes|queue:jms:native (exact)",
      "service:j|publishes|queue:jms:orders (inferred)",
      "service:k|publishes|queue:jms:kt (exact)",
      "service:k|publishes|queue:jms:orders.k (exact)",
    ]);
  });

  it("negative: same method names elsewhere", async () => {
    const { edges } = await scanJvm({
      "n/src/N.java": 'import lib.Session;\nclass N { void f(Session session) { session.createProducer(session.createQueue("q")).send("a", "b"); session.createConsumer("q"); } }\n',
    });
    expect(edges).toEqual([]);
  });
});

describe("jvm: @MessageDriven", () => {
  it("java + kotlin: destinationLookup, destination, mappedName, none", async () => {
    const { edges } = await scanJvm({
      "e/src/A.java": `import jakarta.ejb.*;
import jakarta.jms.MessageListener;
@MessageDriven(activationConfig = {
  @ActivationConfigProperty(propertyName = "destinationType", propertyValue = "jakarta.jms.Queue"),
  @ActivationConfigProperty(propertyName = "destinationLookup", propertyValue = "java:/jms/queue/orders")
})
class A implements MessageListener {}
@MessageDriven(activationConfig = @ActivationConfigProperty(propertyName = "destination", propertyValue = "billing.in"))
class B implements MessageListener {}
@MessageDriven(mappedName = "jms/mapped") class C implements MessageListener {}
@MessageDriven class D implements MessageListener {}
`,
      "k/src/K.kt": `import javax.ejb.ActivationConfigProperty
import javax.ejb.MessageDriven
import javax.jms.MessageListener
@MessageDriven(activationConfig = [
  ActivationConfigProperty(propertyName = "destination", propertyValue = "queue/kt"),
  ActivationConfigProperty(propertyName = "destinationType", propertyValue = "javax.jms.Queue")
])
class K : MessageListener {
  fun x() = 1
}
`,
      "n/src/N.java": 'import my.*;\n@MessageDriven(mappedName = "jms/x") class N {}\n',
    });
    expect(edges).toEqual([
      "queue:jms:<dynamic>|consumes|service:e (dynamic)",
      "queue:jms:billing.in|consumes|service:e (exact)",
      "queue:jms:kt|consumes|service:k (inferred)",
      "queue:jms:mapped|consumes|service:e (inferred)",
      "queue:jms:orders|consumes|service:e (inferred)",
    ]);
  });
});

describe("jvm: Camel JMS endpoints", () => {
  it("from / to / toD / @Consume / ProducerTemplate; other schemes ignored", async () => {
    const { edges } = await scanJvm({
      "c/src/main/resources/application.properties": "orders.queue=orders.in\n",
      "c/src/main/java/R.java": `import org.apache.camel.*;
import org.apache.camel.builder.RouteBuilder;
class R extends RouteBuilder {
  ProducerTemplate template;
  public void configure() {
    from("activemq:queue:{{orders.queue}}?concurrentConsumers=5").choice().when(header("x")).to("jms:topic:events").otherwise().to("direct:y", "sjms2:bills").end();
    from("timer:x").toD("jms:queue:\${header.q}").to("file:/tmp").wireTap("amqp:queue:audit");
    from("jms:{{nope}}").to("log:x");
  }
  @Consume("activemq:pojo") public void on(String s) {}
  void f() { template.sendBody("activemq:queue:tpl", "x"); template.sendBody("x"); }
}
`,
      "k/src/main/kotlin/R.kt": `import org.apache.camel.builder.RouteBuilder
class R : RouteBuilder() {
  override fun configure() {
    from("jms:queue:a").to("activemq:queue:b")
  }
}
`,
      "n/src/N.java": 'import my.dsl.*;\nclass N { void f() { from("jms:queue:a").to("jms:queue:b"); } }\n',
    });
    expect(edges).toEqual([
      "queue:jms:<dynamic>|consumes|service:c (dynamic)",
      "queue:jms:a|consumes|service:k (exact)",
      "queue:jms:orders.in|consumes|service:c (inferred)",
      "queue:jms:pojo|consumes|service:c (exact)",
      "service:c|publishes|queue:jms:<dynamic> (dynamic)",
      "service:c|publishes|queue:jms:audit (exact)",
      "service:c|publishes|queue:jms:bills (exact)",
      "service:c|publishes|queue:jms:events (exact)",
      "service:c|publishes|queue:jms:tpl (exact)",
      "service:k|publishes|queue:jms:b (exact)",
    ]);
  });
});

describe("jvm: variants found by probing", () => {
  it("kotlin use { } parameters are the resource", async () => {
    const { edges } = await scanJvm({
      "k/src/J.kt": `import jakarta.jms.*
class J(private val cf: ConnectionFactory) {
  fun f() {
    cf.createConnection().use { conn ->
      conn.createSession(false, 1).use { s ->
        val consumer = s.createConsumer(s.createTopic("in.topic"))
        s.createProducer(s.createQueue("out.q")).apply { send(s.createTextMessage("x")) }
      }
    }
  }
}
`,
      "d/src/D.kt": `import javax.sql.DataSource
class D(private val ds: DataSource) {
  fun f() = ds.connection.use { c ->
    c.prepareStatement("select * from accounts").use { st -> st.executeQuery() }
    c.prepareCall("{call close_day(?)}").use { it.execute() }
  }
}
`,
      "n/src/N.kt": 'import lib.Pool\nclass N(private val pool: Pool) {\n  fun f() = pool.connection.use { c -> c.prepareStatement("select * from nope") }\n}\n',
    });
    expect(edges).toEqual([
      "queue:jms:in.topic|consumes|service:k (exact)",
      "service:d|queries|db:sql:accounts (exact)",
      "service:d|queries|db:sql:proc:close_day (exact)",
      "service:k|publishes|queue:jms:out.q (exact)",
    ]);
  });


  it("ktor: aliased verbs and typed bodies with a path", async () => {
    const { edges } = await scanJvm({
      "k/src/K.kt": `import io.ktor.server.application.Application
import io.ktor.server.routing.routing
import io.ktor.server.routing.post
import io.ktor.server.routing.get as fetch
fun Application.m() {
  routing {
    fetch("/a") { }
    post<Body>("/b") { b -> }
  }
}
`,
    });
    expect(edges).toEqual(["http:GET:/a|http_call|service:k (exact)", "http:POST:/b|http_call|service:k (exact)"]);
  });
});
