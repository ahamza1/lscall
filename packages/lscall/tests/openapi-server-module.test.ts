import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runScan } from "../src/cli/scan.js";
import { makeCtx } from "./helpers.js";

const spec = `openapi: 3.0.3\ninfo: { title: Heroes API, version: "1" }\npaths:\n  /api/heroes/{id}:\n    get: { responses: {} }\n`;
const at = "rest-heroes/src/main/resources/openapi/openapi.yml";
async function scan(files: Record<string, string>) {
  const { dir } = makeCtx(files);
  return (await runScan([dir], join(dir, ".lscall/g.json"), dir, {})).graph;
}
const ID = "http:GET:/api/heroes/{id}";

describe("contract-first JVM services", () => {
  it.each([
    ["Quarkus server generator", "rest-heroes/pom.xml", "<project><dependencies><dependency><artifactId>quarkus-openapi-generator-server</artifactId></dependency></dependencies></project>"],
    ["Maven, Spring", "rest-heroes/pom.xml", "<project><configuration><generatorName>spring</generatorName></configuration></project>"],
    ["Gradle, JAX-RS", "rest-heroes/build.gradle.kts", 'openApiGenerate { generatorName.set("jaxrs-spec") }'],
  ])("%s: the module owns the routes", async (_n, build, text) => {
    const g = await scan({ [build]: text, [at]: spec });
    expect(g.nodesById[ID].service).toBe("rest-heroes");
    expect(g.edgesById[`${ID}|http_call|service:rest-heroes`]).toMatchObject({ confidence: "inferred", ambiguityReason: expect.stringContaining("generated from this spec") });
  });

  it.each([
    ["client generator", "<project><generatorName>java</generatorName></project>"],
    ["client and server", "<project><generatorName>java</generatorName><generatorName>spring</generatorName></project>"],
    ["commented out", "<project><!-- quarkus-openapi-generator-server --></project>"],
    ["no generator", "<project><artifactId>spring</artifactId></project>"],
  ])("%s: the title still names the owner", async (_n, pom) => {
    const g = await scan({ "rest-heroes/pom.xml": pom, [at]: spec });
    expect(g.nodesById[ID].service).toBe("heroes-api");
    expect(Object.keys(g.edgesById)).toEqual([]);
  });

  it.each([
    ["Maven", "pom.xml", "<project><inputSpec>${project.basedir}/specs/own.yaml</inputSpec><generatorName>spring</generatorName></project>"],
    ["Gradle set()", "build.gradle.kts", 'openApiGenerate { generatorName.set("spring"); inputSpec.set("$rootDir/svc/specs/own.yaml") }'],
    ["Gradle file()", "build.gradle", "openApiGenerate { generatorName = 'spring'\n inputSpec = file('specs/own.yaml').path }"],
  ])("%s: only the spec named by inputSpec belongs to the module", async (_n, build, text) => {
    const g = await scan({ [`svc/${build}`]: text, "svc/specs/own.yaml": spec, "svc/specs/partner.yaml": spec.replace("Heroes API", "Partner API").replaceAll("heroes", "pay") });
    expect(g.nodesById[ID].service).toBe("svc");
    expect(g.nodesById["http:GET:/api/pay/{id}"].service).toBe("partner-api");
    expect(Object.keys(g.edgesById)).toEqual([`${ID}|http_call|service:svc`]);
  });

  it("x-lscall-service still wins", async () => {
    const g = await scan({ "rest-heroes/pom.xml": "<project>quarkus-openapi-generator-server</project>", [at]: `x-lscall-service: heroes\n${spec}` });
    expect(g.nodesById[ID].service).toBe("heroes");
  });
});
