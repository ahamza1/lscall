import type { CallExpression, SourceFile } from "ts-morph";
import { dbId } from "../core/canonical.js";
import { sqlTable } from "../rules/matcher.js";
import { getTsFacts } from "./ts-facts.js";
import { getOrigins } from "./ts-routers.js";
import { DYNAMIC, declOf, dynamic, exact, follow, nameOf, Output, packageRef, returnsOf, sourcesOf, unwrap, weaken, type Name } from "./ts-sdk.js";
import { Node, SyntaxKind, propertyOf, tsFiles, nodesOfKind, specifierOf } from "./ts-shared.js";
import type { ExtractContext, ExtractResult } from "./types.js";

/**
 * Drizzle ORM: which table a table object stands for, and the queries that use it -> `queries` db:sql:<table>, the id
 * of the definition.
 *
 * - `insert|update|delete(users)`, `.from(users)`, `.leftJoin(users, ..)` and the other joins, `$count(users)`: the
 *   table object is followed through imports, re-exports and `alias()`. An argument that is a Drizzle table is
 *   enough; the `db` object itself is only needed to report a table that cannot be followed.
 * - `db.query.users.findMany|findFirst()`: `users` is looked up in the `schema` given to `drizzle()`, else among all
 *   tables of the project (inferred).
 * - `db.execute|run|all|get|values(sql`...`)`: the first table of the text.
 * - `with: { posts: { with: { author: true } } }`: the tables of the relations declared with `relations()` or
 *   `defineRelations()`; a relation whose declaration is not in the scan is skipped. Subqueries and CTEs are not tables.
 */
const CORE = /^drizzle-orm\/[\w-]+-core(?:\/|$)/;
const TABLE_FN = /^(?:pg|mysql|sqlite|singlestore|mssql|cockroach)Table$/;
const VIEW_FN = /^(?:pg|mysql|sqlite|singlestore|mssql|cockroach)(?:Materialized)?View$/;
const CREATOR_FN = /^(?:pg|mysql|sqlite|singlestore)TableCreator$/;
const SCHEMA_FN = /^(?:pg|mysql|singlestore|mssql|cockroach)Schema$/;
const TARGET_METHODS = /^(?:from|insert|update|delete|(?:inner|left|right|full|cross)Join(?:Lateral)?|\$count)$/;
/** Methods only a database or transaction object has as the start of a query. */
const DB_METHODS = /^(?:insert|update|delete|\$count)$/;

interface DeclaredTable {
  /** Undefined when the name is not a literal. */
  name?: string;
  view: boolean;
}

export class DrizzleTables {
  private byVariable?: Map<string, Set<string>>;
  private readonly cache = new Map<Node, DeclaredTable | null>();
  constructor(private readonly ctx: ExtractContext) {}

  /** Can the file declare tables? A creator or schema object may come from another project file. */
  candidate(sf: SourceFile): boolean {
    return sf.getImportDeclarations().some((i) => /^drizzle-orm(?:\/|$)/.test(specifierOf(i)));
  }

  /** The table a call declares: `pgTable("x", ..)`, `schema.table("x", ..)`, `createTable("x", ..)`. */
  declared(call: CallExpression): DeclaredTable | undefined {
    let t = this.cache.get(call);
    if (t === undefined) {
      t = this.compute(call) ?? null;
      this.cache.set(call, t);
    }
    return t ?? undefined;
  }

  private compute(call: CallExpression): DeclaredTable | undefined {
    const callee = unwrap(call.getExpression());
    if (!Node.isIdentifier(callee) && !Node.isPropertyAccessExpression(callee)) return undefined;
    const literal = this.literal(call.getArguments()[0]);
    const ref = packageRef(this.ctx, callee);
    if (ref) {
      if (!CORE.test(ref.mod)) return undefined;
      const view = VIEW_FN.test(ref.name);
      return view || TABLE_FN.test(ref.name) ? { name: literal, view } : undefined;
    }
    if (Node.isPropertyAccessExpression(callee) && /^(?:table|view|materializedView)$/.test(callee.getName())) {
      const schema = this.madeBy(callee.getExpression(), SCHEMA_FN);
      if (!schema) return undefined;
      const s = this.literal(schema.getArguments()[0]);
      return { name: s && literal ? `${s}.${literal}` : undefined, view: callee.getName() !== "table" };
    }
    const creator = Node.isIdentifier(callee) ? this.madeBy(callee, CREATOR_FN) : undefined;
    return creator ? { name: literal && this.customName(creator.getArguments()[0], literal), view: false } : undefined;
  }

