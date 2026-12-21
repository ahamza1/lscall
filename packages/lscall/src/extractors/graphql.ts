import { edgeId, graphqlId } from "../core/canonical.js";
import type { CallEdge, CallNode, SourceLocation } from "../core/types.js";
import type { ExtractContext, ExtractResult, Extractor, Unresolved } from "./types.js";
import { Node, SyntaxKind, locOf, serviceNode, tsFiles } from "./ts-shared.js";
import { finalize, sortUnresolved } from "./prisma-sql.js";

/**
 * GraphQL extractor (hand-rolled lexer + tolerant parser).
 * - SDL (`.graphql`/`.gql`): each field of the root types (`type`/`extend type` Query|Mutation|
 *   Subscription, honoring `schema { query: RootQuery }` renames per service) becomes a
 *   `graphql:<Type>.<field>` node (kind graphql_op, owner serviceOf(file)) plus the route-style edge
 *   `graphql:... --http_call--> service:<owner>`.
 * - SDL inside gql`…` templates in TS/JS (Apollo `typeDefs`) is treated like an SDL file.
 * - Client operations (executable definitions in .graphql/.gql files and gql`…`/graphql`…` tagged
 *   templates in TS/JS): edge `service:<file service> --http_call--> graphql:<Type>.<rootField>` per
 *   root selection (aliases resolved, `__typename` skipped, same-document fragments/inline fragments
 *   expanded), op node with service "unknown" and no locations. Edge located at the operation.
 */

type TokKind = "name" | "punct" | "string" | "number";
interface Tok {
  k: TokKind;
  v: string;
  line: number;
  col: number;
}

/** Tokenize GraphQL source. Never throws: unknown characters are skipped. */
export function lexGraphql(src: string): Tok[] {
  const out: Tok[] = [];
  let i = 0;
  let line = 1;
  let lineStart = 0;
  const n = src.length;
  const push = (k: TokKind, v: string, at: number, l = line, ls = lineStart) => out.push({ k, v, line: l, col: at - ls + 1 });
  while (i < n) {
    const c = src[i];
    if (c === "\n") {
      line++;
      i++;
      lineStart = i;
      continue;
    }
    if (c === " " || c === "\t" || c === "\r" || c === "," || c === "\ufeff") {
      i++;
      continue;
    }
    if (c === "#") {
      while (i < n && src[i] !== "\n") i++;
      continue;
    }
    if (c === '"') {
      const at = i;
      const l0 = line;
      const ls0 = lineStart;
      if (src.startsWith('"""', i)) {
        i += 3;
        while (i < n && !src.startsWith('"""', i)) {
          if (src.startsWith('\\"""', i)) i += 4;
          else {
            if (src[i] === "\n") {
              line++;
              lineStart = i + 1;
            }
            i++;
          }
        }
        i = Math.min(n, i + 3);
      } else {
        i++;
        while (i < n && src[i] !== '"' && src[i] !== "\n") i += src[i] === "\\" ? 2 : 1;
        if (src[i] === '"') i++;
      }
      push("string", src.slice(at, i), at, l0, ls0);
      continue;
    }
    if (/[A-Za-z_]/.test(c)) {
      const at = i;
      while (i < n && /\w/.test(src[i])) i++;
      push("name", src.slice(at, i), at);
      continue;
    }
    if (/[-0-9]/.test(c)) {
      const at = i;
      i++;
      while (i < n && /[\w.+-]/.test(src[i])) i++;
      push("number", src.slice(at, i), at);
      continue;
    }
    if (src.startsWith("...", i)) {
      push("punct", "...", i);
      i += 3;
      continue;
    }
    if ("!$&()/:=@[]{}|".includes(c)) push("punct", c, i);
    i++;
  }
  return out;
}

const CANON = ["Query", "Mutation", "Subscription"] as const;
type Canon = (typeof CANON)[number];
const OP_TYPE: Record<string, Canon> = { query: "Query", mutation: "Mutation", subscription: "Subscription" };
const DEF_KW = new Set(["type", "extend", "schema", "interface", "union", "enum", "input", "scalar", "directive", "query", "mutation", "subscription", "fragment"]);
const NO_STOP_BEFORE = new Set(["|", "=", "&", "@", ":", "on", "implements", "!", "$"]);

interface RootField {
  type: string; // declared type name (before rename mapping)
  field: string;
  tok: Tok;
}
interface Operation {
  type: Canon;
  tok: Tok;
  fields: string[];
}
interface Parsed {
  schemaRoots: Partial<Record<Canon, string>> | null;
  typeFields: RootField[]; // fields of every object type/extension (filtered to roots later)
  ops: Operation[];
  errors: { line: number; reason: string }[];
}

