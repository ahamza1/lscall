import { describe, expect, it } from "vitest";
import { scanJvm } from "./helpers/jvm.js";

const SPRING = "import org.springframework.web.bind.annotation.*\n";
const at = (graph: Awaited<ReturnType<typeof scanJvm>>["graph"], id: string) => graph.edgesById[id]?.locations.map((l) => `${l.file.split("/").pop()}:${l.line}:${l.column}`);

describe("jvm: Kotlin classes the grammar misreads", () => {
  const FOLLOWING: Record<string, string> = {
    class: 'class Other {\n  fun q() = ""\n}\n',
    data: "data class Dto(val a: Int)\n",
    object: "object Single {\n  val a = 1\n}\n",
    iface: "interface Port {\n  fun a()\n}\n",
    fn: "fun top() = 1\n",
    alias: "typealias Id = String\n",
    prop: "val x = 1\n",
    note: "// the end\n",
    anno: '@Tag("x")\nannotation class Mark\n',
    same: "/* c */ class Tail { fun z() = 1 }\n",
  };
  it.each(Object.keys(FOLLOWING))("keeps a controller followed by: %s", async (k) => {
    const { edges, gaps, graph } = await scanJvm({
      "k/src/K.kt": `package a\n\n${SPRING}\n@RestController\n@RequestMapping("/s")\nclass S {\n  @GetMapping("/x")\n  fun x() = ""\n}\n\n${FOLLOWING[k]}\n@RestController\n@RequestMapping(value = ["/t", "/u"], produces = ["a/b"])\nclass T {\n  @GetMapping("/y")\n  fun y() = ""\n}\n`,
    });
    expect(edges).toEqual(["http:GET:/s/x|http_call|service:k (exact)", "http:GET:/t/y|http_call|service:k (exact)", "http:GET:/u/y|http_call|service:k (exact)"]);
    expect(await gaps()).toEqual([]);
    const lineOfT = 16 + FOLLOWING[k].split("\n").length - 1;
    expect(at(graph, "http:GET:/s/x|http_call|service:k")).toEqual(["K.kt:8:3"]);
    expect(at(graph, "http:GET:/t/y|http_call|service:k")).toEqual([`K.kt:${lineOfT}:3`]);
  });

  it("JAX-RS, REST clients, Ktor, JPA, Kafka, objects and functions; CRLF and non-ASCII text", async () => {
    const { edges, gaps, graph } = await scanJvm({
      "q/src/Q.kt": `import jakarta.ws.rs.*
import org.eclipse.microprofile.rest.client.inject.RegisterRestClient
@Path("/one")
class One {
  @GET
  fun a() = "é😀"
}
@Path("/prices")
@RegisterRestClient(baseUri = "http://prices")
interface Prices {
  @GET
  @Path("/current")
  fun current(): String
}
@Path("/two")
class Two {
  @POST
  fun b() = ""
}
class Fake : Prices {
  override fun current() = "1"
}
`.replace(/\n/g, "\r\n"),
      "t/src/T.kt": `import io.ktor.server.routing.*
import io.ktor.resources.Resource
@Resource("/orders")
class Orders {
  val a = 1
}
fun Route.orders() {
  route("/api") { get("/o") { } }
}
fun Application.m() = routing { orders() }
`,
      "d/src/D.kt": `import jakarta.persistence.*
import org.springframework.kafka.annotation.KafkaListener
import org.springframework.stereotype.Component
@Entity
@Table(name = "x_tbl", schema = "s")
class X {
  @Id var id: Long = 0
}
@Component("l")
class L {
  @KafkaListener(topics = ["a", "b"])
  fun on(m: String) {}
}
@Component("o")
object O {
  @KafkaListener(topics = ["c"])
  fun on(m: String) {}
}
@Suppress("unused")
fun last() = 1
`,
    });
    expect(edges.map((e) => e.replace(/\|(?:http_call|consumes|queries|reads_from)\|/, " "))).toEqual(
      [
        "http:GET:/one service:q (exact)", "http:POST:/two service:q (exact)", "service:q http:GET:/prices/current (exact)", "http:GET:/api/o service:t (exact)",
        "kafka:a service:d (exact)", "kafka:b service:d (exact)", "kafka:c service:d (exact)", "service:d db:sql:s.x_tbl (exact)",
      ].sort(),
    );
    expect(await gaps()).toEqual([expect.stringContaining("class Fake has no @Path")]); // an implementation without a path of its own
    expect(at(graph, "http:POST:/two|http_call|service:q")).toEqual(["Q.kt:17:3"]);
  });

  it("a class of another file that is opened on demand", async () => {
    const { edges } = await scanJvm({
      "k/src/Api.kt": `package a\n${SPRING}@RequestMapping("/api")\ninterface Api {\n  @GetMapping("/c")\n  fun c(): String\n}\nclass Z {\n  val a = 1\n}\n`,
      "k/src/A.kt": `package a\n${SPRING}@RestController\nclass A : Api {\n  override fun c() = ""\n}\n`,
      "j/src/B.java": "package a;\nimport org.springframework.web.bind.annotation.*;\n@RestController class B { }\n",
    });
    expect(edges).toEqual(["http:GET:/api/c|http_call|service:k (exact)"]);
  });

  it("with a syntax the grammar does not know elsewhere in the file", async () => {
    const { edges } = await scanJvm({
      "k/src/K.kt": `${SPRING}annotation class Q(val v: Array<String> = [])\n@RestController\n@RequestMapping("/p")\nclass P {\n  @GetMapping("/y")\n  fun y() = ""\n}\nclass Z {\n  fun q() = 1\n}\n@RestController\n@RequestMapping(value = ["/r"])\nclass R {\n  @GetMapping("/y")\n  fun y() = ""\n}\n`,
    });
    expect(edges).toEqual(["http:GET:/p/y|http_call|service:k (exact)", "http:GET:/r/y|http_call|service:k (exact)"]);
  });

  it("a shape that cannot be recovered is reported", async () => {
    const { edges, gaps } = await scanJvm({
      "k/src/K.kt": `${SPRING}@RestController\n@RequestMapping("/p")\nclass P {\n  @GetMapping("/y")\n  fun y() = ""\n}/* no space */class Z {\n  fun q() = 1\n}\n`,
    });
    expect(edges).toEqual([]);
    expect(await gaps()).toEqual([expect.stringContaining("could not read class P")]);
  });

  it("negative: expressions with trailing lambdas stay expressions", async () => {
    const { edges, gaps } = await scanJvm({
      "s/src/build.kts": `import org.springframework.web.bind.annotation.*
@Suppress("x")
register {
  @GetMapping("/no")
  fun a() = ""
}
@Suppress("y") foo bar {
  @GetMapping("/no2")
  fun b() = ""
}
"class S" to { 1 }
val classy = "@RequestMapping(\\"/s\\") class T { }"
println("done")
`,
      "f/src/F.kt": `${SPRING}fun f() {\n  @Suppress("x")\n  run {\n    listOf(1).map { it }\n  }\n  a clazz { "/no" }\n}\nval s = """\n@RequestMapping("/s")\nclass T {\n  @GetMapping("/t")\n}\nclass U {}\n"""\n`,
    });
    expect(edges).toEqual([]);
    expect(await gaps()).toEqual([]);
  });
});