  private literal(n: Node | undefined): string | undefined {
    const v = n && follow(this.ctx, n);
    return v && (Node.isStringLiteral(v) || Node.isNoSubstitutionTemplateLiteral(v)) && v.getLiteralText() ? v.getLiteralText() : undefined;
  }

  private madeBy(expr: Node, fn: RegExp): CallExpression | undefined {
    const v = follow(this.ctx, expr);
    if (!Node.isCallExpression(v)) return undefined;
    const ref = packageRef(this.ctx, v.getExpression());
    return ref && CORE.test(ref.mod) && fn.test(ref.name) ? v : undefined;
  }

  /** `pgTableCreator((name) => `app_${name}`)` applied to a name. */
  private customName(fn: Node | undefined, name: string): string | undefined {
    const f = fn && follow(this.ctx, fn);
    if (!Node.isArrowFunction(f) && !Node.isFunctionExpression(f)) return undefined;
    const param = f.getParameters()[0]?.getName();
    const body = returnsOf(f)[0];
    if (!body) return undefined;
    if (body.getText() === param) return name;
    if (!Node.isTemplateExpression(body)) return undefined;
    let out = body.getHead().getLiteralText();
    for (const s of body.getTemplateSpans()) {
      const part = s.getExpression().getText() === param ? name : this.literal(s.getExpression());
      if (part === undefined) return undefined;
      out += part + s.getLiteral().getLiteralText();
    }
    return out;
  }

  /** Tables an expression may be; empty when it is something else (a subquery) or unknown. */
  of(expr: Node): DeclaredTable[] {
    return sourcesOf(this.ctx, expr).flatMap((s) => {
      if (!Node.isCallExpression(s)) return [];
      const own = this.declared(s);
      if (own) return [own];
      const ref = packageRef(this.ctx, s.getExpression()); // alias(users, "u")
      const arg = s.getArguments()[0];
      return ref && CORE.test(ref.mod) && ref.name === "alias" && arg ? this.of(arg) : [];
    });
  }

  /** Names of the tables stored in a variable called `name`, in the whole project. */
  named(name: string): string[] {
    if (!this.byVariable) {
      this.byVariable = new Map();
      for (const sf of tsFiles(this.ctx)) {
        if (!this.candidate(sf)) continue;
        for (const d of sf.getVariableDeclarations()) {
          const init = d.getInitializer();
          const call = init && unwrap(init);
          const t = call && Node.isCallExpression(call) ? this.declared(call) : undefined;
          if (t?.name) this.byVariable.set(d.getName(), (this.byVariable.get(d.getName()) ?? new Set()).add(t.name));
        }
      }
    }
    return [...(this.byVariable.get(name) ?? [])].sort();
  }
}

const isDrizzle = (mod: string) => /^drizzle-orm(?:\/|$)/.test(mod);

