import { canonicalSqlName } from "../../core/canonical.js";
import type { LangFileFacts } from "./index.js";
import { isQuery, isSession } from "./python-orm-eval.js";
import { LiteralView, nodesOf, type PyModule, type PyProject, type PyVal } from "./python-project.js";
import { named, type CallInfo, type SyntaxNode } from "./sitter.js";

/**
 * SQLModel and SQLAlchemy model classes, as synthetic creations (module "sqlalchemy") for the rules `sqlmodel-table`,
 * `sqlalchemy-orm-read` and `sqlalchemy-orm-write`:
 *   `class Car(SQLModel, table=True)`                 -> `__sqlmodel_table__` (without a `__tablename__` of its own)
 *   `select(Car)`, `.select_from|join(Car)`, `session.get|query(Car)`           -> `__orm_read__`
 *   `insert|update|delete(Car)`, `session.add|merge|delete(obj)`, `add_all`, bulk methods, `query(Car).delete()`
 *                                                     -> `__orm_write__`
 * The argument is the table: `__tablename__` (own or inherited, also `cls.__name__.lower()`), else for SQLModel the lower-cased
 * class name and for Flask-SQLAlchemy its snake case; below the schema of `__table_args__` or of the metadata.
 * Session methods count only on a receiver known to be a session (or, for `query`, with a table class as argument).
 */

const STATEMENT = /^(?:sqlalchemy|sqlmodel)\.(?:\w+\.)*(select|insert|update|delete)$/;
const VERB = /^(?:select|insert|update|delete)$/;
const SQLMODEL = /^sqlmodel\.(?:\w+\.)*SQLModel$/;
const METHODS = /^(?:select_from|join|outerjoin|get|get_one|query|add|add_all|merge|delete|update|bulk_save_objects|bulk_insert_mappings|bulk_update_mappings)$/;

