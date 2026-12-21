import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runScan } from "../src/cli/scan.js";
import { makeCtx } from "./helpers.js";

async function scan(files: Record<string, string>) {
  const { dir } = makeCtx(files);
  const { graph } = await runScan([dir], join(dir, ".lscall/graph.json"), dir, {});
  return { graph, edges: Object.keys(graph.edgesById).sort() };
}

const POM = (name: string) => `<project><modelVersion>4.0.0</modelVersion><groupId>a</groupId><artifactId>${name}</artifactId></project>`;
const java = (lines: string[]) => lines.join("\n");

describe("jvm coverage: Spring AMQP / JMS producers stitch with listeners", () => {
  it("RabbitTemplate 2-arg / 3-arg / default exchange, JmsTemplate + JmsClient, against @RabbitListener / @JmsListener", async () => {
    const { graph, edges } = await scan({
      "prod/pom.xml": POM("prod"),
      "prod/src/P.java": java([
        "import org.springframework.amqp.rabbit.core.RabbitTemplate;",
        "import org.springframework.jms.core.JmsTemplate;",
        "import org.springframework.jms.core.JmsClient;",
        "class P {",
        "  private final RabbitTemplate rabbit;",
        "  private final JmsTemplate jms;",
        "  private final JmsClient jmsClient;",
        "  void f(Object o) {",
        '    rabbit.convertAndSend("emails", o);',
        '    rabbit.convertAndSend("billing-x", "invoice.created", o);',
        '    rabbit.convertAndSend("", "audit", o);',
        "    rabbit.convertAndSend(o);",
        '    jms.convertAndSend("orders.in", o);',
        '    jmsClient.destination("shipments").send(o);',
        '    jms.receive("returns");',
        "  }",
        "}",
      ]),
      "cons/pom.xml": POM("cons"),
      "cons/src/C.java": java([
        "import org.springframework.amqp.rabbit.annotation.RabbitListener;",
        "import org.springframework.jms.annotation.JmsListener;",
        "class C {",
        '  @RabbitListener(queues = "emails") void a(String m) {}',
        '  @JmsListener(destination = "orders.in") void b(String m) {}',
        "}",
      ]),
    });
    expect(edges).toEqual(
      expect.arrayContaining([
        "service:prod|publishes|queue:rabbitmq:emails",
        "queue:rabbitmq:emails|consumes|service:cons",
        "service:prod|publishes|queue:rabbitmq:billing-x",
        "service:prod|publishes|queue:rabbitmq:audit",
        "service:prod|publishes|queue:rabbitmq:<dynamic>",
        "service:prod|publishes|queue:jms:orders.in",
        "queue:jms:orders.in|consumes|service:cons",
        "service:prod|publishes|queue:jms:shipments",
        "queue:jms:returns|consumes|service:prod",
      ]),
    );
    expect(edges).not.toContain("service:prod|publishes|queue:rabbitmq:invoice.created");
    expect(edges).not.toContain("service:prod|publishes|queue:rabbitmq:");
    expect(graph.nodesById["queue:rabbitmq:emails"].kind).toBe("queue");
  });

  it("kotlin RabbitTemplate + JmsTemplate", async () => {
    const { edges } = await scan({
      "k/settings.gradle.kts": 'rootProject.name = "k"\n',
      "k/src/main/kotlin/K.kt": java([
        "import org.springframework.amqp.core.AmqpTemplate",
        "import org.springframework.jms.core.JmsTemplate",
        "class K(private val amqp: AmqpTemplate, private val jms: JmsTemplate) {",
        '  fun f(o: Any) { amqp.convertAndSend("ex-k", "rk", o); jms.convertAndSend("dest-k", o) }',
        "}",
      ]),
    });
    expect(edges).toEqual(expect.arrayContaining(["service:k|publishes|queue:rabbitmq:ex-k", "service:k|publishes|queue:jms:dest-k"]));
  });
});

