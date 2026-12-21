import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runScan } from "../src/cli/scan.js";
import { makeCtx } from "./helpers.js";

async function scan(files: Record<string, string>) {
  const { dir } = makeCtx(files);
  const { graph } = await runScan([dir], join(dir, ".lscall/graph.json"), dir, {});
  return graph;
}
const targets = (g: Awaited<ReturnType<typeof scan>>, service: string) =>
  Object.values(g.edgesById)
    .filter((e) => e.source === `service:${service}`)
    .map((e) => e.target)
    .sort();

describe("GCP / Google AI services are modelled in every language", () => {
  it("C#: Cloud Spanner, Npgsql-free AlloyDB client and Secret Manager", async () => {
    const g = await scan({
      "cart/cart.csproj": `<Project Sdk="Microsoft.NET.Sdk.Web"><ItemGroup><PackageReference Include="Google.Cloud.Spanner.Data" Version="5.0.0" /></ItemGroup></Project>`,
      "cart/Store.cs": `using Google.Cloud.Spanner.Data;\nusing Google.Cloud.SecretManager.V1;\nnamespace Cart { public class Store { public void Run() { var c = new SpannerConnection("x"); var s = SecretManagerServiceClient.Create(); } } }\n`,
    });
    expect(targets(g, "cart")).toEqual(["cloud:secretmanager", "db:spanner"]);
    expect(g.nodesById["db:spanner"]).toMatchObject({ kind: "datastore", label: "Cloud Spanner", layer: "data" });
    expect(g.nodesById["cloud:secretmanager"].layer).toBe("telemetry");
  });

  it("Go: AlloyDB connector, Secret Manager, Cloud Profiler and the GCE metadata server", async () => {
    const g = await scan({
      "catalog/go.mod": "module example.com/catalog\n\ngo 1.22\n",
      "catalog/main.go": `package main

import (
	"cloud.google.com/go/alloydbconn"
	"cloud.google.com/go/compute/metadata"
	"cloud.google.com/go/profiler"
	secretmanager "cloud.google.com/go/secretmanager/apiv1"
)

func main() {
	_, _ = alloydbconn.NewDialer(nil)
	_ = profiler.Start(profiler.Config{})
	_ = metadata.OnGCE()
	_, _ = secretmanager.NewClient(nil)
}
`,
    });
    expect(targets(g, "catalog")).toEqual(["cloud:gce-metadata", "cloud:secretmanager", "db:alloydb", "telemetry:cloud-profiler"]);
    expect(g.nodesById["telemetry:cloud-profiler"].layer).toBe("telemetry");
  });

  it("Python: AlloyDB (LangChain), Secret Manager (`from google.cloud import secretmanager_v1`) and Gemini", async () => {
    const g = await scan({
      "assistant/requirements.txt": "flask\n",
      "assistant/app.py": `from google.cloud import secretmanager_v1
from langchain_google_alloydb_pg import AlloyDBEngine
from langchain_google_genai import ChatGoogleGenerativeAI

client = secretmanager_v1.SecretManagerServiceClient()
engine = AlloyDBEngine.from_instance("p", "r", "c", "i", "d")
llm = ChatGoogleGenerativeAI(model="gemini-1.5-flash")
`,
    });
    expect(targets(g, "assistant")).toEqual(["cloud:secretmanager", "db:alloydb", "saas:gemini"]);
    expect(g.nodesById["saas:gemini"]).toMatchObject({ kind: "external_api", layer: "saas", label: "Google Gemini API" });
  });

  it("does not treat unrelated `google.cloud` imports as Secret Manager", async () => {
    const g = await scan({
      "svc/requirements.txt": "x\n",
      "svc/app.py": "from google.cloud import storage\nfrom google.cloud import logging\n",
    });
    expect(Object.keys(g.nodesById).filter((id) => id.startsWith("cloud:secretmanager"))).toEqual([]);
  });

  it("Node: Spanner, BigQuery, Profiler and the legacy Gemini SDK", async () => {
    const g = await scan({
      "reports/package.json": JSON.stringify({ name: "reports", dependencies: {} }),
      "reports/index.ts": `import { Spanner } from "@google-cloud/spanner";
import { BigQuery } from "@google-cloud/bigquery";
import * as profiler from "@google-cloud/profiler";
import { GoogleGenerativeAI } from "@google/generative-ai";
export const run = () => [new Spanner(), new BigQuery(), profiler, new GoogleGenerativeAI("k")];
`,
    });
    expect(targets(g, "reports")).toEqual(["db:bigquery", "db:spanner", "saas:gemini", "telemetry:cloud-profiler"]);
  });
});