export function ormFacts(project: PyProject, mod: PyModule, facts: LangFileFacts, callNodes: SyntaxNode[]): void {
  if (!project.imports("sqlmodel") && !project.imports("sqlalchemy") && !project.imports("flask_sqlalchemy")) return;
  const { file } = mod;
  const emit = (ctorName: string, table: LiteralView, at: SyntaxNode) =>
    facts.creations.push({ module: "sqlalchemy", importedName: ctorName, ctorName, args: [table], isNew: false, loc: file.loc(at) });
  /** One fact per mention of a model: the rule engine keeps one match per rule and location, and a chain is one location. */
  const emitAll = (ctorName: string, mentions: Mention[]) => {
    for (const m of mentions) emit(ctorName, m.table, m.at);
  };

  for (const c of nodesOf(mod.root, "class_definition")) {
    const ref = { mod, node: c };
    const named = mod.own("__tablename__", c).length > 0; // declared by python.ts
    const table = !named && (isSqlModelTable(project, ref) || flaskOwner(project, ref)?.node.id === c.id) ? tableOf(project, ref) : undefined;
    if (table) emit("__sqlmodel_table__", table, c);
  }

  const unknown = (n: SyntaxNode): Mention => ({ table: new LiteralView(n.text, [], ["model class not statically known"]), at: n });
  const mentions = (vs: PyVal[], at: SyntaxNode): Mention[] => vs.flatMap((v) => {
    const t = tableOfValue(project, v);
    return t ? [{ table: v.maybe ? new LiteralView(t.text, [v.maybe, ...t.notes], t.problems) : t, at }] : [];
  });
  /** Each value of a loop variable or branch-dependent name on its own: matches are unique per rule and position. */
  const split = (n: SyntaxNode, one: (n: SyntaxNode) => Mention[]): Mention[] => {
    const from = project.origins(mod, n);
    if (from.length < 2) return one(n);
    const found = from.flatMap((o) => one(o.node).map((m) => (o.maybe && !m.table.problems.length ? { ...m, table: new LiteralView(m.table.text, [o.maybe, ...m.table.notes]) } : m)));
    return found.some((m) => m.table.problems.length) && !found.some((m) => !m.table.problems.length) ? one(n) : found;
  };
  /** Tables of the entities and columns in an argument list of a statement. */
  const entities = (n: SyntaxNode): Mention[] => {
    const e = file.unwrap(n);
    if (e.type === "call") return project.evalAll(mod, e).some((v) => v.k === "obj" && /^(?:sqlalchemy|sqlmodel)\./.test(v.fq)) ? (mod.call(e)?.args ?? []).flatMap((a) => known(a)) : [];
    if (e.type !== "identifier" && e.type !== "attribute") return [];
    const tables = known(e);
    if (tables.length) return tables;
    // a column or label of something else (`sub.c.id`), a variable holding a known value: not a model
    let root = e;
    while (root.type === "attribute" && !/^(?:self|cls)$/.test(root.childForFieldName("object")!.text)) root = file.unwrap(root.childForFieldName("object")!);
    if (root.type !== "identifier" && root.type !== "attribute") return [];
    const vs = project.evalAll(mod, e);
    const rootVals = root.id === e.id ? vs : project.evalAll(mod, root);
    return [...vs, ...rootVals].some((v) => v.k !== "class" && !(v.k === "ext" && !/^(?:sqlalchemy|sqlmodel)\b/.test(v.fq))) ? [] : [unknown(e)];
  };
  /** Tables of a model class, a column of it (`Car.id`), `aliased(Car)` or a Core table (`cars`, `cars.c.id`). */
  const known = (n: SyntaxNode): Mention[] => {
    const e = file.unwrap(n);
    const tables = mentions(project.evalAll(mod, e), e);
    if (tables.length) return tables;
    if (e.type === "attribute") return known(e.childForFieldName("object")!);
    return e.type === "call" ? (mod.call(e)?.args ?? []).flatMap(known) : [];
  };
  /** Tables of the model instances an expression stands for. */
  const objects = (n: SyntaxNode): Mention[] => {
    const tables = mentions(project.evalAll(mod, n).filter((v) => v.k === "inst"), n);
    return tables.length ? tables : [unknown(n)];
  };
  const objectList = (n: SyntaxNode): Mention[] => {
    const e = file.unwrap(n);
    if (/^(?:list_comprehension|generator_expression|set_comprehension)$/.test(e.type) && e.namedChild(0)) return objects(e.namedChild(0)!);
    const items = project.listItems(mod, e);
    if (items) return items.flatMap((i) => (i.mod === mod ? objects(i.node) : mentions(project.evalAll(i.mod, i.node), e)));
    return [unknown(e)];
  };

  for (const n of callNodes) {
    const fn = n.childForFieldName("function");
    const c = fn && mod.call(n);
    if (!fn || !c) continue;
    const arg = c.args[0] ?? c.kwargs.find(([k]) => /^(?:entity|instance|instances|mapper|objects)$/.test(k))?.[1];
    const method = fn.type === "attribute" ? (fn.childForFieldName("attribute")?.text ?? "") : "";
    // select(Car), sa.delete(Car), `from sqlmodel import select as pick`
    if (fn.type === "identifier" ? mod.lookup(fn.text, fn).some((s) => s.t === "import" && VERB.test(s.name)) || (mod.stars.length > 0 && VERB.test(fn.text)) : VERB.test(method)) {
      const f = project.eval(mod, fn);
      const kind = f?.k === "ext" ? STATEMENT.exec(f.fq)?.[1] : undefined;
      if (kind) {
        if (kind === "select") emitAll("__orm_read__", c.args.flatMap((a) => split(a, entities)));
        else if (arg) emitAll("__orm_write__", split(arg, entities));
        continue;
      }
    }
    const object = fn.childForFieldName("object");
    // `d.get("key")`, `",".join(xs)`: cheap to rule out before looking up the receiver
    if (!METHODS.test(method) || !object || object.type === "string" || /^(?:string|integer|float|none|true|false)$/.test(arg?.type ?? "")) continue;
    if (/^(?:select_from|join|outerjoin)$/.test(method)) {
      if (arg) emitAll("__orm_read__", known(arg));
      continue;
    }
    const receivers = project.evalAll(mod, object);
    if ((method === "delete" || method === "update") && receivers.some(isQuery)) {
      emitAll("__orm_write__", receivers.flatMap((r) => (r.k === "obj" && r.call?.args[0] ? mentions(project.evalAll(r.mod, r.call.args[0]), n) : [])));
      continue;
    }
    if (!arg) continue;
    if (!receivers.some((r) => isSession(project, r))) {
      if (method === "query" && !receivers.length) emitAll("__orm_read__", known(arg));
      continue;
    }
    if (method === "query") emitAll("__orm_read__", c.args.flatMap((a) => split(a, entities)));
    else if (method === "get" || method === "get_one") emitAll("__orm_read__", split(arg, entities));
    else if (method === "add_all" || method === "bulk_save_objects") emitAll("__orm_write__", objectList(arg));
    else if (method.startsWith("bulk_")) emitAll("__orm_write__", entities(arg));
    else if (method !== "update") emitAll("__orm_write__", split(arg, objects));
  }
}

