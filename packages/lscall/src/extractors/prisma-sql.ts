import { dbId } from "../core/canonical.js";
import type { CallEdge, CallNode, SourceLocation } from "../core/types.js";
import { DrizzleTables, drizzleQueries } from "./drizzle-queries.js";
import type { ExtractContext, ExtractResult, Extractor, Unresolved } from "./types.js";
import { Node, SyntaxKind, locOf, tsFiles, nodesOfKind, specifierOf } from "./ts-shared.js";

/**
 * Table/model definitions, plus the queries of Drizzle (see drizzle-queries.ts), whose tables are objects:
 * - `*.prisma`: `model X {` -> `db:prisma:<x>` (label `X`, or `X (table)` when `@@map("table")`).
 * - `*.sql`: `CREATE TABLE [IF NOT EXISTS] [schema.]name` -> `db:sql:<name>`.
 * - TS: drizzle `pgTable|mysqlTable|sqliteTable("name", ...)`, `pgSchema("s").table("name")` (-> `s.name`) and
 *   `pgTableCreator(fn)` tables, and TypeORM `@Entity("name" | { name } | ())` (file imports `typeorm`) -> `db:sql:<name>`.
 * Definition nodes: kind `table`, layer `data`, owner `ctx.serviceOf(file)`, confidence exact.
 */

const IDENT = String.raw`(?:"[^"]+"|\x60[^\x60]+\x60|\[[^\]]+\]|[A-Za-z_][\w$]*)`;
const CREATE_TABLE = new RegExp(
  String.raw`\bCREATE\s+(?:OR\s+REPLACE\s+)?(?:(?:GLOBAL|LOCAL)\s+)?(?:TEMP(?:ORARY)?\s+)?(?:UNLOGGED\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(${IDENT}(?:\s*\.\s*${IDENT})*)`,
  "gi",
);

/** Replace comments with spaces (newlines kept) so offsets/lines stay valid. */
function blankSqlComments(text: string): string {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "))
    .replace(/--[^\n]*/g, (m) => " ".repeat(m.length));
}

function unquote(id: string): string {
  const t = id.trim();
  if (/^(".*"|`.*`|\[.*\])$/.test(t)) return t.slice(1, -1);
  return t;
}

function lineCol(text: string, offset: number): { line: number; column: number } {
  let line = 1;
  let last = -1;
  for (let i = 0; i < offset; i++) if (text.charCodeAt(i) === 10) {
    line++;
    last = i;
  }
  return { line, column: offset - last };
}

