import { emptyRes, enclosing, type Resolved } from "./dotnet-ast.js";
import { sqlProc } from "../../rules/matcher.js";
import type { ArgView } from "./index.js";
import { named, type CallInfo, type SitterFile, type SyntaxNode } from "./sitter.js";

/**
 * SQL command text of ADO.NET, Dapper and EF Core calls.
 *
 * A stored-procedure command (`CommandType.StoredProcedure`, or a text that calls one: `EXEC p`, `CALL p()`,
 * also after `SET NOCOUNT ON;`) is reported as
 * the named argument `StoredProcedure` = `EXEC <name>`, read by the `sql-procedure*` rules (capture transform
 * `sqlProc`); its positional text is withheld when it could be mistaken for a table statement.
 */

/** ADO.NET connection / command / adapter namespaces. */
export const ADO = /^(?:Microsoft\.Data\.(?:SqlClient|Sqlite)|System\.Data(?:\.(?:SqlClient|Common|Odbc|OleDb))?|Npgsql|MySqlConnector|MySql\.Data(?:\.MySqlClient)?|IBM\.Data\.\w+(?:\.\w+)*|Oracle\.ManagedDataAccess\.Client)$/;
/** Connection types a project class can hand out (dotnet-connections.ts). */
export const KNOWN_CONNECTIONS: ReadonlySet<string> = new Set([
  "IDbConnection", "DbConnection", "SqlConnection", "NpgsqlConnection", "MySqlConnection", "SqliteConnection", "DB2Connection",
  "OracleConnection", "OdbcConnection", "OleDbConnection",
]);
export const COMMAND_TYPE = /^(?:Sql|DB2|Npgsql|MySql|Sqlite|Oracle|Odbc|OleDb|Db|IDb)(?:Command|DataAdapter)$/;
/** Dapper and EF Core methods whose first argument is SQL. */
export const SQL_METHOD = /^(?:Query|Execute(?!Delete|Update)|SqlQuery|FromSql)/;

const isStoredType = (n: SyntaxNode | undefined) => !!n && /(?:^|\.)StoredProcedure$/.test(n.text);

/** `EXEC <procedure name>` for a bare procedure name. */
class ProcView implements ArgView {
  constructor(private readonly inner: ArgView) {}
  get text(): string {
    return this.inner.text;
  }
  get bareText(): string {
    return this.inner.bareText;
  }
  isStringLike(): boolean {
    return true;
  }
  resolveString(...a: Parameters<ArgView["resolveString"]>): Resolved {
    const r = this.inner.resolveString(...a);
    return sqlProc(r.text) ? r : { ...r, text: `EXEC ${r.text}` };
  }
  envName(): undefined {
    return undefined;
  }
  prop(): "opaque" {
    return "opaque";
  }
  asNew(): undefined {
    return undefined;
  }
  keyword(): undefined {
    return undefined;
  }
}

/** A withheld argument: not a string, no properties. */
class Withheld extends ProcView {
  override isStringLike(): boolean {
    return false;
  }
  override resolveString(): Resolved {
    return emptyRes();
  }
}

export interface SqlText {
  view: ArgView;
  procedure?: ArgView;
}

export function sqlText(f: SitterFile, text: SyntaxNode, stored: boolean): SqlText {
  const view = f.view(text);
  if (!view.isStringLike()) return { view };
  if (stored) return { view: new Withheld(view), procedure: new ProcView(view) };
  const r = f.resolve(text);
  if (!sqlProc(r.text)) return { view };
  return { view: r.text.includes("${") ? new Withheld(view) : view, procedure: view };
}

/** SQL argument of a Dapper / EF call: `conn.Query("p", args, commandType: CommandType.StoredProcedure)`, `new CommandDefinition(..)`. */
export function sqlCallText(f: SitterFile, args: SyntaxNode[], kwargs: [string, SyntaxNode][]): SqlText | undefined {
  const text = args[0] ?? kwargs.find(([k]) => k === "sql" || k === "commandText")?.[1];
  if (!text) return undefined;
  let u = f.unwrap(text);
  if (u.type === "identifier") u = f.unwrap(f.constNode(u.text) ?? u);
  if (u.type === "object_creation_expression" && f.call(u)?.typeName === "CommandDefinition") {
    const c = f.call(u)!;
    return sqlCallText(f, c.args, c.kwargs);
  }
  return sqlText(f, text, args.slice(1).some(isStoredType) || kwargs.some(([k, v]) => k === "commandType" && isStoredType(v)));
}