/** A table and the place where its model is named. */
interface Mention {
  table: LiteralView;
  at: SyntaxNode;
}
type ClassRef = { mod: PyModule; node: SyntaxNode };

function isSqlModelTable(project: PyProject, c: ClassRef): boolean {
  const flag = named(c.node.childForFieldName("superclasses")).some((k) => k.type === "keyword_argument" && k.childForFieldName("name")?.text === "table" && k.childForFieldName("value")?.type === "true");
  return flag && isSqlModel(project, c);
}
const isSqlModel = (project: PyProject, c: ClassRef) => project.typeNames({ k: "inst", mod: c.mod, node: c.node }).some((t) => SQLMODEL.test(t));

const isFlaskModel = (project: PyProject, c: ClassRef) => project.typeNames({ k: "inst", mod: c.mod, node: c.node }).includes("flask_sqlalchemy.Model");
const isAbstract = (c: ClassRef) => c.mod.own("__abstract__", c.node).some((s) => s.t === "init" && s.node.type === "true");
const hasKey = (c: SyntaxNode) => /\bprimary_key\s*=\s*True\b/.test(c.text);

/**
 * The Flask-SQLAlchemy model whose name gives the table of a class: itself, or for a subclass without a primary key
 * (single-table inheritance) the model it shares the table with.
 */
function flaskOwner(project: PyProject, c: ClassRef): ClassRef | undefined {
  const isModel = (m: ClassRef) => isFlaskModel(project, m) && !isAbstract(m);
  if (!isModel(c)) return undefined;
  const mro = project.mro(c);
  const keyed = mro.findIndex((m) => hasKey(m.node));
  return keyed < 0 ? undefined : isModel(mro[keyed]) ? mro[keyed] : mro.slice(0, keyed).reverse().find(isModel);
}

/** Table of a model class; undefined when the class is not a table. */
export function tableOf(project: PyProject, c: ClassRef): LiteralView | undefined {
  const name = unqualified(project, c);
  return name && inSchema(name, schemaOf(project, c));
}

function unqualified(project: PyProject, c: ClassRef): LiteralView | undefined {
  const sqlModel = isSqlModel(project, c);
  if (sqlModel && !isSqlModelTable(project, c)) return undefined;
  const cls = c.node.childForFieldName("name")?.text ?? "";
  const mro = project.mro(c);
  for (const m of mro) {
    const s = m.mod.own("__tablename__", m.node)[0];
    if (!s) continue;
    if (s.t !== "init") {
      // @declared_attr def __tablename__(cls): return cls.__name__.lower()
      const returned = s.t === "def" ? nodesOf(s.node, "return_statement").map((r) => r.namedChild(0)?.text) : [];
      const byClass = returned.length === 1 && /^cls\.__name__(?:\.lower\(\))?$/.test(returned[0] ?? "");
      return byClass ? new LiteralView(cls, [`__tablename__ is derived from the name of class ${cls}`]) : new LiteralView(cls, [], [`__tablename__ of class ${cls} is computed`]);
    }
    const r = m.mod.file.resolve(s.node);
    return new LiteralView(r.problems.length ? cls : r.text, r.notes, r.problems);
  }
  if (sqlModel) return new LiteralView(cls.toLowerCase(), [`SQLModel default table name of class ${cls}`]);
  const model = flaskOwner(project, c)?.node.childForFieldName("name")?.text;
  if (!model) return undefined;
  const snake = model.replace(/(?<=[a-z0-9])[A-Z]|(?!^)[A-Z](?=[a-z])/g, "_$&").toLowerCase().replace(/^_+/, "");
  return new LiteralView(snake, [`Flask-SQLAlchemy default table name of class ${model}`]);
}

