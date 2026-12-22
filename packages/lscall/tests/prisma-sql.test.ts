import { describe, expect, it } from "vitest";
import { prismaSqlExtractor } from "../src/extractors/prisma-sql.js";
import { makeCtx } from "./helpers.js";

const PRISMA = `// schema
datasource db { provider = "postgresql" url = env("DATABASE_URL") }

model User {
  id    Int    @id
  posts Post[]
}

  model OrderItem {
  id Int @id
  @@map("order_items")
}
// model Ghost {
`;

const SQL = `-- CREATE TABLE commented_out (id int);
CREATE TABLE IF NOT EXISTS public."Invoices" (id int);
/* CREATE TABLE also_commented (id int); */
create table \`audit_log\` (id int);
CREATE UNLOGGED TABLE [dbo].[Events] (id int);
`;

describe("prisma-sql extractor", () => {
  it("typeorm: the schema is part of the table id; a computed name or schema is unresolved", async () => {
    const { ctx } = makeCtx({
      "a.ts": `import { Entity } from "typeorm";
@Entity({ name: "ord", schema: "sales" }) class A {}
@Entity("inv", { schema: "sales" }) class B {}
@Entity({ name: "cust", schema: "dbo" }) class C {}
@Entity({ name: "x", schema: process.env.S }) class D {}
@Entity({ name: tbl() }) class E {}
`,
    });
    const r = await prismaSqlExtractor.extract(ctx);
    expect(r.nodes.map((n) => n.id)).toEqual(["db:sql:cust", "db:sql:sales.inv", "db:sql:sales.ord"]);
    expect(r.unresolved.map((u) => u.line)).toEqual([5, 6]);
  });

  it("extracts prisma models, SQL tables, drizzle and typeorm entities", async () => {
    const { ctx } = makeCtx({
      "api/package.json": '{"name":"@acme/api"}',
      "api/prisma/schema.prisma": PRISMA,
      "api/migrations/001.sql": SQL,
      "api/src/schema.ts": `import { pgTable, serial } from "drizzle-orm/pg-core";\nexport const users = pgTable("app_users", { id: serial("id") });\n`,
      "api/src/entity.ts": `import { Entity, Column } from "typeorm";\n@Entity("payments")\nexport class Payment {}\n@Entity({ name: "refunds" })\nexport class Refund {}\n@Entity()\nexport class Customer {}\n`,
      "api/src/other.ts": `const pgTable = (n: string) => n;\npgTable("not_drizzle");\n`,
    });
    const r = await prismaSqlExtractor.extract(ctx);
    expect(r.nodes.map((n) => n.id)).toEqual([
      "db:prisma:orderitem",
      "db:prisma:user",
      "db:sql:app_users",
      "db:sql:audit_log",
      "db:sql:customer",
      "db:sql:events",
      "db:sql:invoices",
      "db:sql:payments",
      "db:sql:refunds",
    ]);
    for (const n of r.nodes) {
      expect(n).toMatchObject({ kind: "table", layer: "data", service: "api", confidence: "exact" });
    }
    expect(r.edges).toEqual([]);
    const oi = r.nodes.find((n) => n.id === "db:prisma:orderitem")!;
    expect(oi.label).toBe("OrderItem (order_items)");
    expect(oi.locations[0]).toMatchObject({ file: "api/prisma/schema.prisma", line: 9, column: 3 });
    expect(r.nodes.find((n) => n.id === "db:prisma:user")!.locations[0]).toMatchObject({ line: 4, column: 1 });
    expect(r.nodes.find((n) => n.id === "db:sql:invoices")!.locations[0]).toMatchObject({ file: "api/migrations/001.sql", line: 2, column: 1 });
    expect(r.nodes.find((n) => n.id === "db:sql:app_users")!.locations[0]).toMatchObject({ file: "api/src/schema.ts", line: 2 });
  });

  it("is deterministic and tolerates malformed input", async () => {
    const { ctx } = makeCtx({
      "svc/schema.prisma": "model {\nmodel Broken\nmodel Ok {\n",
      "svc/bad.sql": "CREATE TABLE\n/* unterminated",
      "svc/d.ts": `import { mysqlTable } from "drizzle-orm/mysql-core";\nconst n = name();\nmysqlTable(n, {});\n`,
    });
    const a = await prismaSqlExtractor.extract(ctx);
    const b = await prismaSqlExtractor.extract(ctx);
    expect(a).toEqual(b);
    expect(a.nodes.map((n) => n.id)).toEqual(["db:prisma:ok"]);
    expect(a.unresolved.length).toBeGreaterThanOrEqual(2);
  });
});
