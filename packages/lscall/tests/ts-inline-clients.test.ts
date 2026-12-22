import { describe, expect, it } from "vitest";
import { createContext } from "../src/scan/context.js";
import { getTsFacts } from "../src/extractors/ts-facts.js";
import { makeCtx } from "./helpers.js";
import { edgesOf, scanTs, tsEdges } from "./helpers/ts-scan.js";

const calls = (src: string) => {
  const { dir } = makeCtx({ "package.json": `{"name":"svc"}`, "a.ts": src });
  return getTsFacts(createContext([dir])).files[0].calls.map((c) => `${c.calleePath.join(".")} ${c.binding.ctorName ?? "-"}(${c.binding.ctorArgs.map((a) => a.getText()).join(",")})`);
};

describe("clients created and used in one expression", () => {
  it("SaaS SDKs", async () => {
    const g = await scanTs(`import { Octokit } from "@octokit/rest";
import { WebClient } from "@slack/web-api";
await new Octokit().repos.get({} as any);
await new WebClient("t").chat.postMessage({} as any);`);
    expect(edgesOf(g)).toEqual(["github", "slack"].map((v) => `http_call saas:${v}`));
    for (const e of Object.values(g.edgesById)) expect(e.locations, e.id).toHaveLength(1);
  });

  it("other packs, wrapped and conditional forms, project factories", async () => {
    expect(
      await tsEdges({
        "src/a.ts": `import { Pool } from "pg";
import mysql from "mysql2/promise";
import { PrismaClient } from "@prisma/client";
import Redis from "ioredis";
import { S3Client, PutObjectCommand } from "@aws-sdk/client-s3";
import { getOctokit } from "@actions/github";
import { pool } from "./db";
declare const shared: any;
await (new Pool() as Pool).query("SELECT * FROM a");
await mysql.createPool({}).query("SELECT * FROM b");
await (new PrismaClient()!).user.findMany();
await (shared ?? new Redis()).publish("ch", "x");
await new S3Client({}).send(new PutObjectCommand({ Bucket: "files" }));
await getOctokit("t").rest.issues.create({});
await (await pool()).query("SELECT * FROM c");
const users = new Pool().query("SELECT * FROM d");`,
        "src/db.ts": `import { Pool } from "pg";\nexport async function pool() { return new Pool(); }`,
      }),
    ).toEqual(["http_call saas:github", "publishes queue:redis:ch", "queries db:sql:a", "queries db:sql:b", "queries db:sql:c", "queries db:sql:d", "reads_from db:prisma:user", "writes_to cloud:s3:files"]);
  });

  it("facts equal those of a variable, once per call", () => {
    const head = `import { Resend } from "resend";\nimport * as ld from "ld";\nimport { make } from "m";\n`;
    expect(calls(`${head}new Resend("k").emails.send(1);`).sort()).toEqual(["emails.send Resend(\"k\")", " -()"].sort());
    expect(calls(`${head}ld.init("k").variation("f");`)).toEqual([`variation init("k")`, "init -()"]);
    expect(calls(`${head}(await make("k")).go();`)).toEqual([`go make("k")`, " -()"]);
    // not a factory: the path stays whole
    expect(calls(`import axios from "axios";\naxios.get("/x").then(f);`)).toEqual(["get.then -()", "get -()"]);
  });

  it("negative: unrelated classes with the same methods", async () => {
    expect(
      await tsEdges(`import { Resend } from "acme";
import * as ld from "./flags";
class WorkOS { userManagement = { getUser() {} }; }
new Resend("k").emails.send({});
new WorkOS().userManagement.getUser();
ld.init("k").variation("f");
(class { capture() {} }, new (class { capture() {} })()).capture();`),
    ).toEqual([]);
  });
});
