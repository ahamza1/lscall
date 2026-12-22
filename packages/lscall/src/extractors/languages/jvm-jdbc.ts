import type { Resolved } from "../ts-shared.js";
import { emptyResolved, enclosingClass, findClass, methodName, ResolvedView, type ClassInfo, type FoundClass, type Jvm, type JvmUnit, type TypeInfo } from "./jvm-ast.js";
import { scopesOf } from "./jvm-scope.js";
import { named, type SyntaxNode } from "./sitter.js";
import type { ArgView, LangBindingFact } from "./types.js";

/**
 * JDBC object model for the java.sql rules (rules/jvm.yaml), which match on `java.sql` Connection / Statement:
 * - driver classes (SQL Server, DB2, Oracle, PostgreSQL) count as the java.sql type they implement;
 * - a chain through a DataSource, DriverManager or a connection helper method (`ds.getConnection().prepareStatement(..)`)
 *   is a call on that Connection, and `con.createStatement().executeQuery(..)` a call on the Statement;
 * - the parameter of a Spring / Hibernate connection callback is a Connection, and so is the implicit receiver of
 *   Kotlin `with(conn) { .. }`.
 * Also: subclasses of Spring's `StoredProcedure`, as synthetic creations.
 */

const DRIVERS = /^(?:com\.microsoft\.sqlserver\.jdbc|com\.ibm\.db2\.jcc|com\.ibm\.as400\.access|oracle\.jdbc(?:\.\w+)?|org\.postgresql(?:\.\w+)?)$/;
const DATA_SOURCES =
  /^(?:javax\.sql|io\.agroal\.api|com\.zaxxer\.hikari|com\.microsoft\.sqlserver\.jdbc|com\.ibm\.db2\.jcc|com\.ibm\.as400\.access|oracle\.jdbc\.(?:pool|datasource(?:\.\w+)?)|oracle\.ucp\.jdbc|org\.postgresql\.ds|com\.mysql\.(?:cj\.)?jdbc|org\.mariadb\.jdbc|org\.h2\.jdbcx|org\.apache\.commons\.dbcp2?|org\.apache\.tomcat\.jdbc\.pool|org\.springframework\.jdbc\.datasource|com\.mchange\.v2\.c3p0|com\.alibaba\.druid\.pool)$/;

/** `java.sql` type implemented by a driver class (`SQLServerConnection` -> Connection). */
export function jdbcType(ti: Pick<TypeInfo, "simple" | "module">): { module: string; ctorName: string } | undefined {
  if (!ti.module || !DRIVERS.test(ti.module)) return undefined;
  const m = /(Connection|PreparedStatement|CallableStatement|Statement)$/.exec(ti.simple);
  return m ? { module: "java.sql", ctorName: m[1] } : undefined;
}

const javaSql = (name: string, type: string): LangBindingFact => ({ name, module: "java.sql", importedName: type, ctorName: type, ctorArgs: [], origin: "derived" });
export const connectionBinding = (name: string) => javaSql(name, "Connection");

const isDataSource = (t: { module?: string; simple: string } | undefined) => !!t?.module && DATA_SOURCES.test(t.module) && /DataSource\w*$/.test(t.simple);
const isConnection = (t: { module?: string; simple: string } | undefined) => !!t?.module && ((t.module === "java.sql" && t.simple === "Connection") || jdbcType({ simple: t.simple, module: t.module })?.ctorName === "Connection");
const typeOf = (b: LangBindingFact | undefined) => b && { module: b.module, simple: b.ctorName ?? b.importedName };
const GET = /^(?:getConnection|connection)$/;
const JDBC_TEMPLATE = /^(?:NamedParameter)?Jdbc(?:Template|Operations)$/;

