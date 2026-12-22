import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import type { Language as TsLanguage, Node as TsNode, Parser as TsParser, Tree } from "web-tree-sitter";
import type { SourceLocation } from "../../core/types.js";
import { applyConfigHit, type Resolved } from "../ts-shared.js";
import type { ExtractContext } from "../types.js";
import type { LanguageId } from "./ids.js";
import type { ArgView, LangBindingFact, LangCallFact } from "./types.js";

/**
 * Shared tree-sitter helpers for the Phase 3 language extractors (python/go/jvm/dotnet).
 *
 * The language extractors only write grammar-specific *framework* walking; everything generic lives
 * here and is driven by the file's LanguageId:
 *   - grammar loading (`web-tree-sitter` + `tree-sitter-wasms`, lazy, once per process)
 *   - `SitterFile`: per-file helper bound to (ctx, abs, rel, source, language, tree):
 *       loc(node)          tree-sitter node -> SourceLocation (1-based line; 1-based column in UTF-16
 *                          code units, which is what ts-morph reports, so columns agree across languages)
 *       view(node)         ArgView over a node (for LangCallFact.args etc.)
 *       resolve(node)      Phase 2 `Resolved` semantics (literals, f-strings / templates / interpolated
 *                          strings -> `${x}` placeholders, `+` concatenation, `or` / `?:` / `??`
 *                          fallbacks, Sprintf / String.format / str.format / `%` formatting, same-file
 *                          constants, env reads through ctx.config exactly like TS `process.env.X`)
 *       stringLiteral(n)   decoded plain literal (no interpolation), else undefined
 *       call(node)         generic call decomposition (callee chain, positional args, keyword args)
 *       chain(node)        member chain `a.b().c` -> { root: "a", path: ["b","c"] } (through calls)
 *       envRead(node)      `os.getenv("X")`, `os.environ["X"]`, `os.Getenv`, `System.getenv`,
 *                          `Environment.GetEnvironmentVariable` -> { name, dflt? }
 *       constNode(name)    same-file single-assignment constant initializer
 *       walk(cb)           named nodes in document order
 *   - `collectCallFacts(file, lookup)` builds LangCallFact[] for every call-like node whose callee
 *     chain is rooted at a binding returned by `lookup` (the extractor owns import/binding semantics).
 *
 * Grammar node types handled (tree-sitter-wasms 0.1.13):
 *   py: call / attribute / subscript / string (+ concatenated_string, interpolation) / keyword_argument
 *   go: call_expression / selector_expression / interpreted_string_literal / raw_string_literal / composite_literal
 *   java: method_invocation / object_creation_expression / field_access / string_literal (text blocks)
 *   kotlin: call_expression (+ call_suffix/value_arguments) / navigation_expression / string_literal
 *   cs: invocation_expression / object_creation_expression / member_access_expression /
 *       string_literal / verbatim_string_literal / interpolated_string_expression
 *   rb: call (receiver/method/arguments; `pair` args -> kwargs; `X.new` -> isNew) / scope_resolution /
 *       string / chained_string / simple_symbol / delimited_symbol / hash / element_reference (ENV["X"])
 *
 * `SitterHooks.resolve` lets an extractor add grammar/framework-specific resolution (tried first).
 */

export type SyntaxNode = TsNode;
export type SyntaxTree = Tree;

// ------------------------------------------------------------------ grammar loading

type WebTreeSitter = typeof import("web-tree-sitter");
let modP: Promise<WebTreeSitter> | undefined;
const grammarCache = new Map<string, Promise<TsLanguage>>();
const req = createRequire(import.meta.url);

/** Initialise web-tree-sitter once per process (only called when a non-TS file needs parsing). */
export function treeSitter(): Promise<WebTreeSitter> {
  modP ??= (async () => {
    const mod = (await import("web-tree-sitter")) as WebTreeSitter;
    await mod.Parser.init();
    return mod;
  })();
  return modP;
}

interface GrammarEntry {
  where: "core" | "pack";
  package?: string;
  version?: string;
}
let manifest: Record<string, GrammarEntry> | undefined;
/** `grammars.json` sits at the package root: dist/extractors/languages -> ../../../ (same depth from src/). */
const PKG_ROOT = new URL("../../../", import.meta.url);

/** Thrown when a grammar's optional pack (e.g. `@lscall/grammar-kotlin`) is not installed. */
export class GrammarMissingError extends Error {
  constructor(
    readonly grammar: string,
    readonly pack: string,
  ) {
    super(`grammar "${grammar}" is not installed: run \`npm install ${pack}\` next to lscall (or \`npx -y -p lscall -p ${pack} lscall ...\`)`);
    this.name = "GrammarMissingError";
  }
}

function grammarFile(grammar: string): string {
  manifest ??= (JSON.parse(readFileSync(fileURLToPath(new URL("grammars.json", PKG_ROOT)), "utf8")) as { grammars: Record<string, GrammarEntry> }).grammars;
  const g = manifest[grammar];
  if (!g) throw new Error(`unknown grammar "${grammar}" (not listed in grammars.json)`);
  if (g.where === "core") return fileURLToPath(new URL(`grammars/tree-sitter-${grammar}.wasm`, PKG_ROOT));
  try {
    return req.resolve(`${g.package}/grammar.wasm`);
  } catch {
    throw new GrammarMissingError(grammar, g.package!);
  }
}

/** Load a grammar by name ("python", "go", "java", "rust" ship in core; "kotlin", "c_sharp", "ruby" come from packs). Cached. */
export function loadGrammar(grammar: string): Promise<TsLanguage> {
  let p = grammarCache.get(grammar);
  if (!p) {
    p = (async () => {
      const file = grammarFile(grammar);
      return (await treeSitter()).Language.load(file);
    })();
    grammarCache.set(grammar, p);
  }
  return p;
}

/** A parser for `grammar`. Parsing is deterministic. */
export async function createParser(grammar: string): Promise<TsParser> {
  const m = await treeSitter();
  const p = new m.Parser();
  p.setLanguage(await loadGrammar(grammar));
  return p;
}

// ------------------------------------------------------------------ literal decoding

const SIMPLE_ESC: Record<string, string> = { n: "\n", t: "\t", r: "\r", b: "\b", f: "\f", v: "\v", "0": "\0", a: "\x07", "\\": "\\", "'": "'", '"': '"', "`": "`", $: "$", "?": "?" };

/** Decode C-style escapes (`\n`, `\xHH`, `\uHHHH`, `\UHHHHHHHH`); unknown escapes are kept verbatim. */
export function decodeEscapes(s: string): string {
  if (!s.includes("\\")) return s;
  return s.replace(/\\(x[0-9A-Fa-f]{2}|u\{[0-9A-Fa-f]+\}|u[0-9A-Fa-f]{4}|U[0-9A-Fa-f]{8}|[\s\S])/g, (m, e: string) => {
    if (e[0] === "x" && e.length === 3) return String.fromCharCode(parseInt(e.slice(1), 16));
    if (e[0] === "u" && e[1] === "{") return String.fromCodePoint(parseInt(e.slice(2, -1), 16));
    if ((e[0] === "u" && e.length === 5) || (e[0] === "U" && e.length === 9)) return String.fromCodePoint(parseInt(e.slice(1), 16));
    if (e === "\n") return ""; // line continuation
    return SIMPLE_ESC[e] ?? m;
  });
}