describe("jvm coverage: LLM SDKs", () => {
  it("anthropic-java, openai-java, Azure OpenAI, Gemini, Bedrock", async () => {
    const { edges, graph } = await scan({
      "ai/pom.xml": POM("ai"),
      "ai/src/A.java": java([
        "import com.anthropic.client.AnthropicClient;",
        "import com.anthropic.client.okhttp.AnthropicOkHttpClient;",
        "import com.openai.client.OpenAIClient;",
        "import com.openai.client.okhttp.OpenAIOkHttpClient;",
        "import com.google.genai.Client;",
        "import software.amazon.awssdk.services.bedrockruntime.BedrockRuntimeClient;",
        "class A {",
        "  void f(Object p) {",
        "    AnthropicClient claude = AnthropicOkHttpClient.fromEnv();",
        "    claude.messages().create(p);",
        "    OpenAIClient oai = OpenAIOkHttpClient.fromEnv();",
        "    oai.chat().completions().create(p);",
        "    Client gem = new Client();",
        '    gem.models.generateContent("gemini-2.0-flash", "hi", null);',
        "    BedrockRuntimeClient br = BedrockRuntimeClient.create();",
        "    br.converse(p);",
        "  }",
        "}",
      ]),
      "ai/src/Z.java": java([
        "import com.azure.ai.openai.OpenAIClient;",
        "class Z {",
        "  private final OpenAIClient az;",
        '  void g(Object o) { az.getChatCompletions("gpt-4o", o); }',
        "}",
      ]),
      "ai/src/N.java": java(["import com.anthropic.models.messages.MessageCreateParams;", "class N { Object p = MessageCreateParams.builder().build(); }"]),
    });
    expect(edges).toEqual(
      expect.arrayContaining([
        "service:ai|http_call|saas:anthropic",
        "service:ai|http_call|saas:openai",
        "service:ai|http_call|saas:gemini",
        "service:ai|http_call|saas:bedrock",
        "service:ai|http_call|saas:azure-openai",
      ]),
    );
    expect(graph.edgesById["service:ai|http_call|saas:azure-openai"].rule).toBe("jvm/azure-openai-java");
    // the params builder alone is not an API call
    expect(graph.edgesById["service:ai|http_call|saas:anthropic"].locations.every((l) => l.file.endsWith("A.java"))).toBe(true);
  });
});

describe("jvm coverage: AWS SDK v2", () => {
  it("Lambda, SNS, DynamoDB (client + enhanced), Secrets Manager, EventBridge, Kinesis, Firehose", async () => {
    const { edges } = await scan({
      "aws/pom.xml": POM("aws"),
      "aws/src/W.java": java([
        "import software.amazon.awssdk.services.lambda.LambdaClient;",
        "import software.amazon.awssdk.services.lambda.model.InvokeRequest;",
        "import software.amazon.awssdk.services.sns.SnsClient;",
        "import software.amazon.awssdk.services.sns.model.PublishRequest;",
        "import software.amazon.awssdk.services.dynamodb.DynamoDbClient;",
        "import software.amazon.awssdk.services.dynamodb.model.GetItemRequest;",
        "import software.amazon.awssdk.enhanced.dynamodb.DynamoDbEnhancedClient;",
        "import software.amazon.awssdk.enhanced.dynamodb.DynamoDbTable;",
        "import software.amazon.awssdk.enhanced.dynamodb.TableSchema;",
        "import software.amazon.awssdk.services.secretsmanager.SecretsManagerClient;",
        "import software.amazon.awssdk.services.secretsmanager.model.GetSecretValueRequest;",
        "import software.amazon.awssdk.services.eventbridge.EventBridgeClient;",
        "import software.amazon.awssdk.services.eventbridge.model.PutEventsRequest;",
        "import software.amazon.awssdk.services.eventbridge.model.PutEventsRequestEntry;",
        "import software.amazon.awssdk.services.kinesis.KinesisClient;",
        "import software.amazon.awssdk.services.kinesis.model.PutRecordRequest;",
        "import software.amazon.awssdk.services.firehose.FirehoseClient;",
        "class W {",
        "  void f(Object x) {",
        "    LambdaClient lambda = LambdaClient.create();",
        '    lambda.invoke(InvokeRequest.builder().functionName("resize-image").payload(x).build());',
        "    SnsClient sns = SnsClient.create();",
        '    sns.publish(PublishRequest.builder().topicArn("arn:aws:sns:us-east-1:1:order-events").message("m").build());',
        "    DynamoDbClient ddb = DynamoDbClient.create();",
        '    ddb.getItem(GetItemRequest.builder().tableName("Customers").build());',
        '    ddb.putItem(b -> b.tableName("Carts").item(null));',
        "    DynamoDbEnhancedClient enh = DynamoDbEnhancedClient.create();",
        '    DynamoDbTable<Object> invoices = enh.table("Invoices", TableSchema.fromBean(Object.class));',
        "    invoices.putItem(x);",
        '    enh.table("Sessions", null).getItem(x);',
        "    SecretsManagerClient sm = SecretsManagerClient.create();",
        '    sm.getSecretValue(GetSecretValueRequest.builder().secretId("prod/db").build());',
        "    EventBridgeClient eb = EventBridgeClient.create();",
        '    eb.putEvents(PutEventsRequest.builder().entries(PutEventsRequestEntry.builder().eventBusName("orders-bus").detail("{}").build()).build());',
        '    eb.putEvents(r -> r.entries(e -> e.source("s").detail("{}")));',
        "    KinesisClient kin = KinesisClient.create();",
        '    kin.putRecord(PutRecordRequest.builder().streamName("clicks").partitionKey("p").build());',
        '    kin.putRecord(b -> b.streamARN("arn:aws:kinesis:us-east-1:1:stream/views"));',
        "    FirehoseClient fh = FirehoseClient.create();",
        '    fh.putRecord(b -> b.deliveryStreamName("audit-delivery"));',
        "  }",
        "}",
      ]),
    });
    expect(edges).toEqual(
      expect.arrayContaining([
        "service:aws|http_call|cloud:lambda:resize-image",
        "service:aws|publishes|queue:sns:order-events",
        "service:aws|reads_from|db:dynamodb:customers",
        "service:aws|writes_to|db:dynamodb:carts",
        "service:aws|writes_to|db:dynamodb:invoices",
        "service:aws|reads_from|db:dynamodb:sessions",
        "service:aws|uses|cloud:secretsmanager:prod/db",
        "service:aws|publishes|queue:eventbridge:orders-bus",
        "service:aws|publishes|queue:eventbridge:default",
        "service:aws|publishes|queue:kinesis:clicks",
        "service:aws|publishes|queue:kinesis:views",
        "service:aws|publishes|queue:firehose:audit-delivery",
      ]),
    );
  });
});