/** Declared return type of a method `c` has or inherits, with the unit that can look it up. */
function returnType(c: FoundClass, method: string, depth = 0): TypeInfo | undefined {
  for (const m of c.cls.methods) {
    if (methodName(c.unit.file, m) !== method) continue;
    const kids = named(m);
    const params = kids.findIndex((k) => k.type === "function_value_parameters");
    const t = c.unit.file.language === "java" ? m.childForFieldName("type") : kids.slice(params + 1).find((k) => k.type === "user_type" || k.type === "nullable_type");
    if (t) return c.unit.typeInfo(t.text);
  }
  // inherited from a base class
  for (const s of depth < 4 ? c.cls.supers : []) {
    const up = findClass(c.unit, s);
    const r = up && up.cls !== c.cls ? returnType(up, method, depth + 1) : undefined;
    if (r) return r;
  }
  return undefined;
}

/** How many leading segments of a chain (after its root) yield a java.sql.Connection; undefined when none do. */
function connectionPrefix(unit: JvmUnit, root: string, path: string[], b: LangBindingFact | undefined, at: SyntaxNode): number | undefined {
  const t = typeOf(b);
  if (path.length && GET.test(path[0])) {
    if (isDataSource(t)) return 1;
    if (b && ((b.module === "java.sql" && t!.simple === "DriverManager") || (b.module === "org.springframework.jdbc.datasource" && t!.simple === "DataSourceUtils"))) return 1;
  }
  if (path.length > 1 && /^(?:getDataSource|dataSource)$/.test(path[0]) && GET.test(path[1]) && b && /^org\.springframework\.jdbc/.test(b.module)) return 2;
  if (b && b.origin !== "import") return undefined;
  // helper methods: `open().prepareStatement(..)`, `Db.connect().prepareStatement(..)`, `db.connect()..`
  const after = (r: TypeInfo | undefined, used: number) => (isConnection(r) ? used : isDataSource(r) && GET.test(path[used] ?? "") ? used + 1 : undefined);
  const name = root.replace(/^this\./, "");
  const own = enclosingClass(unit, at);
  const local = own && /connect|datasource|open/i.test(name) && !scopesOf(unit.file).lookup(root, at) ? returnType({ unit, cls: own }, name) : undefined;
  if (local) return after(local, 0);
  if (!path.length || !/connect|datasource/i.test(path[0])) return undefined;
  const type = /^[A-Z]/.test(name) ? name : scopesOf(unit.file).lookup(root, at)?.type?.text;
  const holder = type ? findClass(unit, type) : undefined;
  return holder && after(returnType(holder, path[0]), 1);
}

/** A chain seen from its Connection / Statement: the binding and what is called on it. */
export function jdbcChain(unit: JvmUnit, root: string, path: string[], b: LangBindingFact | undefined, at: SyntaxNode): { b: LangBindingFact; path: string[] } | undefined {
  const n = connectionPrefix(unit, root, path, b, at);
  const on = n !== undefined ? connectionBinding(root) : b?.module === "java.sql" ? b : undefined;
  if (!on) return undefined;
  let rest = path.slice(n ?? 0);
  while (rest.length > 1 && /^(?:createStatement|prepareStatement|prepareCall|unwrap|apply|also)$/.test(rest[0])) rest = rest.slice(1);
  return n === undefined && rest.length === path.length ? undefined : { b: on, path: rest };
}

const IMPLICIT = /^(?:prepareStatement|prepareCall|createStatement|execute|executeQuery|executeUpdate|executeLargeUpdate|addBatch|getConnection|connection)$/;