interface Scope {
  f: SitterFile;
  lookup(name: string, at: SyntaxNode): { decl: SyntaxNode } | undefined;
}

/** CommandText / CommandType assignments of the command variables of one file. */
export class SqlCommands {
  private readonly types = new Map<number, { pos: number; stored: boolean }[]>();
  private readonly texts = new Map<number, number[]>();
  /** `cmd.CommandText = <text>`, in document order. */
  readonly assigned: { at: SyntaxNode; receiver: SyntaxNode; text: SyntaxNode }[] = [];

  constructor(private readonly scope: Scope) {
    for (const n of scope.f.nodesOfType("assignment_expression")) {
      const left = n.childForFieldName("left");
      const right = n.childForFieldName("right");
      const prop = left?.type === "member_access_expression" ? left.childForFieldName("name")?.text : undefined;
      const receiver = left?.childForFieldName("expression");
      if (!right || !receiver || (prop !== "CommandText" && prop !== "CommandType")) continue;
      const id = this.variable(receiver, n);
      if (prop === "CommandText") {
        this.assigned.push({ at: n, receiver, text: right });
        if (id !== undefined) push(this.texts, id, n.startIndex);
      } else if (id !== undefined) push(this.types, id, { pos: n.startIndex, stored: isStoredType(right) });
    }
  }

  /** Text of `new SqlCommand("text", conn) { CommandType = .. }` / `new SqlCommand { CommandText = ".." }`. */
  created(n: SyntaxNode, c: CallInfo): SqlText | undefined {
    const f = this.scope.f;
    const init = c.initializer ? f.objectEntries(c.initializer)?.entries : undefined;
    const text = init?.get("CommandText") ?? c.args[0] ?? c.kwargs.find(([k]) => k === "cmdText" || k === "commandText")?.[1];
    if (!text) return undefined;
    const type = init?.get("CommandType");
    const holder = enclosing(n, new Set(["variable_declarator", "assignment_expression", "block", "lambda_expression"]));
    const name = holder?.type === "variable_declarator" ? named(holder)[0] : holder?.type === "assignment_expression" ? (holder.childForFieldName("left") ?? undefined) : undefined;
    const id = name ? this.variable(name, n, holder) : undefined;
    return sqlText(f, text, type ? isStoredType(type) : id !== undefined && this.stored(id, n.startIndex));
  }

  text(a: { at: SyntaxNode; receiver: SyntaxNode; text: SyntaxNode }): SqlText {
    const id = this.variable(a.receiver, a.at);
    return sqlText(this.scope.f, a.text, id !== undefined && this.stored(id, a.at.startIndex));
  }

  /** Declaration of the command variable (`adapter.SelectCommand` belongs to the adapter). */
  private variable(expr: SyntaxNode, at: SyntaxNode, declarator?: SyntaxNode): number | undefined {
    if (declarator?.type === "variable_declarator") return declarator.id;
    let e = this.scope.f.unwrap(expr);
    if (e.type === "member_access_expression" && /^(?:Select|Insert|Update|Delete)Command$/.test(e.childForFieldName("name")?.text ?? "")) e = e.childForFieldName("expression") ?? e;
    const name = e.type === "identifier" ? e.text : e.type === "member_access_expression" && e.childForFieldName("expression")?.type === "this_expression" ? e.childForFieldName("name")?.text : undefined;
    return name ? this.scope.lookup(name, at)?.decl.id : undefined;
  }

  /** The type set after this text and before the next one, else the last type set before it. */
  private stored(id: number, pos: number): boolean {
    const types = this.types.get(id) ?? [];
    const next = Math.min(...(this.texts.get(id) ?? []).filter((p) => p > pos));
    const after = types.filter((t) => t.pos > pos && t.pos < next);
    const before = types.filter((t) => t.pos < pos);
    return (after[after.length - 1] ?? before[before.length - 1])?.stored ?? false;
  }
}

function push<T>(m: Map<number, T[]>, k: number, v: T): void {
  const list = m.get(k);
  if (list) list.push(v);
  else m.set(k, [v]);
}
