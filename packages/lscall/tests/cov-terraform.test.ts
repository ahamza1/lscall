import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildConfigResolver } from "../src/resolvers/config.js";
import { parseHclBlocks, readTerraform } from "../src/resolvers/terraform.js";
import { runScan } from "../src/cli/scan.js";
import { makeCtx } from "./helpers.js";

const MAIN_TF = `
provider "aws" {
  region = "eu-west-1"
}

variable "env" {
  default = "prod"
}

locals {
  prefix       = "shop-\${var.env}"
  orders_queue = aws_sqs_queue.orders.url
  events_arn   = aws_sns_topic.events.arn
}

resource "aws_sqs_queue" "orders" {
  name = "\${local.prefix}-orders"
  visibility_timeout_seconds = 30
}

resource "aws_sqs_queue" "nameless" {
  name_prefix = "tmp-"
}

resource "aws_sns_topic" "events" {
  name = "order-events"
}

resource "aws_s3_bucket" "receipts" {
  bucket = "shop-receipts"
}

resource "aws_dynamodb_table" "orders" {
  name     = "Orders"
  hash_key = "id"
}

data "archive_file" "worker" {
  type        = "zip"
  source_dir  = "\${path.module}/../services/orders-worker"
  output_path = "\${path.module}/build/worker.zip"
}

resource "aws_lambda_function" "worker" {
  function_name = "orders-worker-fn"
  filename      = data.archive_file.worker.output_path
  handler       = "index.handler"
  environment {
    variables = {
      QUEUE_URL   = aws_sqs_queue.orders.url
      TOPIC_ARN   = aws_sns_topic.events.arn
      BUCKET      = aws_s3_bucket.receipts.id
      TABLE       = aws_dynamodb_table.orders.name
      MODE        = "worker"
      UNKNOWN     = module.x.y
    }
  }
}

resource "aws_lambda_function" "other" {
  function_name = "billing-fn"
  filename      = "../services/billing/dist.zip"
  environment {
    variables = {
      MODE = "billing"
      ONLY_BILLING = "b"
    }
  }
}

resource "aws_lambda_event_source_mapping" "orders" {
  event_source_arn = aws_sqs_queue.orders.arn
  function_name    = aws_lambda_function.worker.arn
}

resource "aws_sns_topic_subscription" "to_queue" {
  topic_arn = aws_sns_topic.events.arn
  protocol  = "sqs"
  endpoint  = aws_sqs_queue.orders.arn
}

output "orders_queue_arn" {
  value = aws_sqs_queue.orders.arn
}

output "receipts_arn" {
  value = aws_s3_bucket.receipts.arn
}

output "nameless_url" {
  value = aws_sqs_queue.nameless.url
}

output "worker_fn" {
  value = aws_lambda_function.worker.function_name
}
`;

const GCP_TF = `
provider "google" {
  project = "acme"
}

resource "google_pubsub_topic" "orders" {
  name = "orders-topic"
}

resource "google_storage_bucket" "media" {
  name     = "acme-media"
  location = "EU"
}

resource "azurerm_servicebus_queue" "jobs" {
  name = "jobs"
}

resource "azurerm_storage_container" "docs" {
  name = "docs"
}

resource "google_cloud_run_v2_service" "checkout" {
  name     = "checkout"
  location = "europe-west1"
  template {
    containers {
      image = "gcr.io/acme/checkout:1"
      env {
        name  = "ORDERS_TOPIC"
        value = google_pubsub_topic.orders.name
      }
      env {
        name  = "TOPIC_ID"
        value = google_pubsub_topic.orders.id
      }
      env {
        name = "SECRET"
        value_source {
          secret_key_ref {
            secret = "s"
          }
        }
      }
    }
  }
}

resource "aws_ecs_task_definition" "api" {
  family = "catalog"
  container_definitions = jsonencode([
    {
      name  = "catalog-api"
      image = "x"
      environment = [
        { name = "MEDIA_BUCKET", value = google_storage_bucket.media.url },
        { name = "SB_QUEUE", value = azurerm_servicebus_queue.jobs.name },
      ]
    }
  ])
}

resource "aws_ecs_task_definition" "heredoc" {
  family                = "reports"
  container_definitions = <<EOF
[{"name": "reports", "environment": [{"name": "DOCS_CONTAINER", "value": "\${azurerm_storage_container.docs.name}"}]}]
EOF
}
`;

