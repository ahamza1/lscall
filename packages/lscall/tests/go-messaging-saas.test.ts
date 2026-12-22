import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runScan } from "../src/cli/scan.js";
import { makeCtx } from "./helpers.js";

type Edge = { confidence: string; ambiguityReason?: string };

/** `edge id [confidence when not exact]` of a Go service `svc`, sorted. A string is `main.go`. */
async function scan(files: string | Record<string, string>): Promise<string[]> {
  const all = typeof files === "string" ? { "main.go": files } : files;
  const { dir } = makeCtx({ "svc/go.mod": "module acme.dev/svc\n", ...Object.fromEntries(Object.entries(all).map(([k, v]) => [`svc/${k}`, v])) });
  const { graph } = await runScan([dir], join(dir, ".lscall/graph.json"), dir, {});
  return Object.entries(graph.edgesById as Record<string, Edge>)
    .map(([id, e]) => {
      if (e.confidence !== "exact") expect(e.confidence === "inferred" || !!e.ambiguityReason).toBe(true);
      return id.replace("service:svc", "svc") + (e.confidence === "exact" ? "" : ` ${e.confidence}`);
    })
    .sort();
}
/** One file importing `imports`, statements in `main`, declarations in `decls`. */
const prog = (imports: string[], body: string, decls = "") => `package main\nimport (\n${imports.map((i) => (i.includes(" ") ? i.replace(/ (.*)/, ' "$1"') : `"${i}"`)).join("\n")}\n)\n${decls}\nfunc main() {\n${body}\n}\n`;

describe("go: stored procedures and warehouses", () => {
  it("EXEC / CALL in database/sql, sqlx, pgx, gorm; a bare name is skipped", async () => {
    expect(
      await scan(prog(["database/sql", "github.com/jmoiron/sqlx", "github.com/jackc/pgx/v5/pgxpool", "gorm.io/gorm"], `
	db, _ := sql.Open("sqlserver", dsn)
	db.Exec("EXEC dbo.usp_Close @id = @p1", 1)
	db.QueryContext(ctx, "call monthly_report(?)", 1)
	db.ExecContext(ctx, "exec " + proc)
	db.Exec("usp_Bare", 1)
	db.Exec("INSERT INTO orders VALUES (1)")
	x := sqlx.MustConnect("mysql", dsn)
	x.Select(&rows, "CALL top_users(?)", 5)
	p, _ := pgxpool.New(ctx, dsn)
	p.Exec(ctx, "CALL archive.run($1)", 1)`, `func g(d *gorm.DB) { d.WithContext(ctx).Exec("CALL rebuild()"); d.Raw("EXEC [dbo].[usp_List]").Scan(&out) }`)),
    ).toEqual([
      "svc|queries|db:sql:proc:<dynamic> dynamic",
      "svc|queries|db:sql:proc:archive.run",
      "svc|queries|db:sql:proc:monthly_report",
      "svc|queries|db:sql:proc:rebuild",
      "svc|queries|db:sql:proc:top_users",
      "svc|queries|db:sql:proc:usp_close",
      "svc|queries|db:sql:proc:usp_list",
      "svc|writes_to|db:sql:orders",
    ]);
  });

});

describe("go: search and vector stores", () => {
  it("Elasticsearch functional, typed and bulk indexer", async () => {
    expect(
      await scan(prog(["github.com/elastic/go-elasticsearch/v8", "github.com/elastic/go-elasticsearch/v8/esutil"], `
	es, _ := elasticsearch.NewClient(cfg)
	es.Search(es.Search.WithContext(ctx), es.Search.WithIndex("Products"), es.Search.WithBody(b))
	es.Index("orders", body, es.Index.WithRefresh("true"))
	es.Get(index, "1")
	es.DeleteByQuery([]string{"stale"}, body)
	ty, _ := elasticsearch.NewTypedClient(cfg)
	ty.Search().
		Index("logs").
		Request(req).Do(ctx)
	ty.Index("audit").Request(doc).Do(ctx)
	ty.UpdateByQuery("typed-ubq").Do(ctx)
	esutil.NewBulkIndexer(esutil.BulkIndexerConfig{Index: "bulk", Client: es})`)),
    ).toEqual([
      "svc|reads_from|db:elastic:<dynamic> dynamic", "svc|reads_from|db:elastic:logs", "svc|reads_from|db:elastic:products",
      "svc|writes_to|db:elastic:audit", "svc|writes_to|db:elastic:bulk", "svc|writes_to|db:elastic:orders", "svc|writes_to|db:elastic:stale", "svc|writes_to|db:elastic:typed-ubq",
    ]);
  });

});

describe("go: SaaS clients", () => {
  const CASES: [string, string[], string, string?][] = [
    ["twilio", ["github.com/twilio/twilio-go"], "c := twilio.NewRestClient()\nc.Api.CreateMessage(p)"],
    ["sendgrid", ["github.com/sendgrid/sendgrid-go"], "c := sendgrid.NewSendClient(k)\nc.Send(m)"],
    ["slack", ["github.com/slack-go/slack"], "", "type n struct { api *slack.Client }\nfunc (x *n) f() { x.api.PostMessage(ch, slack.MsgOptionText(\"a\", false)) }"],
    ["slack", ["github.com/slack-go/slack"], "slack.PostWebhook(url, m)"],
    ["github", ["github.com/google/go-github/v57/github"], "c := github.NewClient(nil).WithAuthToken(t)\nc.Issues.Create(ctx, o, r, i)"],
    ["entra", ["github.com/Azure/azure-sdk-for-go/sdk/azidentity"], "cred, _ := azidentity.NewDefaultAzureCredential(nil)"],
    ["entra", ["github.com/Azure/azure-sdk-for-go/sdk/azidentity"], "cred, _ := azidentity.NewOnBehalfOfCredentialWithSecret(t, c, a, s, nil)"],
  ];
  it.each(CASES)("saas:%s from %s", async (vendor, imports, body, decls) => {
    expect(await scan(prog(imports, body, decls))).toEqual([`svc|http_call|saas:${vendor}`]);
  });

  it("negative: configuration alone, message builders, and look-alike clients", async () => {
    expect(
      await scan(prog(["github.com/slack-go/slack", "github.com/clerk/clerk-sdk-go/v2", "github.com/clerk/clerk-sdk-go/v2/jwt", "github.com/workos/workos-go/v4/pkg/webhooks", "github.com/other/twilio", "github.com/other/slack2"], `
	jwt.Decode(ctx, p)
	webhooks.NewClient(s).ValidatePayload(h, b)
	slack.MsgOptionText("a", false)
	clerk.SetKey(k)
	c := twilio.NewRestClient()
	c.Api.CreateMessage(p)
	s := slack2.New(t)
	s.PostMessage(ch)`)),
    ).toEqual([]);
  });
});