function dedentTextBlock(body: string): string {
  // Java text block: drop the first line break, strip common indentation.
  const lines = body.replace(/^[ \t]*\r?\n/, "").split(/\r?\n/);
  const ind = Math.min(...lines.filter((l) => l.trim()).map((l) => /^[ \t]*/.exec(l)![0].length), Infinity);
  return lines.map((l) => l.slice(Number.isFinite(ind) ? ind : 0)).join("\n");
}

type Part = string | SyntaxNode;

// ------------------------------------------------------------------ per-language tables

const CALL_TYPES: Record<Exclude<LanguageId, "ts">, string[]> = {
  py: ["call"],
  go: ["call_expression"],
  java: ["method_invocation", "object_creation_expression"],
  kotlin: ["call_expression"],
  cs: ["invocation_expression", "object_creation_expression"],
  rb: ["call"],
  rs: ["call_expression"],
};

const NON_STRING = new Set([
  // py
  "dictionary", "list", "set", "tuple", "lambda", "integer", "float", "true", "false", "none", "dictionary_comprehension", "list_comprehension",
  // go
  "composite_literal", "func_literal", "int_literal", "float_literal", "imaginary_literal", "nil", "literal_value",
  // java
  "object_creation_expression", "lambda_expression", "array_creation_expression", "array_initializer", "decimal_integer_literal",
  "hex_integer_literal", "octal_integer_literal", "binary_integer_literal", "decimal_floating_point_literal", "null_literal", "class_literal",
  // kotlin
  "lambda_literal", "integer_literal", "long_literal", "real_literal", "boolean_literal", "null", "collection_literal", "anonymous_function", "object_literal",
  // cs
  "anonymous_object_creation_expression", "array_creation_expression", "implicit_array_creation_expression", "initializer_expression",
  "anonymous_method_expression", "implicit_object_creation_expression",
  // rb (integer/float/true/false/nil/lambda shared above)
  "hash", "array", "string_array", "symbol_array", "regex", "rational", "complex", "do_block", "block",
  // rs
  "array_expression", "closure_expression", "struct_expression", "tuple_expression", "unit_expression", "char_literal",
]);

const NUMERIC = new Set(["integer", "int_literal", "decimal_integer_literal", "integer_literal", "long_literal"]);

const CONST_NOTE = (name: string) => `const ${name}`;

export interface SitterHooks {
  /**
   * Custom resolution tried before the generic rules (e.g. Spring `@Value("${x}")`, .NET
   * `configuration["Kafka:Topic"]`). Return undefined to fall through.
   */
  resolve?(file: SitterFile, node: SyntaxNode, depth: number): Resolved | undefined;
}

export interface Chain {
  /** Root as written; `self.x` / `this.x` for field roots. */
  root: string;
  rootNode: SyntaxNode;
  /** Segments after the root (through intermediate calls). */
  path: string[];
}

export interface CallInfo {
  node: SyntaxNode;
  /** Callee chain (for Java `method_invocation` built from object + name; for `new T()` from the type). */
  chain?: Chain;
  /** Positional arguments in order (keyword/named arguments excluded). Kotlin trailing lambdas are appended. */
  args: SyntaxNode[];
  /** Keyword / named arguments in order. */
  kwargs: [string, SyntaxNode][];
  /** Python `**kw` / dictionary splat present. */
  hasKwSplat: boolean;
  /** `new T(...)` (Java/C#). */
  isNew: boolean;
  /** Last segment of the constructed type for `new T(...)`. */
  typeName?: string;
  /** C# object initializer `new T { A = 1 }`. */
  initializer?: SyntaxNode;
}

// ------------------------------------------------------------------ SitterFile

export class SitterFile {
  private consts?: Map<string, SyntaxNode | null>;

  constructor(
    readonly ctx: ExtractContext,
    readonly abs: string,
    readonly rel: string,
    readonly source: string,
    readonly language: Exclude<LanguageId, "ts">,
    readonly tree: Tree,
    readonly hooks: SitterHooks = {},
  ) {}

  get root(): SyntaxNode {
    return this.tree.rootNode;
  }

  /** tree-sitter rows/columns are 0-based (columns in UTF-16 units in web-tree-sitter) -> 1-based. */
  loc(node: SyntaxNode): SourceLocation {
    return { repo: this.ctx.repo, file: this.rel, line: node.startPosition.row + 1, column: node.startPosition.column + 1 };
  }

  view(node: SyntaxNode): ArgView {
    return new SitterArgView(this, node);
  }

  /** Named descendants (and the node itself) in document order. Return false from `cb` to skip children. */
  walk(cb: (n: SyntaxNode) => boolean | void, from: SyntaxNode = this.root): void {
    const cur = from.walk();
    let descend = true;
    for (;;) {
      if (descend) {
        const n = cur.currentNode;
        const r = n.isNamed ? cb(n) : undefined;
        if (r !== false && cur.gotoFirstChild()) continue;
      }
      if (cur.currentNode.id === from.id) break;
      if (cur.gotoNextSibling()) {
        descend = true;
        continue;
      }
      // climb until a sibling exists
      let done = false;
      for (;;) {
        if (!cur.gotoParent() || cur.currentNode.id === from.id) {
          done = true;
          break;
        }
        if (cur.gotoNextSibling()) break;
      }
      if (done) break;
      descend = true;
    }
    cur.delete();
  }

  /** All named nodes of the given types, document order. */
  nodesOfType(types: string | string[], from: SyntaxNode = this.root): SyntaxNode[] {
    const set = new Set(Array.isArray(types) ? types : [types]);
    const out: SyntaxNode[] = [];
    this.walk((n) => {
      if (set.has(n.type)) out.push(n);
    }, from);
    return out;
  }

  /** Strip parentheses, casts, await, `as`, `!!`, `x!`. */
  unwrap(node: SyntaxNode): SyntaxNode {
    let n = node;
    for (let i = 0; i < 20; i++) {
      const t = n.type;
      if (t === "parenthesized_expression" || t === "await" || t === "await_expression" || t === "as_expression" || t === "parenthesized_statements") {
        const c = n.namedChild(0);
        if (!c) return n;
        n = c;
      } else if (t === "cast_expression") {
        const c = n.childForFieldName("value") ?? n.namedChild(n.namedChildCount - 1);
        if (!c) return n;
        n = c;
      } else if ((t === "postfix_expression" || t === "postfix_unary_expression") && /(?:!!|!)$/.test(n.text)) {
        const c = n.namedChild(0);
        if (!c) return n;
        n = c;
      } else if (t === "literal_element" || t === "expression_list") {
        // single-element wrappers (Go)
        const kids = named(n);
        if (kids.length !== 1) return n;
        n = kids[0];
      } else if (t === "value_argument" || t === "argument") {
        // argument wrappers (Kotlin / C#): the value is the last named child
        const kids = named(n);
        if (!kids.length) return n;
        n = kids[kids.length - 1];
      } else if (this.language === "rs" && (t === "reference_expression" || t === "try_expression" || t === "type_cast_expression")) {
        // Rust: `&x` / `&mut x`, `x?`, `x as T`
        const c = n.childForFieldName("value") ?? named(n).find((k) => k.type !== "mutable_specifier") ?? null;
        if (!c) return n;
        n = c;
      } else if (t === "call" && this.language === "rb" && !n.childForFieldName("arguments") && !n.childForFieldName("block") && /^(?:freeze|to_s|to_str|dup|strip)$/.test(n.childForFieldName("method")?.text ?? "")) {
        // Ruby identity-ish wrappers: `"orders".freeze`, `x.to_s`
        const c = n.childForFieldName("receiver");
        if (!c) return n;
        n = c;
      } else return n;
    }
    return n;
  }

