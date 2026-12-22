import { basename } from "node:path";
import type { Resolved } from "../ts-shared.js";
import type { ExtractContext } from "../types.js";
import { SitterFile, treeSitter, type SitterHooks, type SyntaxNode, type SyntaxTree } from "./sitter.js";
import type { ArgView } from "./types.js";
import { resolveVariable } from "./ruby-rust-values.js";

/**
 * Scan-wide helpers for the Ruby extractor: files of the scan parsed on demand (routes and constants live in other
 * files than their users) and the value rules generic resolution does not have.
 *
 * The grammar is an optional pack, so nothing here loads it at import time: the language comes from a tree the
 * registry has parsed.
 */

const TS = await treeSitter();
const parser = new TS.Parser();

export const lit = (text: string): Resolved => ({ text, notes: [], problems: [], evidence: [] });
/** Path join of two resolved strings. */
export function concat(a: Resolved, b: Resolved): Resolved {
  let text = a.text + b.text;
  if (a.text && b.text && !a.text.endsWith("/") && !b.text.startsWith("/") && !b.text.startsWith("?")) text = `${a.text}/${b.text}`;
  return { text, notes: [...a.notes, ...b.notes], problems: [...a.problems, ...b.problems], evidence: [...(a.evidence ?? []), ...(b.evidence ?? [])] };
}

const caches = new WeakMap<ExtractContext, RubyProject>();

export class RubyProject {
  private readonly parsed = new Map<string, SitterFile | null>();
  /** `Topics::ORDERS` -> files assigning it. */
  private consts?: Map<string, Set<string>>;

  static of(ctx: ExtractContext, tree: SyntaxTree): RubyProject {
    let p = caches.get(ctx);
    if (!p) caches.set(ctx, (p = new RubyProject(ctx, tree)));
    return p;
  }

  private constructor(
    readonly ctx: ExtractContext,
    private readonly tree: SyntaxTree,
  ) {}

  /** `.rb` files and `config.ru`. */
  get files(): string[] {
    return this.ctx.files.filter((f) => f.endsWith(".rb") || basename(f) === "config.ru");
  }

  text(abs: string): string {
    try {
      return this.ctx.readText(abs);
    } catch {
      return "";
    }
  }

  file(abs: string): SitterFile | undefined {
    let f = this.parsed.get(abs);
    if (f === undefined) {
      const source = this.text(abs);
      parser.setLanguage(this.tree.language);
      const tree = source ? parser.parse(source) : null;
      f = tree ? new SitterFile(this.ctx, abs, this.ctx.relPath(abs), source, "rb", tree, rubyHooks) : null;
      this.parsed.set(abs, f);
    }
    return f ?? undefined;
  }

  /** Initializer of `Mod::CONST` when exactly one file of the scan assigns it. */
  constant(path: string): { file: SitterFile; node: SyntaxNode } | undefined {
    if (!this.consts) {
      this.consts = new Map();
      for (const abs of this.files) {
        const open: { indent: number; name: string }[] = [];
        for (const m of this.text(abs).matchAll(/^([ \t]*)(?:(?:class|module)[ \t]+([A-Z][\w:]*)|([A-Z][A-Z0-9_]*)[ \t]*=(?![=~>]))/gm)) {
          while (open.length && open[open.length - 1].indent >= m[1].length) open.pop();
          if (m[2]) open.push({ indent: m[1].length, name: m[2] });
          else if (open.length) {
            const k = `${open[open.length - 1].name.split("::").pop()}::${m[3]}`;
            const set = this.consts.get(k) ?? new Set();
            this.consts.set(k, set.add(abs));
          }
        }
      }
    }
    const [owner, name] = path.split("::").slice(-2);
    const at = this.consts.get(`${owner}::${name}`);
    if (at?.size !== 1) return undefined;
    const file = this.file([...at][0]);
    const hits = (file?.nodesOfType("assignment") ?? []).filter((n) => n.childForFieldName("left")?.text === name && lexicalScope(n).pop() === owner);
    const node = hits.length === 1 ? hits[0].childForFieldName("right") : undefined;
    return file && node ? { file, node } : undefined;
  }
}