class Parser {
  i = 0;
  readonly fragments = new Map<string, { start: number }>();
  readonly out: Parsed = { schemaRoots: null, typeFields: [], ops: [], errors: [] };
  constructor(readonly t: Tok[]) {}

  peek(o = 0): Tok | undefined {
    return this.t[this.i + o];
  }
  is(v: string, o = 0): boolean {
    const x = this.t[this.i + o];
    return !!x && x.v === v && (x.k === "punct" || x.k === "name");
  }
  /** Skip a balanced group starting at the current open token; returns index after the close. */
  skipGroup(from = this.i): number {
    const open = this.t[from]?.v;
    const close = open === "(" ? ")" : open === "[" ? "]" : "}";
    let depth = 0;
    let j = from;
    for (; j < this.t.length; j++) {
      const x = this.t[j];
      if (x.k !== "punct") continue;
      if (x.v === open) depth++;
      else if (x.v === close && --depth === 0) return j + 1;
    }
    return j;
  }
  skipDirectives(): void {
    while (this.is("@") && this.peek(1)?.k === "name") {
      this.i += 2;
      if (this.is("(")) this.i = this.skipGroup();
    }
  }
  err(tok: Tok | undefined, reason: string) {
    this.out.errors.push({ line: tok?.line ?? 1, reason });
  }

  parse(): Parsed {
    // index fragments first so operations can expand spreads defined later in the document
    for (let j = 0; j + 1 < this.t.length; j++) {
      if (this.t[j].k === "name" && this.t[j].v === "fragment" && this.t[j + 1].k === "name" && (j === 0 || !NO_STOP_BEFORE.has(this.t[j - 1].v))) {
        for (let k = j + 2; k < this.t.length; k++) if (this.t[k].v === "{" && this.t[k].k === "punct") {
          this.fragments.set(this.t[j + 1].v, { start: k });
          break;
        }
      }
    }
    while (this.i < this.t.length) {
      const before = this.i;
      try {
        this.definition();
      } catch (e) {
        this.err(this.peek(), e instanceof Error ? e.message : "parse error");
        this.recover();
      }
      if (this.i === before) this.i++;
    }
    return this.out;
  }

  /** Advance to the next token that plausibly starts a top-level definition. */
  recover(): void {
    let depth = 0;
    while (this.i < this.t.length) {
      const x = this.t[this.i];
      if (x.k === "punct" && (x.v === "{" || x.v === "(" || x.v === "[")) depth++;
      else if (x.k === "punct" && (x.v === "}" || x.v === ")" || x.v === "]")) depth = Math.max(0, depth - 1);
      else if (depth === 0 && x.k === "name" && DEF_KW.has(x.v)) return;
      this.i++;
    }
  }

  definition(): void {
    const x = this.peek()!;
    if (x.k === "string") {
      this.i++; // description
      return;
    }
    if (x.k === "punct" && x.v === "{") {
      this.operation("Query", x);
      return;
    }
    if (x.k !== "name") {
      this.err(x, `unexpected token '${x.v}'`);
      this.i++;
      this.recover();
      return;
    }
    if (OP_TYPE[x.v]) {
      this.i++;
      if (this.peek()?.k === "name") this.i++;
      if (this.is("(")) this.i = this.skipGroup();
      this.skipDirectives();
      if (!this.is("{")) throw new Error(`expected selection set after ${x.v}`);
      this.operation(OP_TYPE[x.v], x);
      return;
    }
    let extend = false;
    if (x.v === "extend") {
      extend = true;
      this.i++;
    }
    const kw = this.peek();
    if (kw?.v === "schema") {
      this.i++;
      this.skipDirectives();
      if (this.is("{")) this.schemaBlock(extend);
      return;
    }
    if (kw?.v === "type") {
      this.i++;
      this.objectType();
      return;
    }
    this.skipDefinition();
  }

  schemaBlock(extend: boolean): void {
    const end = this.skipGroup();
    const roots = extend && this.out.schemaRoots ? this.out.schemaRoots : (this.out.schemaRoots ??= {});
    for (let j = this.i + 1; j + 2 < end; j++) {
      const op = this.t[j];
      if (op.k === "name" && OP_TYPE[op.v] && this.t[j + 1].v === ":" && this.t[j + 2].k === "name") roots[OP_TYPE[op.v]] = this.t[j + 2].v;
    }
    this.i = end;
  }