/** Kotlin `with(conn) { prepareStatement(..) }`, `conn.run { .. }`, `.apply { .. }`: a chain on the implicit receiver. */
export function implicitJdbc(unit: JvmUnit, binding: Jvm["binding"], root: string, path: string[], at: SyntaxNode): { b: LangBindingFact; path: string[] } | undefined {
  const { file } = unit;
  if (file.language !== "kotlin" || !IMPLICIT.test(root) || scopesOf(file).lookup(root, at)) return undefined;
  for (let p = at.parent; p && p.type !== "function_declaration" && p.type !== "class_body"; p = p.parent) {
    if (p.type !== "lambda_literal") continue;
    let call: SyntaxNode | null = p.parent;
    while (call && call.type !== "call_expression") call = call.parent;
    const callee = call?.namedChild(0);
    let target: SyntaxNode | null | undefined;
    if (callee?.type === "call_expression" && callee.namedChild(0)?.text === "with") target = file.call(callee)?.args[0];
    else if (callee?.type === "navigation_expression" && /\.(?:run|apply)$/.test(callee.text)) target = callee.namedChild(0);
    if (!target) continue;
    // the innermost receiver decides; when it is not a JDBC object the call may be its own
    const u = file.unwrap(target);
    const ch = file.chain(u);
    if (!ch) return undefined;
    const b = binding(ch.root, u);
    const on = (jdbcChain(unit, ch.root, ch.path, b, u) ?? implicitJdbc(unit, binding, ch.root, ch.path, u))?.b ?? (b?.module === "java.sql" || !ch.path.length ? b : undefined);
    if (!on || !(on.module === "java.sql" || isDataSource(typeOf(on)))) return undefined;
    const full = [root, ...path];
    return jdbcChain(unit, "", full, on, at) ?? (on.module === "java.sql" ? { b: on, path: full } : undefined);
  }
  return undefined;
}

const SAM: Record<string, string> = { ConnectionCallback: "Connection", PreparedStatementCreator: "Connection", CallableStatementCreator: "Connection", Work: "Connection", ReturningWork: "Connection", StatementCallback: "Statement" };
const SAM_MODULE = /^org\.(?:springframework\.jdbc\.core|hibernate\.jdbc)$/;

/** Binding of the first parameter of a lambda that receives a JDBC object. */
export function callbackBinding(j: Pick<Jvm, "unit" | "file" | "binding">, lambda: SyntaxNode, name: string): LangBindingFact | undefined {
  const { file, unit } = j;
  const sam = (type: string | undefined) => {
    const ti = type ? unit.typeInfo(type) : undefined;
    return ti?.module && SAM_MODULE.test(ti.module) && Object.hasOwn(SAM, ti.simple) ? javaSql(name, SAM[ti.simple]) : undefined;
  };
  // the call the lambda is an argument of, through casts, parentheses and Kotlin argument wrappers
  for (let p = lambda.parent; p; p = p.parent) {
    if (p.type === "cast_expression") return sam(p.childForFieldName("type")?.text);
    if (file.isCall(p)) {
      const c = file.call(p);
      if (!c?.chain) return undefined;
      const { root, path } = c.chain;
      if (!path.length) return sam(root);
      const method = path[path.length - 1];
      const b = j.binding(root, p);
      if (!b || c.args[0] === undefined || file.unwrap(c.args[0]).id !== lambda.id) return undefined;
      if (/^org\.springframework\.jdbc\.core/.test(b.module) && JDBC_TEMPLATE.test(b.ctorName ?? "") && /^(?:call|update|query|execute|batchUpdate)$/.test(method)) return connectionBinding(name);
      if (/^(?:doWork|doReturningWork)$/.test(method) && /^(?:org\.hibernate|(?:jakarta|javax)\.persistence)\b/.test(b.module)) return connectionBinding(name);
      return undefined;
    }
    if (!/^(?:argument_list|value_arguments?|parenthesized_expression|call_suffix|annotated_lambda)$/.test(p.type)) return undefined;
  }
  return undefined;
}

// ------------------------------------------------------------------ Spring StoredProcedure subclasses

const OBJECT = /^org\.springframework\.jdbc\.object$/;