/** Names of the modules and classes around a node, outermost first, one entry per `::` segment. */
export function lexicalScope(n: SyntaxNode): string[] {
  const out: string[] = [];
  for (let p = n.parent; p; p = p.parent) if (p.type === "class" || p.type === "module") out.unshift(...(p.childForFieldName("name")?.text ?? "").replace(/^::/, "").split("::"));
  return out;
}

const heredocs = new WeakMap<SitterFile, Map<number, SyntaxNode>>();

/** `<<~SQL` ... `SQL`: the body is a separate node, bodies follow their openings in order. */
function heredocBody(f: SitterFile, begin: SyntaxNode): SyntaxNode | undefined {
  let m = heredocs.get(f);
  if (!m) {
    heredocs.set(f, (m = new Map()));
    const all = f.nodesOfType(["heredoc_beginning", "heredoc_body"]);
    const bodies = all.filter((n) => n.type === "heredoc_body");
    for (const [i, n] of all.filter((x) => x.type === "heredoc_beginning").entries()) if (bodies[i]) m.set(n.id, bodies[i]);
  }
  return m.get(begin.id);
}

export const rubyHooks: SitterHooks = {
  resolve(f, node, depth) {
    const n = f.unwrap(node);
    if (depth > 6) return undefined;
    const known = resolveVariable(f, n, depth);
    if (known) return known;
    // a local of another method is not this one
    if (n.type === "identifier") return { text: "${" + n.text + "}", notes: [], problems: [`identifier ${n.text} is not a resolvable const`], evidence: [] };
    if (n.type === "heredoc_beginning") {
      const body = heredocBody(f, n);
      if (!body) return undefined;
      const out = lit("");
      for (let i = 0; i < body.namedChildCount; i++) {
        const c = body.namedChild(i)!;
        if (c.type === "heredoc_content") out.text += c.text;
        else if (c.type === "interpolation" && c.namedChild(0)) {
          const r = f.resolve(c.namedChild(0)!, depth + 1);
          out.text += r.text;
          out.notes.push(...r.notes);
          out.problems.push(...r.problems);
          out.evidence!.push(...(r.evidence ?? []));
        }
      }
      return out;
    }
    if (n.type === "call") {
      const recv = n.childForFieldName("receiver");
      if (recv && !n.childForFieldName("arguments") && /^(?:squish|strip_heredoc|chomp|to_sym|presence)$/.test(n.childForFieldName("method")?.text ?? "")) return f.resolve(recv, depth + 1);
      return undefined;
    }
    if (n.type === "scope_resolution") {
      const path = n.text.replace(/^::/, "");
      if (!/::[A-Z][A-Z0-9_]*$/.test(path)) return undefined;
      const c = caches.get(f.ctx)?.constant(path);
      if (!c || c.file.abs === f.abs) return undefined;
      const r = c.file.resolve(c.node, depth + 1);
      return { ...r, notes: [`const ${path.slice(0, 60)}`, ...r.notes] };
    }
    return undefined;
  },
};

/** ArgView over a value that was already resolved, keeping its unknown parts. */
export class ResolvedView implements ArgView {
  constructor(
    readonly text: string,
    private readonly value: Resolved,
  ) {}
  get bareText(): string {
    return this.text;
  }
  isStringLike(): boolean {
    return true;
  }
  resolveString(): Resolved {
    return this.value;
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

/** ArgView over a computed string (convention-derived table names). `note` makes it inferred. */
export class LiteralView implements ArgView {
  constructor(
    private readonly value: string,
    private readonly note?: string,
    private readonly problem?: string,
  ) {}
  get text(): string {
    return JSON.stringify(this.value);
  }
  get bareText(): string {
    return this.text;
  }
  isStringLike(): boolean {
    return true;
  }
  resolveString(): Resolved {
    return { text: this.problem ? "${param}" : this.value, notes: this.note ? [this.note] : [], problems: this.problem ? [this.problem] : [], evidence: [] };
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