  objectType(): void {
    const nameTok = this.peek();
    if (nameTok?.k !== "name") throw new Error("expected type name");
    this.i++;
    // implements A & B, directives
    while (this.i < this.t.length && !this.is("{")) {
      const x = this.peek()!;
      if (x.k === "name" && DEF_KW.has(x.v) && !NO_STOP_BEFORE.has(this.t[this.i - 1].v)) return; // type without fields
      if (this.is("(")) this.i = this.skipGroup();
      else this.i++;
    }
    if (!this.is("{")) return;
    const end = this.skipGroup();
    this.i++;
    while (this.i < end - 1) {
      const f = this.peek()!;
      if (f.k === "string") {
        this.i++;
        continue;
      }
      if (f.k !== "name") throw new Error(`unexpected '${f.v}' in fields of ${nameTok.v}`);
      this.i++;
      if (this.is("(")) this.i = this.skipGroup();
      if (!this.is(":")) throw new Error(`expected ':' after field ${nameTok.v}.${f.v}`);
      this.i++;
      // type reference: [ ... ]! or Name!
      if (this.is("[")) this.i = this.skipGroup();
      else if (this.peek()?.k === "name") this.i++;
      else throw new Error(`expected type for field ${nameTok.v}.${f.v}`);
      if (this.is("!")) this.i++;
      this.skipDirectives();
      this.out.typeFields.push({ type: nameTok.v, field: f.v, tok: f });
    }
    this.i = end;
  }

  skipDefinition(): void {
    this.i++; // keyword
    while (this.i < this.t.length) {
      const x = this.peek()!;
      if (x.k === "punct" && (x.v === "(" || x.v === "[")) {
        this.i = this.skipGroup();
        continue;
      }
      if (x.k === "punct" && x.v === "{") {
        this.i = this.skipGroup();
        return;
      }
      if (x.k === "name" && DEF_KW.has(x.v) && !NO_STOP_BEFORE.has(this.t[this.i - 1].v)) return;
      this.i++;
    }
  }

  operation(type: Canon, tok: Tok): void {
    const fields = new Set<string>();
    this.selection(this.i, fields, new Set());
    this.i = this.skipGroup();
    this.out.ops.push({ type, tok, fields: [...fields].sort() });
  }

  /** Collect root field names of the selection set opening at index `open`. */
  selection(open: number, fields: Set<string>, seenFrags: Set<string>): void {
    const end = this.skipGroup(open);
    let j = open + 1;
    const t = this.t;
    const skipDirs = () => {
      while (t[j]?.v === "@" && t[j + 1]?.k === "name") {
        j += 2;
        if (t[j]?.v === "(") j = this.skipGroup(j);
      }
    };
    while (j < end - 1) {
      const x = t[j];
      if (x.k === "punct" && x.v === "...") {
        j++;
        if (t[j]?.k === "name" && t[j].v !== "on") {
          const frag = t[j].v;
          j++;
          skipDirs();
          const def = this.fragments.get(frag);
          if (def && !seenFrags.has(frag)) {
            seenFrags.add(frag);
            this.selection(def.start, fields, seenFrags);
          }
          continue;
        }
        if (t[j]?.v === "on") j += 2;
        skipDirs();
        if (t[j]?.v === "{") {
          this.selection(j, fields, seenFrags);
          j = this.skipGroup(j);
        }
        continue;
      }
      if (x.k !== "name") throw new Error(`unexpected '${x.v}' in selection set`);
      let name = x.v;
      j++;
      if (t[j]?.v === ":" && t[j + 1]?.k === "name") {
        name = t[j + 1].v;
        j += 2;
      }
      if (t[j]?.v === "(") j = this.skipGroup(j);
      skipDirs();
      if (t[j]?.v === "{") j = this.skipGroup(j);
      if (name !== "__typename") fields.add(name);
    }
  }
}

export function parseGraphql(src: string): Parsed {
  return new Parser(lexGraphql(src)).parse();
}

const GQL_FILE = /\.(graphql|gql|graphqls)$/i;
const TAGS = new Set(["gql", "graphql"]);

