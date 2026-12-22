import { canonicalSqlName } from "../../core/canonical.js";
import type { Resolved } from "../ts-shared.js";
import { LiteralView, ResolvedView } from "./ruby-project.js";
import type { SitterFile, SyntaxNode } from "./sitter.js";
import { named } from "./sitter.js";
import { accessOf, isSymbol } from "./ruby-handles.js";
import { origins, resolveAll } from "./ruby-rust-values.js";
import type { ArgView, LangBindingFact, LangFileFacts, ProducerFact } from "./types.js";

/**
 * Gems whose facts need more than one call expression, so they cannot be YAML rules:
 *   ActiveRecord raw SQL  `ActiveRecord::Base.connection.execute(sql)`, `User.connection.select_all(sql)`, `connection.execute`
 *                         inside a model, `conn = ..connection`, `with_connection { |c| }` -> synthetic creation
 *                         `ActiveRecord::Connection` execute (rules rb-ar-sql-*); `execute_procedure(:p)` -> Procedure
 *   ActiveRecord models   `Order.find_by_sql(sql | [sql, ..])`, `count_by_sql`, `Order.from("t" | "(SELECT ..) x")`, also after
 *                         a scope chain and inside the model -> the same creation: the SQL names the table, not the model
 *   Sequel                `DB["SELECT .."]`, `DB.fetch|run|execute*(sql)` -> `Sequel::Statement` execute
 *   Migrations            `execute ".."` with literal SQL in a class `< ActiveRecord::Migration[..]` -> the same creation
 *   pg, mysql2            `conn.exec(sql)`, `conn.prepare(name, sql)`, `client.query(sql)`, .. -> `PG::Statement` / `Mysql2::Statement` execute
 *   stomp                 `Stomp::Client|Connection` publish / subscribe -> queue:jms:<name>, `/queue/` and `/topic/` stripped
 *   EventBridge           `put_events(entries: [{ event_bus_name: }])` -> queue:eventbridge:<bus>
 *   Karafka               `producer.produce_*` in a consumer class; `produce_many_*([{ topic: }])` of any WaterDrop producer
 */

export interface RubySdkInput {
  file: SitterFile;
  facts: LangFileFacts;
  calls: { node: SyntaxNode; binding: LangBindingFact; path: string[]; via?: { method: string; args: SyntaxNode[] } }[];
  /** Is the constant an ActiveRecord model or an abstract base class of models? */
  isRecordClass(name: string): boolean;
  lookup(name: string, at: SyntaxNode): LangBindingFact | undefined;
  /** Is the expression a Sequel database? */
  isSequel(n: SyntaxNode): boolean;
}

type Value = Pick<ProducerFact, "topic" | "confidence" | "reason" | "evidence">;

const SQL_READ_OR_RUN = /^(?:execute|exec_query|exec_update|exec_delete|exec_insert|select_all|select_one|select_value|select_values|select_rows)$/;
const SQL_OR_AREL = /^(?:insert|update|delete)$/;
const CONNECTION = /^(?:connection|lease_connection|retrieve_connection)$/;
const PG_MODULE = /^PG(?:::Connection)?$/;
const PG_SQL = /^(?:(?:async_|sync_)?exec(?:_params)?|async_query|send_query(?:_params)?)$/;
const PG_PREPARE = /^(?:async_|sync_|send_)?prepare$/;

const MODEL_SQL = /^(?:async_)?(?:find|count)_by_sql$/;
const SANITIZE = /^sanitize_sql(?:_array|_for_conditions)?$/;
const SEQUEL_SQL = /^(?:fetch|run|execute|execute_ddl|execute_dui|execute_insert)$/;
/** ActiveRecord methods that return a relation. */
const QUERY =
  /^(?:all|where|rewhere|not|and|or|merge|joins|left_joins|left_outer_joins|includes|eager_load|preload|references|select|reselect|distinct|order|reorder|in_order_of|group|having|limit|offset|unscoped|unscope|none|lock|readonly|from|with|extending|strict_loading|annotate|optimizer_hints|reverse_order)$/;
/** Writes go to the model's table whatever `from` says. */
const MODEL_WRITE = /^(?:create|insert|insert_all|upsert|upsert_all|update|update_all|delete|delete_all|destroy|destroy_all|find_or_create_by|create_or_find_by|increment_counter|decrement_counter|update_counters)!?$/;

const methodOf = (n: SyntaxNode) => n.childForFieldName("method")?.text ?? "";
const isConstNode = (n: SyntaxNode | null | undefined): n is SyntaxNode => n?.type === "constant" || n?.type === "scope_resolution";