describe("jvm coverage: RabbitMQ Java client, MongoDB", () => {
  it("basicPublish (named / default exchange), basicConsume", async () => {
    const { edges } = await scan({
      "rq/pom.xml": POM("rq"),
      "rq/src/R.java": java([
        "import com.rabbitmq.client.Channel;",
        "import com.rabbitmq.client.Connection;",
        "import com.rabbitmq.client.ConnectionFactory;",
        "class R {",
        "  void f(byte[] body) throws Exception {",
        "    ConnectionFactory factory = new ConnectionFactory();",
        "    Connection conn = factory.newConnection();",
        "    Channel ch = conn.createChannel();",
        '    ch.basicPublish("events-x", "a.b", null, body);',
        '    ch.basicPublish("", "work-q", null, body);',
        '    ch.basicConsume("inbox", true, (t, d) -> {}, t -> {});',
        "  }",
        "}",
      ]),
      "rk/settings.gradle.kts": 'rootProject.name = "rk"\n',
      "rk/src/main/kotlin/R.kt": java([
        "import com.rabbitmq.client.ConnectionFactory",
        "fun f(body: ByteArray) {",
        "  val ch = ConnectionFactory().newConnection().createChannel()",
        '  ch.basicPublish("", "work-q", null, body)',
        "}",
      ]),
    });
    expect(edges).toEqual(
      expect.arrayContaining([
        "service:rq|publishes|queue:rabbitmq:events-x",
        "service:rq|publishes|queue:rabbitmq:work-q",
        "queue:rabbitmq:inbox|consumes|service:rq",
        "service:rk|publishes|queue:rabbitmq:work-q",
      ]),
    );
    expect(edges).not.toContain("service:rq|publishes|queue:rabbitmq:a.b");
    expect(edges.some((e) => e.endsWith("queue:rabbitmq:"))).toBe(false);
  });

  it("driver collections (bound + chained), Spring Data MongoRepository (@Document) not db:sql, MongoTemplate", async () => {
    const { edges, graph } = await scan({
      "m/pom.xml": POM("m"),
      "m/src/User.java": java([
        "import org.springframework.data.mongodb.core.mapping.Document;",
        '@Document(collection = "app_users")',
        "public class User { String id; }",
      ]),
      "m/src/Order.java": java(["public class Order { String id; }"]),
      "m/src/UserRepository.java": java([
        "import org.springframework.data.mongodb.repository.MongoRepository;",
        "public interface UserRepository extends MongoRepository<User, String> {}",
      ]),
      "m/src/OrderRepository.java": java([
        "import org.springframework.data.mongodb.repository.ReactiveMongoRepository;",
        "public interface OrderRepository extends ReactiveMongoRepository<Order, String> {}",
      ]),
      "m/src/S.java": java([
        "import com.mongodb.client.MongoClient;",
        "import com.mongodb.client.MongoClients;",
        "import com.mongodb.client.MongoCollection;",
        "import com.mongodb.client.MongoDatabase;",
        "import org.bson.Document;",
        "import org.springframework.data.mongodb.core.MongoTemplate;",
        "class S {",
        "  private final UserRepository users;",
        "  private final OrderRepository orders;",
        "  private final MongoTemplate tpl;",
        "  void f(Object q, Object doc) {",
        '    MongoClient client = MongoClients.create("mongodb://localhost");',
        '    MongoDatabase db = client.getDatabase("shop");',
        '    MongoCollection<Document> carts = db.getCollection("carts");',
        "    carts.insertOne(new Document());",
        '    db.getCollection("Products").find();',
        '    users.findById("1");',
        "    orders.save(doc);",
        "    tpl.find(q, User.class);",
        '    tpl.insert(doc, "audit_log");',
        "  }",
        "}",
      ]),
    });
    expect(edges).toEqual(
      expect.arrayContaining([
        "service:m|writes_to|db:mongo:carts",
        "service:m|reads_from|db:mongo:products",
        "service:m|queries|db:mongo:app_users",
        "service:m|queries|db:mongo:order",
        "service:m|reads_from|db:mongo:app_users",
        "service:m|writes_to|db:mongo:audit_log",
      ]),
    );
    expect(edges.filter((e) => e.includes("db:sql:"))).toEqual([]);
    expect(graph.nodesById["db:mongo:app_users"].confidence).toBe("exact");
    // Order has no @Document in the scan -> inferred
    expect(graph.edgesById["service:m|queries|db:mongo:order"].confidence).toBe("inferred");
  });

  it("kotlin: val collection = database.getCollection(..)", async () => {
    const { edges } = await scan({
      "mk/settings.gradle.kts": 'rootProject.name = "mk"\n',
      "mk/src/main/kotlin/M.kt": java([
        "import com.mongodb.client.MongoDatabase",
        "class M(private val db: MongoDatabase) {",
        '  fun f() { val events = db.getCollection("events"); events.deleteMany(null) }',
        "}",
      ]),
    });
    expect(edges).toContain("service:mk|writes_to|db:mongo:events");
  });
});