  // ---------------------------------------------------------------- calls & chains

  isCall(node: SyntaxNode): boolean {
    return CALL_TYPES[this.language].includes(node.type);
  }

  /** Generic call decomposition (see CallInfo). Undefined for non-call nodes. */
  call(node: SyntaxNode): CallInfo | undefined {
    const n = node;
    const info: CallInfo = { node: n, args: [], kwargs: [], hasKwSplat: false, isNew: false };
    switch (this.language) {
      case "py": {
        if (n.type !== "call") return undefined;
        const fn = n.childForFieldName("function");
        info.chain = fn ? this.chain(fn) : undefined;
        const al = n.childForFieldName("arguments");
        if (al?.type === "generator_expression") info.args.push(al);
        else for (const a of named(al)) {
          if (a.type === "keyword_argument") {
            const k = a.childForFieldName("name");
            const v = a.childForFieldName("value");
            if (k && v) info.kwargs.push([k.text, v]);
          } else if (a.type === "dictionary_splat") info.hasKwSplat = true;
          else if (a.type !== "comment") info.args.push(a);
        }
        return info;
      }
      case "go": {
        if (n.type !== "call_expression") return undefined;
        const fn = n.childForFieldName("function");
        info.chain = fn ? this.chain(fn) : undefined;
        for (const a of named(n.childForFieldName("arguments"))) if (a.type !== "comment") info.args.push(a);
        return info;
      }
      case "java": {
        if (n.type === "method_invocation") {
          info.chain = this.chain(n);
        } else if (n.type === "object_creation_expression") {
          const t = n.childForFieldName("type");
          info.isNew = true;
          if (t) {
            info.chain = this.typeChain(t);
            info.typeName = typeLastSegment(t);
          }
        } else return undefined;
        for (const a of named(n.childForFieldName("arguments"))) if (a.type !== "comment") info.args.push(a);
        return info;
      }
      case "kotlin": {
        if (n.type !== "call_expression") return undefined;
        const callee = n.namedChild(0);
        info.chain = callee ? this.chain(callee) : undefined;
        const suffix = named(n).find((c) => c.type === "call_suffix");
        for (const part of named(suffix)) {
          if (part.type === "value_arguments") {
            for (const va of named(part)) {
              if (va.type !== "value_argument") continue;
              const kids = named(va);
              const hasEq = va.children.some((c) => c && !c.isNamed && c.type === "=");
              // `null` is an unnamed token in this grammar; dropping it would shift the arguments after it
              const last = va.lastChild?.type === "null" ? va.lastChild : kids[kids.length - 1];
              if (!last) continue;
              if (hasEq && kids[0]?.type === "simple_identifier" && !last.equals(kids[0])) info.kwargs.push([kids[0].text, last]);
              else info.args.push(last);
            }
          } else if (part.type === "annotated_lambda") {
            const l = named(part).find((c) => c.type === "lambda_literal");
            if (l) info.args.push(l);
          }
        }
        return info;
      }
      case "cs": {
        if (n.type === "invocation_expression") {
          const fn = n.childForFieldName("function");
          info.chain = fn ? this.chain(fn) : undefined;
        } else if (n.type === "object_creation_expression") {
          const t = n.childForFieldName("type");
          info.isNew = true;
          if (t) {
            info.chain = this.typeChain(t);
            info.typeName = typeLastSegment(t);
          }
          info.initializer = n.childForFieldName("initializer") ?? undefined;
        } else return undefined;
        for (const a of named(n.childForFieldName("arguments"))) {
          if (a.type !== "argument") continue;
          const kids = named(a);
          const nc = kids.find((k) => k.type === "name_colon");
          const val = kids.filter((k) => k.type !== "name_colon").pop();
          if (!val) continue;
          if (nc) info.kwargs.push([(named(nc)[0] ?? nc).text.replace(/:$/, ""), val]);
          else info.args.push(val);
        }
        return info;
      }
      case "rs": {
        // `f(a)`, `a.b(c)`, `T::f(a)`, `a.m::<T>(b)` (macros are handled by rust.ts, which reparses their token trees)
        if (n.type !== "call_expression") return undefined;
        const fn = n.childForFieldName("function");
        info.chain = fn ? this.chain(fn) : undefined;
        for (const a of named(n.childForFieldName("arguments"))) if (a.type !== "attribute_item") info.args.push(a);
        return info;
      }
      case "rb": {
        // `recv.m(a, k: v)`, `m a` (no parens), `Const::X.new(...)` (isNew, typeName = last constant).
        // Bare `key: value` / `:key => value` pairs are keyword args; `**h` sets hasKwSplat.
        if (n.type !== "call") return undefined;
        info.chain = this.chain(n);
        const recv = n.childForFieldName("receiver");
        if (n.childForFieldName("method")?.text === "new" && recv && (recv.type === "constant" || recv.type === "scope_resolution")) {
          info.isNew = true;
          info.typeName = recv.text.split("::").pop();
        }
        for (const a of named(n.childForFieldName("arguments"))) {
          if (a.type === "pair") {
            const k = a.childForFieldName("key");
            const v = a.childForFieldName("value");
            const kt = k ? (k.type === "hash_key_symbol" ? k.text : this.stringLiteral(k)) : undefined;
            if (kt !== undefined && v) info.kwargs.push([kt, v]);
          } else if (a.type === "hash_splat_argument") info.hasKwSplat = true;
          else if (a.type !== "block_argument") info.args.push(a);
        }
        return info;
      }
    }
  }

  private typeChain(t: SyntaxNode): Chain | undefined {
    const segs = t.text.replace(/<[\s\S]*$/, "").split(".").map((s) => s.trim()).filter(Boolean);
    if (!segs.length) return undefined;
    return { root: segs[0], rootNode: t, path: segs.slice(1) };
  }