interface Schema {
  text?: string;
  notes: string[];
}
const kwarg = (c: CallInfo, name: string) => c.kwargs.find(([k]) => k === name)?.[1];
function schemaText(m: PyModule, n: SyntaxNode | undefined): Schema | undefined {
  if (!n || n.type === "none") return undefined;
  const r = m.file.resolve(n);
  return r.problems.length ? { notes: [`table schema not statically resolvable: ${n.text.slice(0, 60)}`] } : { text: r.text, notes: r.notes };
}
/** `MetaData(schema="sales")`. */
const metadataSchema = (vs: PyVal[]): Schema | undefined => {
  const v = vs.find((x) => x.k === "obj" && /^sqlalchemy\.(?:\w+\.)*MetaData$/.test(x.fq));
  return v?.k === "obj" && v.call ? schemaText(v.mod, kwarg(v.call, "schema")) : undefined;
};

/** Schema of a model class: `__table_args__` (a dict, or the last item of a tuple), else its metadata's. */
function schemaOf(project: PyProject, c: ClassRef): Schema | undefined {
  const mro = project.mro(c);
  for (const m of mro) {
    const s = m.mod.own("__table_args__", m.node)[0];
    if (s?.t !== "init") continue;
    const v = m.mod.file.unwrap(s.node);
    const entries = m.mod.file.objectEntries(v.type === "tuple" ? (named(v).pop() ?? v) : v)?.entries;
    const own = schemaText(m.mod, entries?.get("schema"));
    if (own) return own;
    break;
  }
  for (const m of mro) {
    const s = m.mod.own("metadata", m.node)[0];
    if (s?.t === "init") return metadataSchema(project.evalAll(m.mod, s.node));
    // Base = declarative_base(metadata=...), SQLAlchemy(metadata=...)
    for (const b of project.bases(m)) {
      const meta = b.k === "obj" && b.call && /\.declarative_base$/.test(b.fq) ? kwarg(b.call, "metadata") : undefined;
      if (b.k === "obj" && meta) return metadataSchema(project.evalAll(b.mod, meta));
    }
  }
  return undefined;
}
const inSchema = (t: LiteralView, s: Schema | undefined): LiteralView =>
  !s ? t : new LiteralView(s.text && !t.problems.length ? canonicalSqlName(`${s.text}.${t.text}`) : t.text, [...t.notes, ...s.notes], t.problems);

/** Core `Table("stock", metadata, schema="wh")` below its schema; undefined when it has none. */
export function qualifiedTable(project: PyProject, mod: PyModule, c: CallInfo): LiteralView | undefined {
  const s = schemaText(mod, kwarg(c, "schema")) ?? (c.args[1] ? metadataSchema(project.evalAll(mod, c.args[1])) : undefined);
  if (!s) return undefined;
  const r = mod.file.resolve(c.args[0]);
  return inSchema(new LiteralView(r.text, r.notes, r.problems), s);
}

/** Table of a model class, a model instance or a Core `Table("cars", metadata)`. */
function tableOfValue(project: PyProject, v: PyVal): LiteralView | undefined {
  if (v.k === "class" || v.k === "inst") return tableOf(project, v);
  if (v.k !== "obj" || !/^sqlalchemy\.(?:\w+\.)*Table$/.test(v.fq) || !v.call?.args[0]) return undefined;
  const qualified = qualifiedTable(project, v.mod, v.call);
  if (qualified) return qualified;
  const r = v.mod.file.resolve(v.call.args[0]);
  return new LiteralView(r.text, r.notes, r.problems);
}