describe("jvm coverage: GCP Pub/Sub, Azure", () => {
  it("Publisher/Subscriber builders, PubSubTemplate, Service Bus builders, Blob, Key Vault", async () => {
    const { edges } = await scan({
      "g/pom.xml": POM("g"),
      "g/src/G.java": java([
        "import com.google.cloud.pubsub.v1.Publisher;",
        "import com.google.cloud.pubsub.v1.Subscriber;",
        "import com.google.pubsub.v1.TopicName;",
        "import com.google.pubsub.v1.ProjectSubscriptionName;",
        "import com.google.cloud.spring.pubsub.core.PubSubTemplate;",
        "import com.azure.messaging.servicebus.ServiceBusClientBuilder;",
        "import com.azure.messaging.servicebus.ServiceBusSenderClient;",
        "import com.azure.messaging.servicebus.ServiceBusProcessorClient;",
        "import com.azure.storage.blob.BlobServiceClient;",
        "import com.azure.storage.blob.BlobContainerClientBuilder;",
        "import com.azure.security.keyvault.secrets.SecretClient;",
        "import com.azure.security.keyvault.secrets.SecretClientBuilder;",
        "class G {",
        "  private final PubSubTemplate pubsub;",
        "  private final BlobServiceClient blobs;",
        "  void f(String p, Object r) throws Exception {",
        '    Publisher pub = Publisher.newBuilder(TopicName.of(p, "orders")).build();',
        '    Subscriber sub = Subscriber.newBuilder(ProjectSubscriptionName.of(p, "orders-sub"), r).build();',
        '    pubsub.publish("payments", "x");',
        '    pubsub.subscribe("refunds-sub", m -> {});',
        '    ServiceBusSenderClient s = new ServiceBusClientBuilder().connectionString("c").sender().queueName("jobs").buildClient();',
        '    ServiceBusProcessorClient pr = new ServiceBusClientBuilder().connectionString("c").processor().topicName("alerts").subscriptionName("x").processMessage(m -> {}).buildProcessorClient();',
        '    blobs.getBlobContainerClient("uploads");',
        '    var c = new BlobContainerClientBuilder().endpoint("e").containerName("thumbs").buildClient();',
        '    SecretClient kv = new SecretClientBuilder().vaultUrl("u").buildClient();',
        '    kv.getSecret("db-password");',
        "  }",
        "}",
      ]),
      "gk/settings.gradle.kts": 'rootProject.name = "gk"\n',
      "gk/src/main/kotlin/K.kt": java([
        "import com.azure.messaging.servicebus.ServiceBusClientBuilder",
        "import com.azure.security.keyvault.secrets.SecretClientBuilder",
        "fun f() {",
        '  val s = ServiceBusClientBuilder().connectionString("c").sender().topicName("alerts").buildAsyncClient()',
        '  val kv = SecretClientBuilder().vaultUrl("u").buildClient()',
        '  kv.getSecret("api-key")',
        "}",
      ]),
    });
    expect(edges).toEqual(
      expect.arrayContaining([
        "service:g|publishes|queue:pubsub:orders",
        "queue:pubsub:orders-sub|consumes|service:g",
        "service:g|publishes|queue:pubsub:payments",
        "queue:pubsub:refunds-sub|consumes|service:g",
        "service:g|publishes|queue:servicebus:jobs",
        "queue:servicebus:alerts|consumes|service:g",
        "service:g|uses|cloud:azureblob:uploads",
        "service:g|uses|cloud:azureblob:thumbs",
        "service:g|uses|cloud:keyvault:db-password",
        "service:gk|publishes|queue:servicebus:alerts",
        "service:gk|uses|cloud:keyvault:api-key",
      ]),
    );
  });
});

