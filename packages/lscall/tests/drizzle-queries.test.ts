import { describe, expect, it } from "vitest";
import { edgesOf, scanTs, tsEdges, unexplained } from "./helpers/ts-scan.js";

const SCHEMA = `import { pgTable, pgSchema, pgTableCreator, serial } from "drizzle-orm/pg-core";
export const users = pgTable("app_users", { id: serial("id") });
export const posts = pgTable("app_posts", { id: serial("id") });
const billing = pgSchema("billing");
export const invoices = billing.table("invoices", { id: serial("id") });
const createTable = pgTableCreator((name) => \`shop_\${name}\`);
export const carts = createTable("cart", { id: serial("id") });
`;
const DB = `import { drizzle } from "drizzle-orm/node-postgres";\nimport * as schema from "./schema";\nexport const db = drizzle(process.env.DATABASE_URL!, { schema });\n`;

describe("drizzle queries", () => {
  it("every query form, with the id of the declared table", async () => {
    const g = await scanTs({
      "src/schema/tables.ts": SCHEMA,
      "src/schema/index.ts": `export * from "./tables";`,
      "src/db.ts": DB,
      "src/a.ts": `import { db } from "./db";\nimport { users as u, posts } from "./schema";\nexport const a = () => db.select().from(u).leftJoin(posts, eq(u.id, posts.id)).where(1);`,
      "src/b.ts": `import { db } from "./db";\nimport * as s from "./schema";\nexport const b = () => db.transaction(async (tx) => { await tx.insert(s.invoices).values({}); await tx.update(s.carts).set({}); });`,
    });
    expect(edgesOf(g)).toEqual(["queries db:sql:app_posts", "queries db:sql:app_users", "queries db:sql:billing.invoices", "queries db:sql:shop_cart"]);
    expect(Object.keys(g.nodesById).filter((i) => i.startsWith("db:"))).toHaveLength(4);
    expect(g.nodesById["db:sql:app_users"]).toMatchObject({ service: "svc", label: "app_users", confidence: "exact" });
  });

  it.each([
    [`db.query.users.findMany({ where: 1 })`, "queries db:sql:app_users"],
    [`db.query.carts.findFirst()`, "queries db:sql:shop_cart"],
    [`db.delete(users)`, "queries db:sql:app_users"],
    [`db.$count(users)`, "queries db:sql:app_users"],
    [`db.select().from(alias(users, "u2"))`, "queries db:sql:app_users"],
    ["db.execute(sql`select * from ${users} where id = ${1}`)", "queries db:sql:app_users"],
    ["db.execute(sql`select * from legacy where id = ${1}`)", "queries db:sql:legacy"],
    [`db.query.ghosts.findMany()`, "queries db:sql:<dynamic> ?"],
  ])("%s", async (q, edge) => {
    const g = await scanTs({ "src/schema.ts": SCHEMA, "src/db.ts": DB, "src/a.ts": `import { sql } from "drizzle-orm";\nimport { alias } from "drizzle-orm/pg-core";\nimport { db } from "./db";\nimport { users } from "./schema";\nexport const f = () => ${q};` });
    expect(edgesOf(g)).toEqual([edge]);
    expect(unexplained(g)).toEqual([]);
  });

  it("injected database, table parameters, subqueries", async () => {
    const g = await scanTs({
      "src/schema.ts": SCHEMA,
      "src/repo.ts": `import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import * as schema from "./schema";
export class Repo {
  constructor(private readonly db: NodePgDatabase<typeof schema>) {}
  one() { return this.db.query.posts.findFirst(); }
  add() { return this.db.insert(schema.users).values({}); }
  wipe(table: PgTable) { return this.db.delete(table); }
  sub() { const sq = this.db.select().from(schema.invoices).as("sq"); return this.db.select().from(sq); }
}
const clear = (db: NodePgDatabase, t: any) => db.delete(t);
clear(x, schema.carts);`,
    });
    expect(edgesOf(g)).toEqual(["queries db:sql:<dynamic> ?", "queries db:sql:app_posts ~", "queries db:sql:app_users", "queries db:sql:billing.invoices", "queries db:sql:shop_cart"]);
  });

  it("with: relations declared in the scan, nested; unknown ones are skipped", async () => {
    const schema = `import { relations } from "drizzle-orm";\nimport { pgTable } from "drizzle-orm/pg-core";
export const users = pgTable("app_users", {});\nexport const posts = pgTable("app_posts", {});\nexport const tags = pgTable("app_tags", {});\nexport const orgs = pgTable("orgs", {});
export const usersRelations = relations(users, ({ many, one }) => ({ posts: many(posts), org: one(orgs, { fields: [], references: [] }) }));
export const postsRelations = relations(posts, ({ many }) => ({ tags: many(tags) }));`;
    const run = (q: string) => tsEdges({ "src/schema.ts": schema, "src/db.ts": DB, "src/a.ts": `import { db } from "./db";\nexport const f = () => ${q};` });
    expect(await run(`db.query.users.findMany({ with: { posts: { with: { tags: true } }, org: false, ghost: true } })`)).toEqual(["queries db:sql:app_posts", "queries db:sql:app_tags", "queries db:sql:app_users"]);
    expect(await run(`db.query.users.findFirst()`)).toEqual(["queries db:sql:app_users"]);
  });

  it("with: defineRelations", async () => {
    expect(
      await tsEdges({
        "src/schema.ts": SCHEMA,
        "src/rel.ts": `import { defineRelations } from "drizzle-orm";\nimport * as schema from "./schema";\nexport const relations = defineRelations(schema, (r) => ({ users: { posts: r.many.posts() } }));`,
        "src/a.ts": `import { drizzle } from "drizzle-orm/node-postgres";\nimport { relations } from "./rel";\nconst db = drizzle("url", { relations });\nexport const f = () => db.query.users.findMany({ with: { posts: true } });`,
      }),
    ).toEqual(["queries db:sql:app_posts", "queries db:sql:app_users ~"]);
  });

  it("negative: the same calls on other objects", async () => {
    expect(
      await tsEdges({
        "src/schema.ts": SCHEMA,
        "src/a.ts": `import { store, users } from "./other";\nArray.from(users);\nstore.insert(users);\nstore.query.users.findMany();\nnew Set([1]).delete(users);`,
        "src/other.ts": `export const users = [1];\nexport const store: any = {};`,
      }),
    ).toEqual([]);
  });
});