/** Is the call `from(table)` or `find_by_sql(sql)`? `Array#from(2)` takes a number. */
function namesSource(f: SitterFile, n: SyntaxNode): boolean {
  const m = methodOf(n);
  if (m !== "from" && !MODEL_SQL.test(m)) return false;
  const arg = f.call(n)?.args[0];
  return !!arg && f.unwrap(arg).type !== "integer";
}

/** A read in a query chain on a model that does not read the model's table, because `from` or SQL text names another. */
export function readsOther(f: SitterFile, n: SyntaxNode): boolean {
  if (MODEL_WRITE.test(methodOf(n))) return false;
  for (let p: SyntaxNode | null = n; p?.type === "call"; p = p.childForFieldName("receiver")) if (namesSource(f, p)) return true;
  for (let p = n; QUERY.test(methodOf(p)) && p.parent?.type === "call" && p.parent.childForFieldName("receiver")?.id === p.id; ) {
    p = p.parent;
    if (namesSource(f, p)) return true;
  }
  return false;
}

export function rubySdkFacts(cx: RubySdkInput): void {
  const { file: f, facts } = cx;
  const creation = (module: string, ctorName: string, args: ArgView[], at: SyntaxNode) => facts.creations.push({ module, importedName: ctorName, ctorName, args, isNew: false, loc: f.loc(at) });
  const emit = (dir: "producers" | "consumers", system: string, values: Value | Value[], at: SyntaxNode, framework: string) => {
    for (const v of [values].flat()) facts[dir].push({ system, ...v, loc: f.loc(at), framework });
  };
  const unknown = (what: string, text: string): Value => ({ topic: null, confidence: "dynamic", reason: `${what} not statically resolvable: ${text.slice(0, 80)}` });
  /** Every value the expression can have. */
  const valuesOf = (node: SyntaxNode | undefined, what: string, clean: (s: string) => string = (s) => s): Value[] =>
    node ? resolveAll(f, [node], () => f.resolve(node)).map((r) => valueOf(node, r, what, clean)) : [{ topic: null, confidence: "dynamic", reason: `${what} argument missing` }];
  const valueOf = (node: SyntaxNode, r: Resolved, what: string, clean: (s: string) => string): Value => {
    const text = clean(r.text);
    if (r.problems.length || !text) return { ...unknown(what, node.text), reason: `${unknown(what, node.text).reason}${r.problems.length ? ` (${r.problems.join("; ")})` : ""}` };
    return { topic: text, confidence: r.notes.length ? "inferred" : "exact", ...(r.notes.length ? { reason: r.notes.join("; ") } : {}), ...(r.evidence?.length ? { evidence: r.evidence } : {}) };
  };
  const enclosingClass = (n: SyntaxNode): SyntaxNode | undefined => {
    for (let p = n.parent; p; p = p.parent) if (p.type === "class") return p;
    return undefined;
  };
  const superOf = (cls: SyntaxNode | undefined) => named(cls?.childForFieldName("superclass"))[0]?.text ?? "";
  const kwarg = (n: SyntaxNode, name: string) => f.call(n)?.kwargs.find(([k]) => k === name)?.[1];
  /** Hashes of an array literal; undefined when the array is not one. */
  const hashes = (n: SyntaxNode | undefined): Map<string, SyntaxNode>[] | undefined => {
    const u = n ? f.unwrap(n) : undefined;
    if (u?.type !== "array") return undefined;
    const all = named(u).map((e) => f.objectEntries(e)?.entries);
    return all.every((e) => !!e) ? (all as Map<string, SyntaxNode>[]) : undefined;
  };

  // ---------------------------------------------------------------- ActiveRecord connections
  const isRecord = (n: SyntaxNode | null | undefined) => isConstNode(n) && cx.isRecordClass(n.text.replace(/^::/, ""));
  const inRecord = (n: SyntaxNode) => {
    const name = enclosingClass(n)?.childForFieldName("name")?.text;
    return !!name && cx.isRecordClass(name);
  };
  const isConnection = (node: SyntaxNode): boolean => {
    const u = f.unwrap(node);
    if (u.type === "identifier" || u.type === "instance_variable") {
      const b = cx.lookup(u.text, u);
      return b ? b.module === "ActiveRecord::Base" && b.ctorName === "connection" : u.text === "connection" && inRecord(u);
    }
    if (u.type !== "call" || !CONNECTION.test(methodOf(u))) return false;
    const recv = u.childForFieldName("receiver");
    return recv ? isRecord(recv) || ((recv.text === "self" || recv.text === "self.class") && inRecord(u)) : inRecord(u);
  };
  /** `:close_month` / `"dbo.close_month"`, canonical. */
  const procedure = (arg: SyntaxNode): ArgView => {
    const r = f.resolve(arg);
    return r.problems.length ? f.view(arg) : new LiteralView(canonicalSqlName(r.text), r.notes.join("; ") || undefined);
  };
  /** Is the expression a model or a relation on one? */
  const isQuery = (node: SyntaxNode | null, at: SyntaxNode, depth = 0): boolean => {
    if (!node) return inRecord(at);
    if (depth > 12) return false;
    const u = f.unwrap(node);
    if (u.type === "constant" || u.type === "scope_resolution") return isRecord(u);
    if (u.type === "self" || u.text === "self.class") return inRecord(u);
    if (u.type === "call") return QUERY.test(methodOf(u)) && isQuery(u.childForFieldName("receiver"), u, depth + 1);
    if (u.type !== "identifier" && u.type !== "instance_variable") return false;
    return origins(f, u).some((o) => o.node.id !== u.id && f.unwrap(o.node).type === "call" && isQuery(o.node, o.node, depth + 1));
  };
  /** Expressions holding the SQL text: through `[sql, binds]`, `sanitize_sql_array`, `Arel.sql` and variables holding these. */
  const sqlNodes = (arg: SyntaxNode, depth = 0): { node: SyntaxNode; note?: string }[] => {
    const u = f.unwrap(arg);
    if (depth > 6) return [{ node: arg }];
    if (u.type === "array") return named(u)[0] ? sqlNodes(named(u)[0], depth + 1) : [{ node: arg }];
    if (u.type === "call") {
      const inner = f.call(u)?.args[0];
      const recv = u.childForFieldName("receiver")?.text;
      return inner && (SANITIZE.test(methodOf(u)) || (methodOf(u) === "sql" && /^(?:::)?Arel$/.test(recv ?? ""))) ? sqlNodes(inner, depth + 1) : [{ node: arg }];
    }
    if (u.type !== "identifier" && u.type !== "instance_variable") return [{ node: arg }];
    const all = origins(f, u).filter((o) => o.node.id !== u.id);
    const found = all.map((o) => ({ from: o, to: sqlNodes(o.node, depth + 1) }));
    if (!found.some(({ from, to }) => to[0].node.id !== from.node.id)) return [{ node: arg }];
    return found.flatMap(({ from, to }) => to.map((x) => ({ node: x.node, note: x.note ?? from.note ?? `const ${u.text}` })));
  };
  /** `from("t")` as a statement; a subquery that is not known is SQL that is not known. */
  const fromText = (t: string) => (/^\s*\(\s*\$\{/.test(t) ? t.replace(/^\s*\(\s*/, "") : `SELECT * FROM ${t}`);
  /** One statement per SQL text the argument can hold; `source` is what `from(..)` names instead of a statement. */
  const statement = (module: string, arg: SyntaxNode, at: SyntaxNode, source = false) => {
    const nodes = sqlNodes(arg);
    if (!source && nodes[0].node.id === arg.id) return creation(module, "execute", [f.view(arg)], at);
    const all = nodes.flatMap(({ node, note }) => resolveAll(f, [node], () => f.resolve(node)).map((r) => ({ ...r, text: source ? fromText(r.text) : r.text, notes: note ? [...r.notes, note] : r.notes })));
    // the rule matcher keeps one edge per place
    all.forEach((r, i) => facts.creations.push({ module, importedName: "execute", ctorName: "execute", args: [new ResolvedView(arg.text, r)], isNew: false, loc: { ...f.loc(at), column: f.loc(at).column + i } }));
  };

  for (const n of f.nodesOfType(["call", "element_reference"])) {
    const db = accessOf(f, n);
    if (db?.args[0] && (db.method === "[]" ? !isSymbol(f, db.args[0]) && f.unwrap(db.args[0]).type !== "integer" : SEQUEL_SQL.test(db.method)) && cx.isSequel(db.receiver)) statement("Sequel::Statement", db.args[0], n);
    if (n.type !== "call") continue;
    const m = methodOf(n);
    const recv = n.childForFieldName("receiver");
    const arg = f.call(n)?.args[0];
    if (!arg) continue;
    if (namesSource(f, n)) {
      // `from(Line.where(..), :x)`: the relation is a read of its own
      if (isQuery(recv, n) && !(m === "from" && !isConstNode(f.unwrap(arg)) && isQuery(arg, arg))) statement("ActiveRecord::Connection", arg, n, m === "from");
      continue;
    }
    if (!recv) {
      if (m === "execute" && /^(?:::)?ActiveRecord::Migration\b/.test(superOf(enclosingClass(n))) && !f.resolve(arg).problems.length) creation("ActiveRecord::Connection", "execute", [f.view(arg)], n);
      continue;
    }
    if (m === "execute_procedure") {
      if (isRecord(recv) || isConnection(recv)) creation("ActiveRecord::Connection", "Procedure", [procedure(arg)], n);
    } else if ((SQL_READ_OR_RUN.test(m) || (SQL_OR_AREL.test(m) && !f.resolve(arg).problems.length)) && isConnection(recv)) statement("ActiveRecord::Connection", arg, n);
  }

  // ---------------------------------------------------------------- clients with a binding
  for (const { node: n, binding: b, path } of cx.calls) {
    const last = path[path.length - 1];
    if (!last) continue;
    const args = f.call(n)?.args ?? [];
    const made = b.origin !== "import";

    const sql = !made || path.length !== 1 ? undefined : PG_MODULE.test(b.module) ? (PG_SQL.test(last) ? args[0] : PG_PREPARE.test(last) ? args[1] : undefined) : b.module === "Mysql2::Client" && /^(?:query|prepare)$/.test(last) ? args[0] : undefined;
    if (sql) creation(PG_MODULE.test(b.module) ? "PG::Statement" : "Mysql2::Statement", "execute", [f.view(sql)], n);
    else if (/^Stomp::(?:Client|Connection)$/.test(b.module) && made && path.length === 1) {
      const dest = (s: string) => s.replace(/^\/(?:queue|topic)\//, "");
      if (last === "publish") emit("producers", "jms", valuesOf(args[0], "destination", dest), n, "stomp");
      else if (last === "subscribe") emit("consumers", "jms", valuesOf(args[0], "destination", dest), n, "stomp");
    } else if (b.module === "Aws::EventBridge::Client" && made && last === "put_events") {
      const entries = hashes(kwarg(n, "entries"));
      if (!entries?.length) {
        emit("producers", "eventbridge", unknown("event bus", (kwarg(n, "entries") ?? n).text), n, "aws-sdk");
        continue;
      }
      const seen = new Set<string>();
      for (const e of entries) {
        const bus = e.get("event_bus_name");
        const all: Value[] = bus ? valuesOf(bus, "event bus", (s) => s.slice(Math.max(s.lastIndexOf("/"), s.lastIndexOf(":")) + 1)) : [{ topic: "default", confidence: "exact" }];
        for (const v of all) if (!seen.has(String(v.topic))) emit("producers", "eventbridge", v, n, "aws-sdk");
        for (const v of all) seen.add(String(v.topic));
      }
    } else if (/^(?:WaterDrop|Karafka)(?:::|$)/.test(b.module) && /^produce_many_(?:sync|async)$/.test(last)) produceMany(n, args[0]);
  }

  function produceMany(n: SyntaxNode, list: SyntaxNode | undefined): void {
    const messages = hashes(list);
    if (!messages?.length) {
      emit("producers", "kafka", unknown("topic", (list ?? n).text), n, "waterdrop");
      return;
    }
    const seen = new Set<string>();
    for (const m of messages) {
      for (const v of valuesOf(m.get("topic"), "topic")) {
        if (!seen.has(String(v.topic))) emit("producers", "kafka", v, n, "waterdrop");
        seen.add(String(v.topic));
      }
    }
  }
  if (/\b(?:ApplicationConsumer|Karafka::BaseConsumer)\b/.test(f.source)) {
    for (const n of f.nodesOfType("call")) {
      const m = methodOf(n);
      if (!/^produce_(?:many_)?(?:sync|async)$/.test(m) || !/^(?:self\.)?producer$/.test(n.childForFieldName("receiver")?.text ?? "")) continue;
      if (!/(?:^|::)(?:ApplicationConsumer|Karafka::BaseConsumer)$/.test(superOf(enclosingClass(n)))) continue;
      if (m.startsWith("produce_many")) produceMany(n, f.call(n)?.args[0]);
      else emit("producers", "kafka", valuesOf(kwarg(n, "topic"), "topic"), n, "waterdrop");
    }
  }
}
