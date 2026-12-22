import { KNOWN_CONNECTIONS } from "./dotnet-sql.js";

/**
 * Database connections handed out by project classes: `_factory.Create()`, `_context.CreateConnection()`,
 * `_db.Connection`, an inherited `Conn` property. Read from the source text of every file: members of a class or
 * interface whose declared type is a connection type, also inside `Task<..>`.
 *
 * A member declared as `IDbConnection` / `DbConnection` takes the concrete type when its class, or every class
 * implementing its interface, constructs a single connection type.
 */

const TYPE = `(?:[A-Za-z_][\\w.]*\\.)?(?:${[...KNOWN_CONNECTIONS].join("|")})`;
const SCAN = new RegExp(
  `\\b(?:class|struct|record|interface)\\s+(\\w+)(?:<[^>{]*>)?(?:\\s*\\([^){]*\\))?(?:\\s*:\\s*([^{;]+))?` +
    `|\\bnew\\s+(${TYPE})\\s*\\(` +
    `|(?<!\\bnew\\s+)\\b(?:(?:Task|ValueTask)\\s*<\\s*)?(${TYPE})\\??\\s*>?\\s+(\\w+)\\s*(?:\\(|=>|\\{)`,
  "g",
);
const HINT = new RegExp(`\\b(?:${[...KNOWN_CONNECTIONS].join("|")})\\b`);
const ABSTRACT = /^(?:IDbConnection|DbConnection)$/;
const simple = (t: string) => t.slice(t.lastIndexOf(".") + 1);

interface ClassConnections {
  bases: Set<string>;
  /** Member -> declared connection types. */
  members: Map<string, Set<string>>;
  /** Connection types constructed in the class. */
  made: Set<string>;
}

export class ConnectionIndex {
  private readonly classes = new Map<string, ClassConnections>();
  private readonly names = new Set<string>();

  /** Collect one source file. */
  collect(source: string): void {
    const hint = HINT.test(source);
    if (!hint && !/\b(?:class|record|interface)\s+\w+[^{;]*:/.test(source)) return;
    const text = source.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/^\s*\/\/.*$/gm, "");
    let cur: ClassConnections | undefined;
    for (const m of text.matchAll(SCAN)) {
      if (m[1]) {
        cur = this.classes.get(m[1]) ?? { bases: new Set(), members: new Map(), made: new Set() };
        this.classes.set(m[1], cur);
        for (const b of (m[2] ?? "").replace(/<[^<>]*>/g, "").replace(/\bwhere\b[\s\S]*$/, "").split(",")) {
          const name = simple(b.replace(/\([\s\S]*$/, "").trim());
          if (/^\w+$/.test(name)) cur.bases.add(name);
        }
      } else if (m[3]) cur?.made.add(m[3]);
      else if (m[5] && cur) {
        cur.members.set(m[5], (cur.members.get(m[5]) ?? new Set()).add(m[4]));
        this.names.add(m[5]);
      }
    }
  }

  /** Cheap test before resolving a receiver. */
  mentions(member: string): boolean {
    return this.names.has(member);
  }

  /** Connection type of `<cls>.<member>`, own or inherited; undefined when it is none or ambiguous. */
  typeOf(cls: string, member: string, seen = new Set<string>()): string | undefined {
    if (seen.has(cls)) return undefined;
    seen.add(cls);
    const c = this.classes.get(cls);
    if (!c) return undefined;
    const types = c.members.get(member);
    if (!types) {
      for (const b of c.bases) {
        const t = this.typeOf(b, member, seen);
        if (t) return t;
      }
      return undefined;
    }
    if (types.size !== 1) return undefined;
    const [type] = types;
    if (!ABSTRACT.test(simple(type))) return type;
    const makers = c.made.size ? [c] : [...this.classes.values()].filter((x) => x.bases.has(cls));
    const made = new Set(makers.flatMap((x) => [...x.made]));
    return made.size === 1 && makers.every((x) => x.made.size) ? [...made][0] : type;
  }
}