  /** Member chain through intermediate calls; undefined when not rooted at an identifier / this / self. */
  chain(expr: SyntaxNode): Chain | undefined {
    const path: string[] = [];
    let cur = this.unwrap(expr);
    for (let guard = 0; guard < 200; guard++) {
      const t = cur.type;
      let next: SyntaxNode | null = null;
      if (this.language === "rs" && (t === "field_expression" || t === "scoped_identifier" || t === "scoped_type_identifier" || t === "generic_function" || t === "generic_type" || t === "self")) {
        // Rust: `a.b().c` -> a [b, c]; `aws_sdk_s3::Client::new` -> aws_sdk_s3 [Client, new];
        // `self.client.get` -> self.client [get]; `x.collection::<T>` -> x [collection].
        if (t === "self") return path.length ? { root: `self.${path[0]}`, rootNode: cur, path: path.slice(1) } : undefined;
        if (t === "generic_function" || t === "generic_type") {
          next = cur.childForFieldName(t === "generic_function" ? "function" : "type");
        } else if (t === "field_expression") {
          path.unshift(cur.childForFieldName("field")?.text ?? "");
          next = cur.childForFieldName("value");
        } else {
          const nm = cur.childForFieldName("name");
          if (!nm) return undefined;
          next = cur.childForFieldName("path");
          if (!next || next.type === "crate" || next.type === "super" || next.type === "self") return finishChain(nm.text, nm, path);
          path.unshift(nm.text);
        }
        if (!next) return undefined;
        cur = this.unwrap(next);
        continue;
      }
      if (this.language === "rb" && (t === "call" || t === "scope_resolution" || t === "instance_variable" || t === "class_variable" || t === "global_variable" || t === "constant" || t === "self")) {
        // Ruby: `a.b(1).c` -> a [b, c]; `Aws::S3::Client.new` -> Aws [S3, Client, new]; `@x.y` -> @x [y];
        // `self.class.x` -> self.class [x]; receiverless `get(...)` -> get [].
        if (t === "instance_variable" || t === "class_variable" || t === "global_variable" || t === "constant") return finishChain(cur.text, cur, path);
        if (t === "self") return path.length ? { root: `self.${path[0]}`, rootNode: cur, path: path.slice(1) } : undefined;
        const nm = cur.childForFieldName(t === "call" ? "method" : "name");
        if (!nm) return undefined;
        next = cur.childForFieldName(t === "call" ? "receiver" : "scope");
        if (!next) return t === "call" ? finishChain(nm.text, nm, path) : finishChain(nm.text, cur, path);
        path.unshift(nm.text);
        cur = this.unwrap(next);
        continue;
      }
      if (t === "attribute") {
        path.unshift(cur.childForFieldName("attribute")?.text ?? "");
        next = cur.childForFieldName("object");
      } else if (t === "subscript" && this.language === "py") {
        const s = cur.childForFieldName("subscript");
        const lit = s ? this.stringLiteral(s) : undefined;
        if (lit === undefined) return undefined;
        path.unshift(lit);
        next = cur.childForFieldName("value");
      } else if (t === "selector_expression") {
        path.unshift(cur.childForFieldName("field")?.text ?? "");
        next = cur.childForFieldName("operand");
      } else if (t === "field_access") {
        path.unshift(cur.childForFieldName("field")?.text ?? "");
        next = cur.childForFieldName("object");
      } else if (t === "method_invocation") {
        const name = cur.childForFieldName("name");
        const obj = cur.childForFieldName("object");
        if (!obj) {
          if (!name) return undefined;
          return finishChain(name.text, name, path);
        }
        path.unshift(name?.text ?? "");
        next = obj;
      } else if (t === "navigation_expression") {
        const suf = named(cur).find((c) => c.type === "navigation_suffix");
        const id = suf ? named(suf).find((c) => c.type === "simple_identifier") : undefined;
        if (!id) return undefined;
        path.unshift(id.text);
        next = cur.namedChild(0);
      } else if (t === "member_access_expression") {
        const nm = cur.childForFieldName("name");
        path.unshift(nm ? (nm.type === "generic_name" ? (named(nm)[0]?.text ?? nm.text) : nm.text) : "");
        next = cur.childForFieldName("expression");
      } else if (t === "call" || t === "call_expression" || t === "invocation_expression") {
        next = t === "call_expression" && this.language === "kotlin" ? cur.namedChild(0) : cur.childForFieldName("function");
      } else if (t === "generic_name") {
        const id = named(cur)[0];
        return id ? finishChain(id.text, cur, path) : undefined;
      } else if (t === "identifier" || t === "simple_identifier" || t === "type_identifier" || t === "package_identifier" || t === "field_identifier") {
        return finishChain(cur.text, cur, path);
      } else if (t === "this" || t === "this_expression" || t === "base_expression" || t === "super") {
        if (!path.length) return undefined;
        return { root: `this.${path[0]}`, rootNode: cur, path: path.slice(1) };
      } else if (t === "scoped_identifier" || t === "qualified_name") {
        const segs = cur.text.split(".");
        return finishChain(segs[0], cur, [...segs.slice(1), ...path]);
      } else return undefined;
      if (!next) return undefined;
      cur = this.unwrap(next);
    }
    return undefined;
  }

  /** Dotted text of a chain (`os.environ.get`), or undefined. */
  chainText(expr: SyntaxNode): string | undefined {
    const c = this.chain(expr);
    return c ? [c.root, ...c.path].join(".") : undefined;
  }

  // ---------------------------------------------------------------- literals

  /** Decoded plain string literal (no interpolation), else undefined. */
  stringLiteral(node: SyntaxNode): string | undefined {
    const parts = this.stringParts(this.unwrap(node));
    if (!parts || parts.some((p) => typeof p !== "string")) return undefined;
    return (parts as string[]).join("");
  }