interface Ctor {
  /** Arguments of the `super(..)` call, and the parameters visible to it. */
  superArgs: SyntaxNode[];
  params: string[];
  at: SyntaxNode;
}
function constructors(unit: JvmUnit, cls: ClassInfo): Ctor[] {
  const { file } = unit;
  if (file.language === "java") {
    return named(cls.node.childForFieldName("body"))
      .filter((m) => m.type === "constructor_declaration")
      .flatMap((m) => {
        const call = file.nodesOfType("explicit_constructor_invocation", m).find((x) => x.childForFieldName("constructor")?.type === "super");
        return [{ superArgs: named(call?.childForFieldName("arguments")), params: named(m.childForFieldName("parameters")).map((p) => p.childForFieldName("name")?.text ?? ""), at: call ?? m }];
      });
  }
  const primary = named(cls.node).find((k) => k.type === "primary_constructor");
  const params = named(primary).filter((k) => k.type === "class_parameter").map((p) => named(p).find((k) => k.type === "simple_identifier")?.text ?? "");
  const invoked = named(cls.node).filter((k) => k.type === "delegation_specifier").map((d) => named(d)[0]).find((k) => k?.type === "constructor_invocation");
  const args = named(named(invoked).find((k) => k.type === "value_arguments")).map((a) => file.unwrap(a));
  return invoked ? [{ superArgs: args, params, at: invoked }] : [];
}

/** Position of the procedure name in the constructor of a (possibly indirect) StoredProcedure base class. */
function nameIndex(unit: JvmUnit, cls: ClassInfo, depth = 0): number | undefined {
  for (const s of cls.supers) {
    const ti = unit.typeInfo(s.replace(/`/g, ""));
    if (ti?.simple === "StoredProcedure" && ti.module && OBJECT.test(ti.module)) return 1;
    const up = depth < 4 ? findClass(unit, s) : undefined;
    const i = up && up.cls !== cls ? nameIndex(up.unit, up.cls, depth + 1) : undefined;
    if (up && i !== undefined) {
      // the base forwards one of its own parameters: `Base(String proc, DataSource ds) { super(ds, proc); }`
      for (const c of constructors(up.unit, up.cls)) {
        const at = c.superArgs[i] ? c.params.indexOf(c.superArgs[i].text) : -1;
        if (at >= 0) return at;
      }
    }
  }
  return undefined;
}

export function storedProcedures(j: Jvm): void {
  const { file, unit, facts } = j;
  const emit = (view: ArgView, at: SyntaxNode) =>
    facts.creations.push({ module: "org.springframework.jdbc.object", importedName: "StoredProcedure", ctorName: "StoredProcedure", args: [], kwargs: { procedure: view }, isNew: false, loc: file.loc(at) });
  const setSql = (from: SyntaxNode) => {
    for (const n of file.nodesOfType(j.java ? "method_invocation" : "call_expression", from)) {
      const c = file.call(n);
      if (c?.chain && !c.chain.path.length && /^(?:this\.)?setSql$/.test(c.chain.root) && c.args[0]) return c.args[0];
    }
    return undefined;
  };
  for (const cls of unit.classes()) {
    const i = nameIndex(unit, cls);
    if (i === undefined) continue;
    const ctors = constructors(unit, cls);
    const superNames = ctors.map((c) => c.superArgs[i]).filter((a): a is SyntaxNode => !!a);
    const args = superNames.length ? superNames : [setSql(cls.node)].filter((a): a is SyntaxNode => !!a);
    if (cls.isAbstract && args.every((a) => ctors.some((c) => c.params.includes(a.text)))) continue; // named by its subclasses
    if (args.length) for (const a of args) emit(file.view(a), a);
    else emit(new ResolvedView((): Resolved => ({ ...emptyResolved("${procedure}"), problems: [`procedure name of ${cls.name} is not set in the class`] }), cls.name), cls.node);
  }
  // `new StoredProcedure(ds, "p") { .. }`
  for (const n of file.nodesOfType("object_creation_expression")) {
    const ti = unit.typeInfo(n.childForFieldName("type")?.text ?? "");
    const arg = file.call(n)?.args[1];
    if (ti?.simple === "StoredProcedure" && ti.module && OBJECT.test(ti.module) && arg) emit(file.view(arg), n);
  }
}