export function drizzleQueries(ctx: ExtractContext, tables: DrizzleTables): ExtractResult {
  const out = new Output(ctx);
  const { files } = getTsFacts(ctx);
  // without Drizzle in the project there is nothing to follow
  if (!files.some((f) => f.imports.some((i) => isDrizzle(i.module)))) return out.result(0);
  const relations = relationIndex(ctx, tables);
  for (const f of files) {
    const emit = (name: Name, at: Node) => {
      const t = name.confidence === "dynamic" ? DYNAMIC : name.text;
      out.link(f.service, "queries", { id: dbId("sql", t), label: t === DYNAMIC ? "SQL <dynamic>" : t, kind: "table", layer: "data", owner: "sql" }, name, at);
    };
    const withRelations = (tableNames: string[], query: Node | undefined, at: Node, depth = 0): void => {
      const w = query && getOrigins(ctx).option(query, "with");
      const o = w && follow(ctx, w);
      if (!o || depth > 10 || !Node.isObjectLiteralExpression(o)) return;
      for (const p of o.getProperties()) {
        if (!Node.isPropertyAssignment(p) || p.getInitializer()?.getKind() === SyntaxKind.FalseKeyword) continue;
        const targets = tableNames.flatMap((t) => relations.get(t)?.get(keyOf(p)) ?? []);
        for (const t of targets) emit(exact(t), at);
        withRelations(targets, p.getInitializer(), at, depth + 1);
      }
    };
    const declaredName = (t: DeclaredTable, at: Node): Name => (t.name ? exact(t.name) : dynamic(`Drizzle table name is not a string literal: ${at.getText().slice(0, 60)}`));

    /** Queries whose receiver is known to be a Drizzle database. */
    const onDb = new Set<Node>(f.calls.filter((c) => isDrizzle(c.binding.module) && c.binding.origin !== "import").map((c) => c.node));

    for (const call of nodesOfKind(f.sourceFile, SyntaxKind.CallExpression)) {
      const callee = unwrap(call.getExpression());
      const arg = call.getArguments()[0];
      if (!Node.isPropertyAccessExpression(callee) || !arg || !TARGET_METHODS.test(callee.getName())) continue;
      if (!onDb.has(call) && !mayQuery(ctx, callee.getName(), callee.getExpression())) continue;
      const found = tables.of(arg);
      for (const t of found) emit(declaredName(t, arg), call);
      if (found.length || !onDb.has(call)) continue;
      // `from(sub)` / `leftJoin(cte)` is normal, an unknown target of a write is not; a parameter is a table either way
      const src = sourcesOf(ctx, arg)[0];
      if (DB_METHODS.test(callee.getName()) || Node.isIdentifier(src)) emit(dynamic(`Drizzle table not statically resolvable: ${arg.getText().replace(/\s+/g, " ").slice(0, 60)}`), call);
    }

    for (const c of f.calls) {
      if (!onDb.has(c.node)) continue;
      const n = c.calleePath.length;
      const method = c.calleePath[n - 1];
      if (c.calleePath[n - 3] === "query" && (method === "findMany" || method === "findFirst")) {
        const key = c.calleePath[n - 2];
        const schema = schemaTable(ctx, c.binding.ctorArgs, key);
        const own = schema ? tables.of(schema) : [];
        const names = own.length ? [] : tables.named(key);
        withRelations(own.length ? own.flatMap((t) => t.name ?? []) : names.length === 1 ? names : [], c.args[0], c.node);
        if (own.length) for (const t of own) emit(declaredName(t, c.node), c.node);
        else if (names.length === 1) emit(weaken(exact(names[0]), `only Drizzle table in the scan exported as ${key}`), c.node);
        else emit(dynamic(`Drizzle schema entry "${key}" not statically resolvable`), c.node);
      } else if (n === 1 && /^(?:execute|run|all|get|values)$/.test(method) && c.args[0]) {
        for (const name of rawTables(ctx, tables, c.args[0])) emit(name, c.node);
      }
    }
  }
  return out.result(files.length);
}

/** Rules out `Array.from(users)` and `seen.delete(users)`: `from` follows a call such as `select()`. */
function mayQuery(ctx: ExtractContext, method: string, receiver: Node): boolean {
  const n = unwrap(receiver);
  const d = Node.isIdentifier(n) ? declOf(ctx, n) : undefined;
  const init = Node.isVariableDeclaration(d) ? d.getInitializer() : undefined;
  const from = init ? [unwrap(init)] : sourcesOf(ctx, n);
  if (method === "from") return from.some((s) => Node.isCallExpression(s));
  return !from.some((s) => Node.isNewExpression(s) && /^(?:Weak)?(?:Set|Map)$/.test(s.getExpression().getText()));
}