describe("jvm coverage: Redis pub/sub + streams", () => {
  it("Spring convertAndSend / listener container / opsForStream, Jedis publish/subscribe/xadd/xread; not db:redis", async () => {
    const { edges, graph } = await scan({
      "rd/pom.xml": POM("rd"),
      "rd/src/R.java": java([
        "import org.springframework.data.redis.core.StringRedisTemplate;",
        "import org.springframework.data.redis.listener.RedisMessageListenerContainer;",
        "import org.springframework.data.redis.listener.ChannelTopic;",
        "import org.springframework.data.redis.connection.stream.StreamOffset;",
        "import org.springframework.data.redis.connection.stream.ReadOffset;",
        "import org.springframework.data.redis.connection.stream.MapRecord;",
        "import redis.clients.jedis.JedisPooled;",
        "import java.util.Map;",
        "class R {",
        "  private final StringRedisTemplate redis;",
        "  private final RedisMessageListenerContainer container;",
        "  void f(Object l, Map<String, String> m) {",
        '    redis.convertAndSend("price-updates", "x");',
        '    container.addMessageListener(l, new ChannelTopic("chat"));',
        '    redis.opsForStream().add(MapRecord.create("orders-stream", m));',
        '    redis.opsForStream().read(StreamOffset.create("orders-stream", ReadOffset.lastConsumed()));',
        "    JedisPooled jedis = new JedisPooled();",
        '    jedis.publish("notifications", "hi");',
        '    jedis.subscribe(l, "alerts", "news");',
        '    jedis.xadd("clicks", null, m);',
        '    jedis.xread(null, Map.of("clicks", null));',
        "  }",
        "}",
      ]),
    });
    expect(edges).toEqual(
      expect.arrayContaining([
        "service:rd|publishes|queue:redis:price-updates",
        "queue:redis:chat|consumes|service:rd",
        "service:rd|publishes|queue:redis:orders-stream",
        "queue:redis:orders-stream|consumes|service:rd",
        "service:rd|publishes|queue:redis:notifications",
        "queue:redis:alerts|consumes|service:rd",
        "queue:redis:news|consumes|service:rd",
        "service:rd|publishes|queue:redis:clicks",
        "queue:redis:clicks|consumes|service:rd",
      ]),
    );
    expect(graph.nodesById["db:redis"]).toBeUndefined();
  });

  it("plain commands still go to db:redis", async () => {
    const { edges } = await scan({
      "rc/pom.xml": POM("rc"),
      "rc/src/R.java": java([
        "import redis.clients.jedis.Jedis;",
        "class R { void f(Jedis jedis) { jedis.set(\"k\", \"v\"); } }",
      ]),
    });
    expect(edges).toContain("service:rc|queries|db:redis");
    expect(edges.some((e) => e.includes("queue:redis"))).toBe(false);
  });
});