export const prismaSqlExtractor: Extractor = {
  name: "prisma-sql",
  extract(ctx: ExtractContext): ExtractResult {
    const nodes: CallNode[] = [];
    const unresolved: Unresolved[] = [];
    let filesScanned = 0;
    const table = (id: string, label: string, service: string, loc: SourceLocation) =>
      nodes.push({ id, kind: "table", label, service, confidence: "exact", layer: "data", locations: [loc] });

    for (const file of ctx.files) {
      const isPrisma = file.endsWith(".prisma");
      const isSql = /\.sql$/i.test(file);
      if (!isPrisma && !isSql) continue;
      let text: string;
      try {
        text = ctx.readText(file);
      } catch {
        continue;
      }
      filesScanned++;
      const rel = ctx.relPath(file);
      const service = ctx.serviceOf(file);
      if (isPrisma) {
        const lines = text.split(/\r?\n/).map((l) => l.replace(/\/\/.*$/, ""));
        for (let i = 0; i < lines.length; i++) {
          const m = /^(\s*)model\s+([A-Za-z_]\w*)\s*\{/.exec(lines[i]);
          if (!m) {
            if (/^\s*model\b/.test(lines[i])) unresolved.push({ file: rel, line: i + 1, reason: "unparseable prisma model declaration" });
            continue;
          }
          let mapped: string | undefined;
          for (let j = i + 1; j < lines.length && !/^\s*\}/.test(lines[j]); j++) {
            const mm = /@@map\(\s*(?:name\s*:\s*)?"([^"]+)"/.exec(lines[j]);
            if (mm) mapped = mm[1];
          }
          const name = m[2];
          table(dbId("prisma", name), mapped ? `${name} (${mapped})` : name, service, {
            repo: ctx.repo,
            file: rel,
            line: i + 1,
            column: m[1].length + 1,
          });
        }
      } else {
        const clean = blankSqlComments(text);
        for (const m of clean.matchAll(CREATE_TABLE)) {
          const parts = [...m[1].matchAll(new RegExp(IDENT, "g"))].map((x) => x[0]);
          const name = unquote(parts[parts.length - 1] ?? "");
          if (!name) continue;
          const { line, column } = lineCol(clean, m.index);
          table(dbId("sql", name), name, service, { repo: ctx.repo, file: rel, line, column });
        }
      }
    }

    // ---------------------------------------------------------------- TS ORMs
    const tables = new DrizzleTables(ctx);
    for (const sf of tsFiles(ctx)) {
      const imports = sf.getImportDeclarations();
      const drizzle = tables.candidate(sf);
      let typeormEntity: string | undefined;
      for (const imp of imports) {
        const mod = specifierOf(imp);
        if (mod === "typeorm") {
          for (const n of imp.getNamedImports()) if (n.getName() === "Entity") typeormEntity = n.getAliasNode()?.getText() ?? "Entity";
        }
      }
      if (!drizzle && !typeormEntity) continue;
      const file = sf.getFilePath();
      const service = ctx.serviceOf(file);
      const rel = ctx.relPath(file);
      filesScanned++;

      if (drizzle) {
        for (const call of nodesOfKind(sf, SyntaxKind.CallExpression)) {
          const t = tables.declared(call);
          if (!t || t.view) continue;
          if (t.name) table(dbId("sql", t.name), t.name, service, locOf(ctx, call));
          else unresolved.push({ file: rel, line: call.getStartLineNumber(), reason: `${call.getExpression().getText()}() table name is not a string literal` });
        }
      }
      if (typeormEntity) {
        for (const cls of nodesOfKind(sf, SyntaxKind.ClassDeclaration)) {
          const dec = cls.getDecorators().find((d) => d.getName() === typeormEntity);
          if (!dec) continue;
          const a = dec.getArguments()[0];
          // `@Entity("name", { schema })` or `@Entity({ name, schema })`; undefined = absent, null = not a literal
          const opts = dec.getArguments().find((x) => Node.isObjectLiteralExpression(x));
          const option = (key: string): string | null | undefined => {
            const p = opts && Node.isObjectLiteralExpression(opts) ? opts.getProperty(key) : undefined;
            return p && (Node.isPropertyAssignment(p) ? literalText(p.getInitializer()) : null);
          };
          const base = !a ? cls.getName() : Node.isObjectLiteralExpression(a) ? (option("name") === undefined ? cls.getName() : option("name")) : literalText(a);
          const schema = option("schema");
          const name = base && schema !== null ? (schema ? `${schema}.${base}` : base) : undefined;
          if (name) table(dbId("sql", name), name, service, locOf(ctx, dec));
          else unresolved.push({ file: rel, line: dec.getStartLineNumber(), reason: "@Entity table name is not statically resolvable" });
        }
      }
    }

    const queries = drizzleQueries(ctx, tables);
    return { ...finalize([...nodes, ...queries.nodes], queries.edges), filesScanned, unresolved: sortUnresolved([...unresolved, ...queries.unresolved]) };
  },
};

function literalText(n: Node | undefined): string | null {
  return n && (Node.isStringLiteral(n) || Node.isNoSubstitutionTemplateLiteral(n)) ? n.getLiteralText() : null;
}

// ------------------------------------------------------------------ shared finalize (kept local)

const locKey = (l: SourceLocation) => `${l.repo}\u0000${l.file}\u0000${String(l.line).padStart(9, "0")}\u0000${String(l.column).padStart(9, "0")}`;
const CONF = { dynamic: 0, inferred: 1, exact: 2 } as const;

function mergeLocs(a: SourceLocation[], b: SourceLocation[]): SourceLocation[] {
  const m = new Map<string, SourceLocation>();
  for (const l of [...a, ...b]) m.set(locKey(l), l);
  return [...m.entries()].sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0)).map(([, l]) => l);
}

/** Dedupe nodes/edges by id (merging locations, keeping the highest confidence) and sort by id. */
export function finalize(nodes: CallNode[], edges: CallEdge[]): { nodes: CallNode[]; edges: CallEdge[] } {
  const nm = new Map<string, CallNode>();
  for (const n of nodes) {
    const prev = nm.get(n.id);
    if (!prev) nm.set(n.id, { ...n, locations: mergeLocs([], n.locations) });
    else {
      prev.locations = mergeLocs(prev.locations, n.locations);
      if (CONF[n.confidence] > CONF[prev.confidence]) prev.confidence = n.confidence;
      if (prev.service === "unknown" && n.service !== "unknown") prev.service = n.service;
    }
  }
  const em = new Map<string, CallEdge>();
  for (const e of edges) {
    const prev = em.get(e.id);
    if (!prev) em.set(e.id, { ...e, locations: mergeLocs([], e.locations) });
    else {
      prev.locations = mergeLocs(prev.locations, e.locations);
      if (CONF[e.confidence] > CONF[prev.confidence]) prev.confidence = e.confidence;
    }
  }
  const byId = <T extends { id: string }>(x: T, y: T) => (x.id < y.id ? -1 : x.id > y.id ? 1 : 0);
  return { nodes: [...nm.values()].sort(byId), edges: [...em.values()].sort(byId) };
}

export function sortUnresolved(u: Unresolved[]): Unresolved[] {
  return [...u].sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : a.line - b.line || (a.reason < b.reason ? -1 : a.reason > b.reason ? 1 : 0)));
}