const keyOf = (p: import("ts-morph").PropertyAssignment) => p.getName().replace(/^["']|["']$/g, "");

/** Table name -> relation name -> names of the related table. */
function relationIndex(ctx: ExtractContext, tables: DrizzleTables): Map<string, Map<string, string[]>> {
  const index = new Map<string, Map<string, string[]>>();
  const add = (from: DeclaredTable[], relation: string, to: DeclaredTable[]) => {
    for (const { name } of from) {
      const names = to.flatMap((t) => t.name ?? []);
      if (name && names.length) index.set(name, (index.get(name) ?? new Map<string, string[]>()).set(relation, names));
    }
  };
  /** `name: value` pairs of the object a callback returns. */
  const entries = (fn: Node | undefined) => {
    const f = fn && follow(ctx, fn);
    const o = f && (Node.isArrowFunction(f) || Node.isFunctionExpression(f)) ? returnsOf(f).map(unwrap)[0] : undefined;
    return Node.isObjectLiteralExpression(o) ? o.getProperties().filter(Node.isPropertyAssignment) : [];
  };
  for (const sf of tsFiles(ctx)) {
    if (!tables.candidate(sf)) continue;
    for (const call of nodesOfKind(sf, SyntaxKind.CallExpression)) {
      const ref = packageRef(ctx, call.getExpression());
      if (!ref || !isDrizzle(ref.mod)) continue;
      const [subject, fn] = call.getArguments();
      if (ref.name === "relations" && subject) {
        // relations(users, ({ many }) => ({ posts: many(posts) }))
        for (const p of entries(fn)) {
          const v = unwrap(p.getInitializerOrThrow());
          const target = Node.isCallExpression(v) ? v.getArguments()[0] : undefined;
          if (target) add(tables.of(subject), keyOf(p), tables.of(target));
        }
      } else if (ref.name === "defineRelations" && subject) {
        // defineRelations(schema, (r) => ({ users: { posts: r.many.posts() } }))
        const table = (key: string) => {
          const t = memberOf(ctx, subject, key);
          return t ? tables.of(t) : [];
        };
        for (const p of entries(fn)) {
          const o = unwrap(p.getInitializerOrThrow());
          for (const r of Node.isObjectLiteralExpression(o) ? o.getProperties().filter(Node.isPropertyAssignment) : []) {
            const v = unwrap(r.getInitializerOrThrow());
            const target = Node.isCallExpression(v) ? /\.(?:one|many)\.(\w+)$/.exec(v.getExpression().getText())?.[1] : undefined;
            if (target) add(table(keyOf(p)), keyOf(r), table(target));
          }
        }
      }
    }
  }
  return index;
}

/** Entry of the `schema` option of `drizzle(client, { schema })` / `drizzle({ schema })`. */
function schemaTable(ctx: ExtractContext, args: Node[], key: string): Node | undefined {
  for (const a of args) {
    const schema = getOrigins(ctx).option(a, "schema");
    const entry = schema && memberOf(ctx, schema, key);
    if (entry) return entry;
  }
  return undefined;
}

/** Member of a schema object: `import * as schema`, or `{ users, ...other }`. */
function memberOf(ctx: ExtractContext, schema: Node, key: string): Node | undefined {
  const origins = getOrigins(ctx);
  const v = origins.evaluate(schema);
  const direct = v?.k === "file" ? origins.exported(v.sf, key) : v && origins.member(v, key);
  return direct?.k === "unk" && direct.init ? direct.init : propertyOf(follow(ctx, schema), key);
}

/** First table of a raw query: a table object interpolated into sql`...`, or one named in the text. */
function rawTables(ctx: ExtractContext, tables: DrizzleTables, expr: Node): Name[] {
  const v = follow(ctx, expr);
  if (!Node.isTaggedTemplateExpression(v)) {
    const text = nameOf(ctx, expr, "Drizzle SQL", expr);
    const t = text.confidence === "dynamic" ? undefined : sqlTable(text.text);
    return text.confidence === "dynamic" ? [text] : t ? [{ ...text, text: t }] : [];
  }
  const tpl = v.getTemplate();
  if (Node.isNoSubstitutionTemplateLiteral(tpl)) {
    const t = sqlTable(tpl.getLiteralText());
    return t ? [exact(t)] : [];
  }
  let text = tpl.getHead().getLiteralText();
  const objects = new Map<string, Node>();
  tpl.getTemplateSpans().forEach((s, i) => {
    objects.set(`drizzle_slot_${i}`, s.getExpression());
    text += `drizzle_slot_${i}${s.getLiteral().getLiteralText()}`;
  });
  const t = sqlTable(text);
  if (!t) return [];
  const slot = /drizzle_slot_\d+/.exec(t)?.[0];
  if (!slot) return [exact(t)];
  const found = tables.of(objects.get(slot)!).flatMap((x) => (x.name ? [exact(x.name)] : []));
  return found.length ? found : [dynamic(`Drizzle SQL table not statically resolvable: ${objects.get(slot)!.getText().slice(0, 60)}`)];
}
