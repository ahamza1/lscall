import { describe, expect, it } from "vitest";
import { graphqlExtractor, parseGraphql } from "../src/extractors/graphql.js";
import { makeCtx } from "./helpers.js";

const SDL = `# comment: type Query { fake: Int }
"""
Root query. type Mutation { nope: Int }
"""
schema @dir { query: RootQuery mutation: Mutation }

type RootQuery {
  "the user"
  user(id: ID!, filter: Filter = { tags: ["a", "b"], nested: { x: 1 } }): User @auth(requires: ADMIN)
  users(first: Int = 10): [User!]! @deprecated(reason: "use search(...)")
}

type Query { notRoot: Int }

union SearchResult = User | Post
scalar Date @specifiedBy(url: "https://x")
directive @auth(requires: Role = ADMIN) on OBJECT | FIELD_DEFINITION
enum Role { ADMIN USER }
input Filter { tags: [String!] nested: Nested }
interface Node { id: ID! }

type Mutation implements Node & Other {
  createUser(input: CreateUserInput!): User!
}
extend type Mutation { deleteUser(id: ID!): Boolean }
extend type Subscription { ignored: Int }
`;

describe("graphql extractor", () => {
  it("extracts SDL root fields honoring schema renames, with route-style edges", async () => {
    const { ctx } = makeCtx({ "users/package.json": '{"name":"users"}', "users/schema.graphql": SDL });
    const r = await graphqlExtractor.extract(ctx);
    const ops = r.nodes.filter((n) => n.kind === "graphql_op");
    expect(ops.map((n) => n.id)).toEqual(["graphql:Mutation.createUser", "graphql:Mutation.deleteUser", "graphql:Query.user", "graphql:Query.users"]);
    expect(ops.every((n) => n.service === "users" && n.layer === "domain" && n.confidence === "exact")).toBe(true);
    expect(ops.find((n) => n.id === "graphql:Query.user")!.locations[0]).toMatchObject({ file: "users/schema.graphql", line: 9, column: 3 });
    expect(r.edges.map((e) => e.id)).toContain("graphql:Query.user|http_call|service:users");
    expect(r.unresolved).toEqual([]);
  });

  it("extracts client operations from .graphql documents and gql templates", async () => {
    const { ctx } = makeCtx({
      "users/package.json": '{"name":"users"}',
      "users/schema.graphql": "type Query { me: User, user(id: ID): User }\ntype Mutation { login: Boolean }",
      "web/package.json": '{"name":"web"}',
      "web/ops.graphql": `query Me($x: Int = 1) @cached { __typename profile: me { id } ...Extra }
fragment Extra on Query { user(id: 1) { id } }
{ anonymousField }
`,
      "web/app.ts": `import { gql } from "@apollo/client";
const FRAG = gql\`fragment F on User { id }\`;
export const Q = gql\`
  mutation Login { login(input: { a: "b" }) }
  \${FRAG}
\`;
const S = graphql(\`subscription { ticks { n } }\`);
`,
    });
    const r = await graphqlExtractor.extract(ctx);
    const web = r.edges.filter((e) => e.source === "service:web");
    expect(web.map((e) => e.target)).toEqual(["graphql:Mutation.login", "graphql:Query.anonymousField", "graphql:Query.me", "graphql:Query.user", "graphql:Subscription.ticks"]);
    expect(web.every((e) => e.kind === "http_call" && e.layer === "domain" && e.confidence === "exact")).toBe(true);
    expect(web.find((e) => e.target === "graphql:Query.me")!.locations[0]).toMatchObject({ file: "web/ops.graphql", line: 1, column: 1 });
    expect(web.find((e) => e.target === "graphql:Mutation.login")!.locations[0]).toMatchObject({ file: "web/app.ts", line: 4, column: 3 });
    expect(web.find((e) => e.target === "graphql:Subscription.ticks")!.locations[0]).toMatchObject({ file: "web/app.ts", line: 7, column: 20 });
    // client op node merges with SDL owner
    expect(r.nodes.find((n) => n.id === "graphql:Query.me")!.service).toBe("users");
    expect(r.nodes.find((n) => n.id === "graphql:Query.anonymousField")).toMatchObject({ service: "unknown", locations: [] });
  });

  it("treats SDL in gql templates (Apollo typeDefs) as server definitions", async () => {
    const { ctx } = makeCtx({ "api/package.json": '{"name":"api"}', "api/server.ts": "const typeDefs = gql`type Query { health: String }`;\n" });
    const r = await graphqlExtractor.extract(ctx);
    expect(r.edges.map((e) => e.id)).toEqual(["graphql:Query.health|http_call|service:api"]);
  });

  it("is deterministic and never throws on malformed documents", async () => {
    const { ctx } = makeCtx({
      "x/bad.graphql": 'type Query { a: Int b( : }\nquery { ok }\n"""unterminated',
      "x/worse.gql": "}}}{{{ ((( query",
    });
    const a = await graphqlExtractor.extract(ctx);
    expect(a).toEqual(await graphqlExtractor.extract(ctx));
    expect(a.unresolved.length).toBeGreaterThan(0);
    expect(() => parseGraphql("{ a(x: ")).not.toThrow();
  });
});