describe("terraform: HCL parser", () => {
  it("parses blocks with labels, nested blocks, objects, heredocs and keeps blocks before a parse error", () => {
    const blocks = parseHclBlocks('resource "a_b" "c" {\n  x = { k = "v", n = 1 }\n  nested {\n    y = [1, 2]\n  }\n}\nbroken "x" {\n  z = "unterminated\n', "f.tf");
    expect(blocks.map((b) => [b.type, b.labels])).toEqual([["resource", ["a_b", "c"]]]);
    expect(blocks[0].body.blocks[0].type).toBe("nested");
  });

  it("operators, conditionals and for-expressions are unknown, not errors", () => {
    const r = readTerraform([
      {
        abs: "/m/main.tf",
        rel: "main.tf",
        text: 'locals {\n  a = var.x == "1" ? "y" : "z"\n  b = [for s in var.l : upper(s)]\n  c = "ok"\n  d = format("%s-%s", "a", lower("B"))\n  e = join(",", ["x", "y"])\n}\n',
      },
    ]);
    expect(r.entries.map((e) => [e.key, e.value])).toEqual([
      ["c", "ok"],
      ["d", "a-b"],
      ["e", "x,y"],
    ]);
  });
});

describe("terraform: resource references", () => {
  const { dir, ctx } = makeCtx({
    "infra/main.tf": MAIN_TF,
    "infra/gcp.tf": GCP_TF,
    "services/orders-worker/index.ts": "",
    "services/billing/index.ts": "",
    "services/catalog-api/index.ts": "",
    "services/checkout/index.ts": "",
    "services/unrelated/index.ts": "",
  });
  const c = buildConfigResolver(ctx);
  const at = (svc: string) => join(dir, `services/${svc}/index.ts`);

  it("outputs and locals resolve resource name/url/arn/id (synthesized forms end with the name)", () => {
    const from = at("unrelated");
    expect(c.lookup("ORDERS_QUEUE", from)).toMatchObject({ value: "https://sqs.eu-west-1.amazonaws.com/000000000000/shop-prod-orders", kind: "terraform", file: "infra/main.tf", line: 12 });
    expect(c.lookup("EVENTS_ARN", from)?.value).toBe("arn:aws:sns:eu-west-1:000000000000:order-events");
    expect(c.lookup("ORDERS_QUEUE_ARN", from)?.value).toBe("arn:aws:sqs:eu-west-1:000000000000:shop-prod-orders");
    expect(c.lookup("RECEIPTS_ARN", from)?.value).toBe("arn:aws:s3:::shop-receipts");
    expect(c.lookup("WORKER_FN", from)?.value).toBe("orders-worker-fn");
    expect(c.lookup("PREFIX", from)?.value).toBe("shop-prod");
    expect(c.lookup("NAMELESS_URL", from)).toBeUndefined(); // name_prefix only: no real name
  });

  it("Lambda environment.variables are scoped to the function's source folder", () => {
    const worker = at("orders-worker");
    expect(c.lookup("QUEUE_URL", worker)).toMatchObject({ value: "https://sqs.eu-west-1.amazonaws.com/000000000000/shop-prod-orders", kind: "terraform", line: 50 });
    expect(c.lookup("QUEUE_URL", worker)?.foreignWorkloads).toBeUndefined();
    expect(c.lookup("TOPIC_ARN", worker)?.value).toBe("arn:aws:sns:eu-west-1:000000000000:order-events");
    expect(c.lookup("BUCKET", worker)?.value).toBe("shop-receipts");
    expect(c.lookup("TABLE", worker)?.value).toBe("Orders");
    expect(c.lookup("UNKNOWN", worker)).toBeUndefined();
    // MODE is defined by both functions: each workload sees its own
    expect(c.lookup("MODE", worker)).toMatchObject({ value: "worker", conflicts: [] });
    expect(c.lookup("MODE", at("billing"))).toMatchObject({ value: "billing", conflicts: [] });
    // another workload's value: still resolved, but flagged (-> at most inferred)
    expect(c.lookup("ONLY_BILLING", worker)).toMatchObject({ value: "b", foreignWorkloads: ["billing"] });
    // env var names are not UPPER_SNAKE-aliased; the lambda-only key is not unscoped
    expect(c.lookup("QUEUE_URL", at("unrelated"))?.foreignWorkloads).toBeDefined();
  });

  it("Cloud Run v2 env and ECS container_definitions (jsonencode + heredoc JSON)", () => {
    expect(c.lookup("ORDERS_TOPIC", at("checkout"))).toMatchObject({ value: "orders-topic", file: "infra/gcp.tf" });
    expect(c.lookup("ORDERS_TOPIC", at("checkout"))?.foreignWorkloads).toBeUndefined();
    expect(c.lookup("TOPIC_ID", at("checkout"))?.value).toBe("projects/acme/topics/orders-topic");
    expect(c.lookup("SECRET", at("checkout"))).toBeUndefined();
    expect(c.lookup("MEDIA_BUCKET", at("catalog-api"))).toMatchObject({ value: "gs://acme-media" });
    expect(c.lookup("MEDIA_BUCKET", at("catalog-api"))?.foreignWorkloads).toBeUndefined();
    expect(c.lookup("SB_QUEUE", at("catalog-api"))?.value).toBe("jobs");
    expect(c.lookup("DOCS_CONTAINER", at("unrelated"))).toMatchObject({ value: "docs", foreignWorkloads: ["heredoc"] });
  });

  it("exposes event source mappings and SNS subscriptions as bindings (data only)", () => {
    expect(c.iacBindings!()).toEqual([
      { kind: "lambda-event-source", source: "shop-prod-orders", sourceValue: "arn:aws:sqs:eu-west-1:000000000000:shop-prod-orders", target: "orders-worker-fn", file: "infra/main.tf", line: 71 },
      {
        kind: "sns-subscription",
        source: "order-events",
        sourceValue: "arn:aws:sns:eu-west-1:000000000000:order-events",
        target: "shop-prod-orders",
        protocol: "sqs",
        endpoint: "arn:aws:sqs:eu-west-1:000000000000:shop-prod-orders",
        file: "infra/main.tf",
        line: 76,
      },
    ]);
  });

  it("terraform.tfvars overrides variable defaults in the same module", () => {
    const m = makeCtx({ "tf/vars.tf": 'variable "topic" {\n  default = "dflt"\n}\n', "tf/terraform.tfvars": 'topic = "from-tfvars"\n', "a.ts": "" });
    expect(buildConfigResolver(m.ctx).lookup("TOPIC", join(m.dir, "a.ts"))).toMatchObject({ value: "from-tfvars", file: "tf/vars.tf", line: 2 });
  });

  it("references do not cross module directories", () => {
    const m = makeCtx({ "a/q.tf": 'resource "aws_sqs_queue" "q" {\n  name = "qa"\n}\n', "b/o.tf": 'output "u" {\n  value = aws_sqs_queue.q.name\n}\n', "x.ts": "" });
    expect(buildConfigResolver(m.ctx).lookup("U", join(m.dir, "x.ts"))).toBeUndefined();
  });
});

describe("terraform: end to end", () => {
  it("SQS QueueUrl from Lambda env -> exact queue:sqs:<name> edge with resolvedFrom", async () => {
    const { dir } = makeCtx({
      "infra/main.tf": MAIN_TF,
      "services/orders-worker/package.json": JSON.stringify({ name: "orders-worker", dependencies: { "@aws-sdk/client-sqs": "3" } }),
      "services/orders-worker/index.ts": [
        'import { SQSClient, SendMessageCommand } from "@aws-sdk/client-sqs";',
        "const sqs = new SQSClient({});",
        "export const handler = async () => { await sqs.send(new SendMessageCommand({ QueueUrl: process.env.QUEUE_URL, MessageBody: 'x' })); };",
      ].join("\n"),
    });
    const { graph } = await runScan([dir], join(dir, ".lscall/graph.json"), dir, {});
    const e = Object.values(graph.edgesById).find((x) => x.target === "queue:sqs:shop-prod-orders");
    expect(e).toMatchObject({ source: "service:orders-worker", kind: "publishes", confidence: "exact", resolvedFrom: ["infra/main.tf:50"] });
  });
});