  /** Literal text parts and interpolated expression nodes of a string-ish node; undefined if not a string. */
  stringParts(n: SyntaxNode): Part[] | undefined {
    const t = n.type;
    switch (this.language) {
      case "py": {
        if (t === "concatenated_string") {
          const out: Part[] = [];
          for (const s of named(n)) {
            const p = this.stringParts(s);
            if (!p) return undefined;
            out.push(...p);
          }
          return out;
        }
        if (t !== "string") return undefined;
        const start = n.children.find((c) => c?.type === "string_start")?.text ?? '"';
        const prefix = start.replace(/['"]+$/, "").toLowerCase();
        const raw = prefix.includes("r");
        const fmt = prefix.includes("f");
        const out: Part[] = [];
        for (const c of named(n)) {
          if (c.type === "string_content") {
            let s = c.text;
            if (fmt) s = s.replace(/\{\{/g, "{").replace(/\}\}/g, "}");
            out.push(raw ? s : decodeEscapes(s));
          } else if (c.type === "interpolation") {
            const e = c.childForFieldName("expression") ?? c.namedChild(0);
            if (e) out.push(e);
          }
        }
        return out;
      }
      case "go":
        if (t === "interpreted_string_literal") return [decodeEscapes(n.text.slice(1, -1))];
        if (t === "raw_string_literal") return [n.text.slice(1, -1)];
        return undefined;
      case "java":
        if (t === "string_literal") {
          const s = n.text;
          if (s.startsWith('"""')) return [decodeEscapes(dedentTextBlock(s.slice(3, -3)))];
          return [decodeEscapes(s.slice(1, -1))];
        }
        if (t === "text_block") return [decodeEscapes(dedentTextBlock(n.text.slice(3, -3)))];
        return undefined;
      case "kotlin": {
        if (t !== "string_literal" && t !== "line_string_literal" && t !== "multi_line_string_literal") return undefined;
        const multi = n.text.startsWith('"""');
        const out: Part[] = [];
        for (const c of named(n)) {
          if (c.type === "string_content" || c.type === "line_str_text" || c.type === "multi_line_str_text") out.push(multi ? c.text : decodeEscapes(c.text));
          else if (c.type === "escape_sequence" || c.type === "character_escape_seq") out.push(decodeEscapes(c.text));
          else if (c.type === "interpolated_identifier") out.push(c);
          else if (c.type === "interpolated_expression") {
            const e = c.namedChild(0);
            if (e) out.push(e);
          }
        }
        return out;
      }
      case "cs": {
        if (t === "string_literal") return [decodeEscapes(n.text.replace(/^"|"$/g, ""))];
        if (t === "verbatim_string_literal") return [n.text.slice(2, -1).replace(/""/g, '"')];
        if (t === "raw_string_literal") return [n.text.replace(/^"{3,}|"{3,}$/g, "")];
        if (t !== "interpolated_string_expression") return undefined;
        const verbatim = /^(?:\$@|@\$)/.test(n.text);
        const out: Part[] = [];
        for (const c of named(n)) {
          if (c.type === "interpolated_string_text" || c.type === "interpolated_verbatim_string_text" || c.type === "string_content") {
            const s = c.text.replace(/\{\{/g, "{").replace(/\}\}/g, "}");
            out.push(verbatim ? s.replace(/""/g, '"') : decodeEscapes(s));
          } else if (c.type === "interpolation") {
            const e = named(c).find((k) => !/^interpolation_(?:alignment|format)_clause$/.test(k.type));
            if (e) out.push(e);
          }
        }
        return out;
      }
      case "rs": {
        // "..." / b"..." (escapes, backslash-newline continuation), r#"..."# / br"..." (raw)
        if (t === "string_literal") return [decodeEscapes(n.text.replace(/^b?"/, "").replace(/"$/, "").replace(/\\\r?\n[ \t]*/g, ""))];
        if (t === "raw_string_literal") return [n.text.replace(/^b?r#*"/, "").replace(/"#*$/, "")];
        return undefined;
      }
      case "rb": {
        // 'single' (only \\ and \' escapes), "double" / :"sym" (escapes + #{} interpolation),
        // :sym / sym: keys (symbols are strings for routing / queue names), 'a' 'b' adjacency.
        if (t === "simple_symbol") return [n.text.replace(/^:/, "")];
        if (t === "hash_key_symbol") return [n.text];
        if (t === "chained_string") {
          const out: Part[] = [];
          for (const s of named(n)) {
            const p = this.stringParts(s);
            if (!p) return undefined;
            out.push(...p);
          }
          return out;
        }
        if (t !== "string" && t !== "delimited_symbol") return undefined;
        const single = n.text.startsWith("'") || /^%q/.test(n.text);
        const out: Part[] = [];
        for (const c of named(n)) {
          if (c.type === "string_content") out.push(single ? c.text.replace(/\\(['\\])/g, "$1") : decodeEscapes(c.text));
          else if (c.type === "escape_sequence") out.push(decodeEscapes(c.text));
          else if (c.type === "interpolation") {
            const e = named(c)[0];
            if (e) out.push(e);
          }
        }
        return out;
      }
    }
  }

  // ---------------------------------------------------------------- constants & env

  /** Same-file constant initializer for `name` (single assignment in the file, or identical ones). */
  constNode(name: string): SyntaxNode | undefined {
    if (!this.consts) this.consts = this.buildConsts();
    return this.consts.get(name) ?? undefined;
  }

  private buildConsts(): Map<string, SyntaxNode | null> {
    const m = new Map<string, SyntaxNode | null>();
    const add = (name: string | undefined, init: SyntaxNode | null | undefined) => {
      if (!name || !init) return;
      const prev = m.get(name);
      if (prev === undefined) m.set(name, init);
      else if (prev !== null && prev.text !== init.text) m.set(name, null);
    };
    const lang = this.language;
    this.walk((n) => {
      const t = n.type;
      if (lang === "py" && t === "assignment") {
        const l = n.childForFieldName("left");
        if (l?.type === "identifier") add(l.text, n.childForFieldName("right"));
      } else if (lang === "go" && (t === "const_spec" || t === "var_spec")) {
        const names = n.childrenForFieldName("name").filter((x): x is SyntaxNode => !!x);
        const vals = named(n.childForFieldName("value"));
        names.forEach((nm, i) => add(nm.text, vals[i]));
      } else if (lang === "go" && t === "short_var_declaration") {
        const l = named(n.childForFieldName("left"));
        const r = named(n.childForFieldName("right"));
        if (l.length === r.length) l.forEach((nm, i) => add(nm.text, r[i]));
      } else if (lang === "java" && t === "variable_declarator") {
        add(n.childForFieldName("name")?.text, n.childForFieldName("value"));
      } else if (lang === "kotlin" && t === "property_declaration") {
        const kids = named(n);
        const vi = kids.findIndex((k) => k.type === "variable_declaration");
        if (vi >= 0) {
          const id = named(kids[vi]).find((k) => k.type === "simple_identifier");
          const init = kids.slice(vi + 1).find((k) => !/^(?:type_constraints|getter|setter|property_delegate|modifiers)$/.test(k.type));
          add(id?.text, init);
        }
      } else if (lang === "cs" && t === "variable_declarator") {
        const kids = named(n);
        const id = kids.find((k) => k.type === "identifier");
        const eq = kids.find((k) => k.type === "equals_value_clause");
        add(id?.text, eq ? eq.namedChild(0) : undefined);
      } else if (lang === "rs" && (t === "const_item" || t === "static_item")) {
        add(n.childForFieldName("name")?.text, n.childForFieldName("value"));
      } else if (lang === "rs" && t === "let_declaration") {
        const p = n.childForFieldName("pattern");
        if (p?.type === "identifier") add(p.text, n.childForFieldName("value"));
      } else if (lang === "rb" && t === "assignment") {
        const l = n.childForFieldName("left");
        if (l?.type === "constant" || l?.type === "identifier") add(l.text, n.childForFieldName("right"));
      }
    });
    return m;
  }

  /** Direct env read: `os.getenv("X", d)`, `os.environ["X"]`, `os.environ.get("X", d)`, `os.Getenv("X")`, `System.getenv("X")`, `Environment.GetEnvironmentVariable("X")`. */
  envRead(node: SyntaxNode): { name: string; dflt?: SyntaxNode } | undefined {
    const n = this.unwrap(node);
    if (this.language === "py" && n.type === "subscript") {
      const v = n.childForFieldName("value");
      const s = n.childForFieldName("subscript");
      const vt = v ? this.chainText(v) : undefined;
      if ((vt === "os.environ" || vt === "environ") && s) {
        const name = this.stringLiteral(s);
        return name ? { name } : undefined;
      }
      return undefined;
    }
    if (this.language === "rb" && n.type === "element_reference") {
      // ENV["X"] / ::ENV["X"]
      const o = n.childForFieldName("object");
      const s = named(n).filter((k) => k.id !== o?.id)[0];
      if (o && /^(?:::)?ENV$/.test(o.text) && s) {
        const name = this.stringLiteral(s);
        return name ? { name } : undefined;
      }
      return undefined;
    }
    if (!this.isCall(n)) return undefined;
    const c = this.call(n);
    if (!c?.chain || c.isNew) return undefined;
    const text = [c.chain.root, ...c.chain.path].join(".");
    const ENV_FNS: Record<string, string[]> = {
      py: ["os.getenv", "getenv", "os.environ.get", "environ.get"],
      go: ["os.Getenv"],
      java: ["System.getenv"],
      kotlin: ["System.getenv"],
      cs: ["Environment.GetEnvironmentVariable", "System.Environment.GetEnvironmentVariable"],
      rb: ["ENV.fetch"],
      rs: ["env.var", "std.env.var", "env.var_os", "std.env.var_os", "dotenvy.var", "dotenv.var"],
    };
    if (!(ENV_FNS[this.language] ?? []).includes(text) || !c.args[0]) return undefined;
    const name = this.stringLiteral(c.args[0]);
    if (!name) return undefined;
    const dflt = c.args[1] ?? c.kwargs.find(([k]) => k === "default")?.[1];
    return dflt ? { name, dflt } : { name };
  }

  // ---------------------------------------------------------------- resolution

  /** Resolve an expression to a (possibly templated) string. Never throws. */
  resolve(expr: SyntaxNode, depth = 0): Resolved {
    const out: Resolved = { text: "", notes: [], problems: [], evidence: [] };
    const fail = (reason: string) => {
      out.text += "${" + this.placeholderName(expr) + "}";
      out.problems.push(reason);
      return out;
    };
    const merge = (r: Resolved) => {
      out.text += r.text;
      out.notes.push(...r.notes);
      out.problems.push(...r.problems);
      out.evidence!.push(...(r.evidence ?? []));
    };
    if (depth > 6) return fail("resolution depth exceeded");
    const hooked = this.hooks.resolve?.(this, expr, depth);
    if (hooked) return hooked;
    const n = this.unwrap(expr);
    const t = n.type;

    // string literals / templates
    const parts = this.stringParts(n);
    if (parts) {
      for (const p of parts) {
        if (typeof p === "string") out.text += p;
        else if (p.type === "interpolated_identifier") merge(this.resolveName(p, p.text, depth + 1));
        else merge(this.resolve(p, depth + 1));
      }
      return out;
    }

    // numeric literals (format arguments, ports)
    if (NUMERIC.has(t)) {
      out.text = n.text.replace(/_/g, "").replace(/[lLuUfFdDmM]+$/, "");
      return out;
    }

    // binary: + concatenation, `or` / `?:` / `??` fallbacks, python `%` formatting
    const op = binaryOp(n);
    if (op) {
      const [l, o, r] = op;
      if (o === "+") {
        merge(this.resolve(l, depth + 1));
        merge(this.resolve(r, depth + 1));
        return out;
      }
      if (o === "or" || o === "?:" || o === "??" || o === "||") {
        const lr = this.resolve(l, depth + 1);
        if (lr.problems.length === 0) return lr;
        const rr = this.resolve(r, depth + 1);
        if (rr.problems.length === 0) {
          rr.notes.push("fallback default used");
          return rr;
        }
        return lr;
      }
      if (o === "%" && (this.language === "py" || this.language === "rb")) {
        const fmt = this.stringLiteral(l);
        if (fmt !== undefined) {
          const ru = this.unwrap(r);
          const args = ru.type === "tuple" || (ru.type === "array" && this.language === "rb") ? named(ru) : [ru];
          return this.printf(fmt, args, depth, out);
        }
      }
      return fail("unsupported binary expression");
    }

    // env reads
    const env = this.envRead(n);
    if (env) {
      if (applyConfigHit(this.ctx, out, env.name, this.abs, (f) => `env ${env.name} from ${f}`)) return out;
      if (env.dflt) {
        const d = this.resolve(env.dflt, depth + 1);
        if (d.problems.length === 0) {
          d.notes.push("fallback default used");
          return d;
        }
      }
      return fail(`unresolved env var: ${env.name}`);
    }

    // formatting & identity wrapper calls
    if (this.isCall(n)) {
      const c = this.call(n);
      const text = c?.chain ? [c.chain.root, ...c.chain.path].join(".") : undefined;
      if (c && text) {
        if ((text === "fmt.Sprintf" || text === "String.format" || text === "java.lang.String.format" || (this.language === "rb" && /^(?:Kernel\.)?(?:format|sprintf)$/.test(text))) && c.args[0]) {
          const fmt = this.stringLiteral(c.args[0]);
          if (fmt !== undefined) return this.printf(fmt, c.args.slice(1), depth, out);
        }
        if ((text === "string.Format" || text === "String.Format") && c.args[0]) {
          const fmt = this.stringLiteral(c.args[0]);
          if (fmt !== undefined) return this.braceFormat(fmt, c.args.slice(1), [], depth, out);
        }
        if (/^(?:aws\.String|string|str)$/.test(text) && c.args.length === 1) return this.resolve(c.args[0], depth + 1);
      }
      // "..".format(...) (py) / "..".format(...) (kotlin)
      const fn = this.language === "py" ? n.childForFieldName("function") : this.language === "kotlin" ? n.namedChild(0) : null;
      if (c && fn) {
        let recv: SyntaxNode | null = null;
        let meth = "";
        if (fn.type === "attribute") {
          recv = fn.childForFieldName("object");
          meth = fn.childForFieldName("attribute")?.text ?? "";
        } else if (fn.type === "navigation_expression") {
          recv = fn.namedChild(0);
          meth = c.chain?.path[c.chain.path.length - 1] ?? named(named(fn).find((x) => x.type === "navigation_suffix") ?? fn).pop()?.text ?? "";
        }
        if (recv && meth === "format") {
          const fmt = this.stringLiteral(recv);
          if (fmt !== undefined) return this.language === "py" ? this.braceFormat(fmt, c.args, c.kwargs, depth, out) : this.printf(fmt, c.args, depth, out);
        }
      }
      return fail(`unsupported expression (${t})`);
    }

    // identifiers -> same-file constants
    if (t === "identifier" || t === "simple_identifier" || (t === "constant" && this.language === "rb")) return this.resolveName(n, n.text, depth);

    // member access -> constant by last segment (Topics.ORDERS, self.TOPIC, settings.URL)
    const ch = this.chain(n);
    if (ch && ch.path.length) {
      const last = ch.path[ch.path.length - 1];
      const init = this.constNode(last);
      if (init && init.id !== n.id) {
        const r = this.resolve(init, depth + 1);
        out.text = r.text;
        out.notes.push(CONST_NOTE(n.text.slice(0, 60)), ...r.notes);
        out.problems.push(...r.problems);
        out.evidence!.push(...(r.evidence ?? []));
        return out;
      }
      return fail(`cannot resolve ${n.text.slice(0, 60)}`);
    }
    return fail(`unsupported expression (${t})`);
  }

  private resolveName(n: SyntaxNode, name: string, depth: number): Resolved {
    const out: Resolved = { text: "", notes: [], problems: [], evidence: [] };
    const init = this.constNode(name);
    if (!init || depth > 6) {
      out.text = "${" + name + "}";
      out.problems.push(depth > 6 ? "resolution depth exceeded" : `identifier ${name} is not a resolvable const`);
      return out;
    }
    const r = this.resolve(init, depth + 1);
    out.text = r.text;
    out.notes.push(CONST_NOTE(name), ...r.notes);
    out.problems.push(...r.problems);
    out.evidence!.push(...(r.evidence ?? []));
    void n;
    return out;
  }

  private printf(fmt: string, args: SyntaxNode[], depth: number, out: Resolved): Resolved {
    let i = 0;
    const re = /%(%|[-+ #0]*\d*(?:\.\d+)?[a-zA-Z])/g;
    let last = 0;
    for (let m: RegExpExecArray | null; (m = re.exec(fmt)); ) {
      out.text += fmt.slice(last, m.index);
      last = m.index + m[0].length;
      if (m[1] === "%") {
        out.text += "%";
        continue;
      }
      const a = args[i++];
      if (!a) {
        out.text += "${param}";
        out.problems.push("missing format argument");
        continue;
      }
      const r = this.resolve(a, depth + 1);
      out.text += r.text;
      out.notes.push(...r.notes);
      out.problems.push(...r.problems);
      out.evidence!.push(...(r.evidence ?? []));
    }
    out.text += fmt.slice(last);
    return out;
  }

  private braceFormat(fmt: string, args: SyntaxNode[], kwargs: [string, SyntaxNode][], depth: number, out: Resolved): Resolved {
    let auto = 0;
    const s = fmt.replace(/\{\{/g, "\u0001").replace(/\}\}/g, "\u0002");
    let last = 0;
    const re = /\{([^{}:!,]*)(?:[,:!][^{}]*)?\}/g;
    for (let m: RegExpExecArray | null; (m = re.exec(s)); ) {
      out.text += s.slice(last, m.index).replace(/\u0001/g, "{").replace(/\u0002/g, "}");
      last = m.index + m[0].length;
      const key = m[1].trim();
      const a = key === "" ? args[auto++] : /^\d+$/.test(key) ? args[Number(key)] : kwargs.find(([k]) => k === key)?.[1];
      if (!a) {
        out.text += "${" + (key && !/^\d+$/.test(key) ? key : "param") + "}";
        out.problems.push("missing format argument");
        continue;
      }
      const r = this.resolve(a, depth + 1);
      out.text += r.text;
      out.notes.push(...r.notes);
      out.problems.push(...r.problems);
      out.evidence!.push(...(r.evidence ?? []));
    }
    out.text += s.slice(last).replace(/\u0001/g, "{").replace(/\u0002/g, "}");
    return out;
  }

  /** Placeholder name for an unresolvable expression (identifier, last member segment, else "param"). */
  placeholderName(n: SyntaxNode): string {
    const u = this.unwrap(n);
    if (u.type === "identifier" || u.type === "simple_identifier" || u.type === "interpolated_identifier" || u.type === "constant") return u.text;
    if (u.type === "instance_variable") return u.text.replace(/^@+/, "");
    const env = this.envRead(u);
    if (env && /^[A-Za-z_]\w*$/.test(env.name)) return env.name;
    const c = this.isCall(u) ? undefined : this.chain(u);
    if (c && c.path.length) return c.path[c.path.length - 1];
    return "param";
  }

  /** Object-literal-like entries of a node (dict / Go composite / C# initializer / anonymous object / py dict(...)). */
  objectEntries(node: SyntaxNode): { entries: Map<string, SyntaxNode>; spread: boolean } | undefined {
    let n = this.unwrap(node);
    if (n.type === "unary_expression" && n.text.startsWith("&")) n = this.unwrap(n.childForFieldName("operand") ?? n);
    const entries = new Map<string, SyntaxNode>();
    let spread = false;
    const keyText = (k: SyntaxNode) => {
      const u = this.unwrap(k);
      return u.type === "identifier" || u.type === "field_identifier" || u.type === "simple_identifier" ? u.text : this.stringLiteral(u);
    };
    switch (n.type) {
      case "dictionary":
        for (const c of named(n)) {
          if (c.type === "pair") {
            const k = c.childForFieldName("key");
            const v = c.childForFieldName("value");
            const kt = k ? this.stringLiteral(k) : undefined;
            if (kt !== undefined && v && !entries.has(kt)) entries.set(kt, v);
          } else if (c.type === "dictionary_splat") spread = true;
        }
        return { entries, spread };
      case "composite_literal":
      case "literal_value": {
        const body = n.type === "composite_literal" ? n.childForFieldName("body") : n;
        for (const c of named(body)) {
          if (c.type !== "keyed_element") continue;
          const kids = named(c);
          if (kids.length < 2) continue;
          const kt = keyText(kids[0]);
          if (kt !== undefined && !entries.has(kt)) entries.set(kt, kids[1]);
        }
        return { entries, spread };
      }
      case "initializer_expression":
        for (const c of named(n)) {
          if (c.type !== "assignment_expression") continue;
          const l = c.childForFieldName("left");
          const r = c.childForFieldName("right");
          if (l && r && !entries.has(l.text)) entries.set(l.text, r);
        }
        return { entries, spread };
      case "anonymous_object_creation_expression": {
        const kids = named(n);
        for (let i = 0; i < kids.length; i++) {
          if (kids[i].type === "name_equals" && kids[i + 1]) {
            const k = named(kids[i])[0]?.text;
            if (k && !entries.has(k)) entries.set(k, kids[i + 1]);
            i++;
          } else if (kids[i].type === "member_access_expression" || kids[i].type === "identifier") {
            const k = kids[i].type === "identifier" ? kids[i].text : (kids[i].childForFieldName("name")?.text ?? "");
            if (k && !entries.has(k)) entries.set(k, kids[i]);
          }
        }
        return { entries, spread };
      }
      case "object_creation_expression": {
        const init = n.childForFieldName("initializer");
        return init ? this.objectEntries(init) : undefined;
      }
      case "hash":
        if (this.language !== "rb") break;
        // Ruby `{ bucket: "b", "k" => v, :s => v, **rest }`
        for (const c of named(n)) {
          if (c.type === "pair") {
            const k = c.childForFieldName("key");
            const v = c.childForFieldName("value");
            const kt = k ? (k.type === "hash_key_symbol" ? k.text : this.stringLiteral(k)) : undefined;
            if (kt !== undefined && v && !entries.has(kt)) entries.set(kt, v);
          } else if (c.type === "hash_splat_argument") spread = true;
        }
        return { entries, spread };
    }
    if (this.language === "py" && n.type === "call" && this.chainText(n.childForFieldName("function") ?? n) === "dict") {
      const c = this.call(n)!;
      for (const [k, v] of c.kwargs) if (!entries.has(k)) entries.set(k, v);
      return { entries, spread: c.hasKwSplat || c.args.length > 0 };
    }
    return undefined;
  }
}

// ------------------------------------------------------------------ small helpers

/** Named, non-null children of a node (empty for null). */
export function named(n: SyntaxNode | null | undefined): SyntaxNode[] {
  if (!n) return [];
  return n.namedChildren.filter((c): c is SyntaxNode => !!c && c.type !== "comment" && c.type !== "line_comment" && c.type !== "block_comment" && c.type !== "multiline_comment");
}

function finishChain(root: string, rootNode: SyntaxNode, path: string[]): Chain {
  if ((root === "self" || root === "this" || root === "cls") && path.length) return { root: `${root}.${path[0]}`, rootNode, path: path.slice(1) };
  return { root, rootNode, path };
}

function typeLastSegment(t: SyntaxNode): string {
  const s = t.text.replace(/<[\s\S]*$/, "").trim();
  return s.slice(s.lastIndexOf(".") + 1);
}

/** [left, operator, right] for binary-ish nodes in any supported grammar. */
function binaryOp(n: SyntaxNode): [SyntaxNode, string, SyntaxNode] | undefined {
  const t = n.type;
  if (t === "binary_operator" || t === "boolean_operator" || t === "binary_expression" || t === "binary") {
    const l = n.childForFieldName("left");
    const r = n.childForFieldName("right");
    const op = n.childForFieldName("operator")?.text ?? n.children.find((c) => c && !c.isNamed)?.text;
    if (l && r && op) return [l, op, r];
    return undefined;
  }
  if (t === "additive_expression" || t === "elvis_expression") {
    const kids = named(n);
    if (kids.length !== 2) return undefined;
    const op = t === "elvis_expression" ? "?:" : (n.children.find((c) => c && !c.isNamed)?.text ?? "");
    return [kids[0], op, kids[1]];
  }
  return undefined;
}

// ------------------------------------------------------------------ ArgView implementations

class SitterArgView implements ArgView {
  constructor(
    private readonly file: SitterFile,
    readonly node: SyntaxNode,
  ) {}
  get text(): string {
    return this.node.text;
  }
  get bareText(): string {
    return this.file.unwrap(this.node).text;
  }
  isStringLike(): boolean {
    const u = this.file.unwrap(this.node);
    if (NON_STRING.has(u.type)) return false;
    if (u.type === "unary_expression" && u.text.startsWith("&")) return false;
    return this.asNew() === undefined;
  }
  resolveString(_ctx: ExtractContext): Resolved {
    return this.file.resolve(this.node);
  }
  envName(): string | undefined {
    return this.file.envRead(this.node)?.name;
  }
  prop(name: string): ArgView | undefined | "spread" | "opaque" {
    const f = this.file;
    let u = f.unwrap(this.node);
    let obj = f.objectEntries(u);
    if (!obj && (u.type === "identifier" || u.type === "simple_identifier")) {
      const init = f.constNode(u.text);
      if (init) {
        u = f.unwrap(init);
        obj = f.objectEntries(u);
      }
    }
    if (!obj) return "opaque";
    const v = obj.entries.get(name);
    if (v) return f.view(v);
    return obj.spread ? "spread" : undefined;
  }
  asNew(): { name: string; args: ArgView[] } | undefined {
    const f = this.file;
    let u = f.unwrap(this.node);
    if (u.type === "unary_expression" && u.text.startsWith("&")) u = f.unwrap(u.childForFieldName("operand") ?? u);
    if (u.type === "composite_literal") {
      const t = u.childForFieldName("type");
      if (!t) return undefined;
      return { name: typeLastSegment(t), args: [f.view(u)] };
    }
    if (!f.isCall(u)) return undefined;
    const c = f.call(u);
    if (!c) return undefined;
    let name: string | undefined;
    if (c.isNew) name = c.typeName;
    else if ((f.language === "py" || f.language === "kotlin") && c.chain) {
      const last = c.chain.path.length ? c.chain.path[c.chain.path.length - 1] : c.chain.root;
      if (/^[A-Z]/.test(last)) name = last;
    }
    if (name === undefined) return undefined;
    const args: ArgView[] = c.args.map((a) => f.view(a));
    if (!args.length) {
      if (c.initializer) args.push(f.view(c.initializer));
      else if (c.kwargs.length) args.push(new KwargsView(f, c));
    }
    return { name, args };
  }
  keyword(name: string): ArgView | undefined {
    const f = this.file;
    const u = f.unwrap(this.node);
    if (!f.isCall(u)) return undefined;
    const kv = f.call(u)?.kwargs.find(([k]) => k === name);
    return kv ? f.view(kv[1]) : undefined;
  }
}

/** Object view over a call's keyword arguments (`X(Bucket="b")` seen as `{Bucket: "b"}`). */
class KwargsView implements ArgView {
  constructor(
    private readonly file: SitterFile,
    private readonly c: CallInfo,
  ) {}
  get text(): string {
    return this.c.node.text;
  }
  get bareText(): string {
    return this.c.node.text;
  }
  isStringLike(): boolean {
    return false;
  }
  resolveString(): Resolved {
    return { text: "${param}", notes: [], problems: [`unsupported expression (${this.c.node.type})`], evidence: [] };
  }
  envName(): string | undefined {
    return undefined;
  }
  prop(name: string): ArgView | undefined | "spread" | "opaque" {
    const kv = this.c.kwargs.find(([k]) => k === name);
    if (kv) return this.file.view(kv[1]);
    return this.c.hasKwSplat ? "spread" : undefined;
  }
  asNew(): undefined {
    return undefined;
  }
  keyword(name: string): ArgView | undefined {
    const p = this.prop(name);
    return typeof p === "object" ? p : undefined;
  }
}

// ------------------------------------------------------------------ call facts

/**
 * LangCallFact for every call-like node (document order) whose callee chain root is bound:
 * `lookup(root, node)` returns the binding visible at `node` (the extractor decides scoping), or
 * undefined. Java/C# `new T(...)` calls are rooted at the type's first segment (`isNew: true`).
 */
export function collectCallFacts(file: SitterFile, lookup: (root: string, node: SyntaxNode) => LangBindingFact | undefined): LangCallFact[] {
  const out: LangCallFact[] = [];
  file.walk((n) => {
    if (!file.isCall(n)) return;
    const c = file.call(n);
    if (!c?.chain) return;
    const b = lookup(c.chain.root, n);
    if (!b) return;
    out.push({
      root: c.chain.root,
      binding: b,
      calleePath: c.chain.path,
      args: c.args.map((a) => file.view(a)),
      ...(c.kwargs.length ? { kwargs: kwargsRecord(file, c) } : {}),
      isNew: c.isNew,
      loc: file.loc(n),
    });
  });
  return out;
}

/** CallInfo.kwargs as a record of ArgViews (first occurrence wins). */
export function kwargsRecord(file: SitterFile, c: CallInfo): Record<string, ArgView> {
  const r: Record<string, ArgView> = Object.create(null);
  for (const [k, v] of c.kwargs) if (!(k in r)) r[k] = file.view(v);
  return r;
}
