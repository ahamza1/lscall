import type { PyModule, PyProject, PyVal } from "./python-project.js";
import type { CallInfo } from "./sitter.js";

/**
 * What the evaluator (python-project.ts) knows about SQLAlchemy / SQLModel objects, so that `db.exec(select(Car)).first()`,
 * `db.get(Car, id)` or `Car.model_validate(data)` evaluate to an instance of `Car`:
 *   sessionmaker()() / async_sessionmaker()()       -> Session
 *   Flask-SQLAlchemy `db.session|Model|select`      -> the SQLAlchemy ones
 *   `select(Car).where(..)...`, `session.query(Car)...` -> the statement; executed: its result; `.first()`...: a row
 */

const SESSION = /^(?:sqlalchemy|sqlmodel)\.(?:\w+\.)*(?:Session|AsyncSession|scoped_session|async_scoped_session)$/;
const SESSION_FACTORY = /^sqlalchemy\.(?:\w+\.)*(?:async_)?sessionmaker$/;
const SELECT = /^(?:sqlalchemy|sqlmodel)\.(?:\w+\.)*select$/;
const QUERY = "sqlalchemy.orm.Query";
/** Methods of a result or query that give one row (or None). */
const ONE = /^(?:first|one|one_or_none|scalar|scalar_one|scalar_one_or_none|get|get_or_404|first_or_404|one_or_404)$/;
/** Pydantic constructors inherited by SQLModel classes. */
const CONSTRUCTORS = /^(?:model_validate|model_validate_json|model_construct|parse_obj|from_orm|construct)$/;

const sessionOf = (mod: PyModule): PyVal => ({ k: "obj", fq: "sqlalchemy.orm.Session", module: "sqlalchemy.orm", name: "Session", mod });
export const isSession = (project: PyProject, v: PyVal): boolean => project.typeNames(v).some((t) => SESSION.test(t));
export const isQuery = (v: PyVal): boolean => v.k === "obj" && v.fq === QUERY;
const isStatement = (v: PyVal): v is Extract<PyVal, { k: "obj" }> => v.k === "obj" && !!v.call && (v.fq === QUERY || SELECT.test(v.fq));

/** Attribute of an external object. */
export function ormMember(o: Extract<PyVal, { k: "obj" }>, attr: string): PyVal[] {
  if (o.fq !== "flask_sqlalchemy.SQLAlchemy") return [];
  if (attr === "session") return [sessionOf(o.mod)];
  if (attr === "Model") return [{ k: "ext", fq: "flask_sqlalchemy.Model", module: "flask_sqlalchemy", name: "Model" }];
  return /^(?:select|insert|update|delete)$/.test(attr) ? [{ k: "ext", fq: `sqlalchemy.${attr}`, module: "sqlalchemy", name: attr }] : [];
}

/** Calling an external object. */
export function ormInvoke(o: Extract<PyVal, { k: "obj" }>, mod: PyModule): PyVal[] {
  if (SESSION_FACTORY.test(o.fq)) return [sessionOf(mod)];
  return SESSION.test(o.fq) && /scoped_session$/.test(o.fq) ? [o] : [];
}

/** Result of the method call `<o>.<method>(...)` made in `mod`; `key` identifies the call. */
export function ormMethod(project: PyProject, mod: PyModule, o: PyVal, method: string, call: CallInfo, key: string, depth: number): PyVal[] {
  if (o.k === "class") return CONSTRUCTORS.test(method) ? [{ k: "inst", mod: o.mod, node: o.node, callMod: mod, call, key }] : [];
  if (isStatement(o)) return ONE.test(method) ? rowOf(project, o, depth) : [o];
  if (!isSession(project, o)) return [];
  if (method === "query") return [{ k: "obj", fq: QUERY, module: "sqlalchemy.orm", name: "Query", mod, call, key }];
  const arg = call.args[0];
  if (!arg) return [];
  if (method === "get" || method === "get_one") return instances(project.evalAll(mod, arg, depth + 1));
  if (method === "merge") return project.evalAll(mod, arg, depth + 1);
  if (!/^(?:exec|execute|scalars|scalar|stream|stream_scalars)$/.test(method)) return [];
  const statements = project.evalAll(mod, arg, depth + 1).filter(isStatement);
  return method === "scalar" ? statements.flatMap((s) => rowOf(project, s, depth)) : statements;
}

/** A row of `select(Car)`; statements over several entities or columns give tuples or scalars, i.e. nothing. */
export function rowOf(project: PyProject, v: PyVal, depth: number): PyVal[] {
  return isStatement(v) && v.call!.args.length === 1 ? instances(project.evalAll(v.mod, v.call!.args[0], depth + 1)) : [];
}

const instances = (vs: PyVal[]): PyVal[] => vs.flatMap((v): PyVal[] => (v.k === "class" ? [{ k: "inst", mod: v.mod, node: v.node }] : []));