export const graphqlExtractor: Extractor = {
  name: "graphql",
  extract(ctx: ExtractContext): ExtractResult {
    const nodes: CallNode[] = [];
    const edges: CallEdge[] = [];
    const unresolved: Unresolved[] = [];
    let filesScanned = 0;

    const addClientOps = (ops: Operation[], service: string, at: (t: Tok) => SourceLocation) => {
      for (const op of ops) {
        const loc = at(op.tok);
        if (op.fields.length) nodes.push({ ...serviceNode(service, loc), layer: "domain" });
        for (const f of op.fields) {
          const target = graphqlId(op.type, f);
          nodes.push({ id: target, kind: "graphql_op", label: `${op.type}.${f}`, service: "unknown", confidence: "exact", layer: "domain", locations: [] });
          const source = `service:${service}`;
          edges.push({ id: edgeId(source, "http_call", target), source, target, kind: "http_call", confidence: "exact", layer: "domain", locations: [loc] });
        }
      }
    };

    // ---------------------------------------------------------------- .graphql files (two passes)
    const parsedFiles: { file: string; rel: string; service: string; p: Parsed }[] = [];
    for (const file of ctx.files) {
      if (!GQL_FILE.test(file)) continue;
      let text: string;
      try {
        text = ctx.readText(file);
      } catch {
        continue;
      }
      filesScanned++;
      const rel = ctx.relPath(file);
      const p = parseGraphql(text);
      for (const e of p.errors) unresolved.push({ file: rel, line: e.line, reason: `GraphQL parse error: ${e.reason}` });
      parsedFiles.push({ file, rel, service: ctx.serviceOf(file), p });
    }
    // root type names per service (schema definitions may live in another file of the service)
    const rootsBySvc = new Map<string, Partial<Record<Canon, string>>>();
    for (const pf of parsedFiles) {
      if (!pf.p.schemaRoots) continue;
      rootsBySvc.set(pf.service, { ...rootsBySvc.get(pf.service), ...pf.p.schemaRoots });
    }
    const addSdl = (p: Parsed, service: string, declared: Partial<Record<Canon, string>> | undefined, at: (t: Tok) => SourceLocation) => {
      const canonOf = new Map<string, Canon>();
      for (const c of CANON) {
        const name = declared ? declared[c] : c;
        if (name) canonOf.set(name, c);
      }
      const owner = `service:${service}`;
      for (const f of p.typeFields) {
        const canon = canonOf.get(f.type);
        if (!canon) continue;
        const id = graphqlId(canon, f.field);
        const loc = at(f.tok);
        nodes.push({ id, kind: "graphql_op", label: `${canon}.${f.field}`, service, confidence: "exact", layer: "domain", locations: [loc] });
        nodes.push({ ...serviceNode(service, loc), layer: "domain" });
        edges.push({ id: edgeId(id, "http_call", owner), source: id, target: owner, kind: "http_call", confidence: "exact", layer: "domain", locations: [loc] });
      }
    };
    for (const { rel, service, p } of parsedFiles) {
      const at = (t: Tok): SourceLocation => ({ repo: ctx.repo, file: rel, line: t.line, column: t.col });
      addSdl(p, service, rootsBySvc.get(service), at);
      addClientOps(p.ops, service, at);
    }

    // ---------------------------------------------------------------- TS/JS tagged templates
    for (const sf of tsFiles(ctx)) {
      const tpls: Node[] = [];
      for (const tt of sf.getDescendantsOfKind(SyntaxKind.TaggedTemplateExpression)) {
        const tag = tt.getTag();
        const name = Node.isIdentifier(tag) ? tag.getText() : Node.isPropertyAccessExpression(tag) ? tag.getName() : "";
        if (TAGS.has(name)) tpls.push(tt.getTemplate());
      }
      for (const call of sf.getDescendantsOfKind(SyntaxKind.CallExpression)) {
        const callee = call.getExpression();
        const a = call.getArguments()[0];
        if (Node.isIdentifier(callee) && TAGS.has(callee.getText()) && a && (Node.isNoSubstitutionTemplateLiteral(a) || Node.isTemplateExpression(a))) tpls.push(a);
      }
      if (!tpls.length) continue;
      filesScanned++;
      const file = sf.getFilePath();
      const service = ctx.serviceOf(file);
      const rel = ctx.relPath(file);
      for (const tpl of tpls) {
        const start = tpl.getStart();
        let raw = tpl.getText();
        if (Node.isTemplateExpression(tpl)) {
          // blank `${...}` substitutions (fragment interpolations) keeping offsets/newlines
          const chars = raw.split("");
          for (const span of tpl.getTemplateSpans()) {
            const from = span.getExpression().getPos() - 2 - start;
            const to = span.getLiteral().getStart() + 1 - start;
            for (let k = Math.max(0, from); k < Math.min(chars.length, to); k++) if (chars[k] !== "\n") chars[k] = " ";
          }
          raw = chars.join("");
        }
        raw = " " + raw.slice(1, -1) + " "; // drop backticks, keep columns
        const base = locOf(ctx, tpl);
        const p = parseGraphql(raw);
        for (const e of p.errors) unresolved.push({ file: rel, line: base.line + e.line - 1, reason: `GraphQL parse error: ${e.reason}` });
        const at = (t: Tok): SourceLocation => ({
          repo: ctx.repo,
          file: rel,
          line: base.line + t.line - 1,
          column: t.line === 1 ? base.column + t.col - 1 : t.col,
        });
        // server-side SDL in a template (e.g. Apollo `typeDefs = gql\`type Query {...}\``)
        addSdl(p, service, p.schemaRoots ?? rootsBySvc.get(service), at);
        addClientOps(p.ops, service, at);
      }
    }

    return { ...finalize(nodes, edges), filesScanned, unresolved: sortUnresolved(unresolved) };
  },
};
