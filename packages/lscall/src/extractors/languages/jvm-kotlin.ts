import { Parser } from "web-tree-sitter";
import type { SourceLocation } from "../../core/types.js";
import { named, SitterFile, type SyntaxNode } from "./sitter.js";

/**
 * Repair of a Kotlin grammar ambiguity. Followed by anything but the end of the file, a top-level
 * `@A("x") class S { .. }` may be read as the annotated expression `class S { .. }` (an infix call with a trailing
 * lambda), or its annotations as an expression of their own; both without an error node. A `;` behind the declaration
 * settles it, so the file is parsed again with the white space there replaced by one. Offsets stay the same; lines and
 * columns are taken from the original text, because the character replaced is usually a line break.
 */

export interface Misread {
  node: SyntaxNode;
  /** What follows the annotations. */
  inner: SyntaxNode;
  /** End of the declaration. */
  end: number;
}

const DECLARATION = /^(?:(?:public|private|internal|protected|open|abstract|final|sealed|data|inner|value|annotation|enum|expect|actual|external|inline|const|lateinit|suspend|fun)\s+)*(?:class|interface|object|fun|val|var|typealias)\b/;

/** Top-level declarations read as expressions, or left behind by their annotations. */
export function misreadDeclarations(root: SyntaxNode): Misread[] {
  const top = named(root);
  return top.flatMap((node, i): Misread[] => {
    let inner = node;
    while (inner.type === "prefix_expression" && inner.namedChild(0)?.type === "annotation" && inner.namedChild(1)) inner = inner.namedChild(1)!;
    if (inner === node || inner.type === "object_literal") return [];
    if (DECLARATION.test(inner.text)) {
      // behind a comment on the same line even the next declaration is swallowed: `(class S {..}) class T {..}`
      let own = inner;
      while (own.type === "infix_expression" && own.namedChild(0)?.type === "infix_expression") own = own.namedChild(0)!;
      return [{ node, inner, end: own.endIndex }];
    }
    const next = top.slice(i + 1).find((n) => !/comment$/.test(n.type));
    return inner.type === "parenthesized_expression" && next && /^(?:(?:class|object|function|property)_declaration|type_alias)$/.test(next.type) ? [{ node, inner, end: next.endIndex }] : [];
  });
}

/** Length of the text the parser gave up on; a lone separator does not count. */
function brokenText(root: SyntaxNode): number {
  if (root.isError) return root.text.replace(/\/\*[\s\S]*?\*\/|[\s;]/g, "").length;
  return root.hasError ? named(root).reduce((sum, n) => sum + brokenText(n), 0) : 0;
}

/** A file whose tree was parsed from masked text. */
class RepairedFile extends SitterFile {
  private lines?: number[];

  override loc(node: SyntaxNode): SourceLocation {
    if (!this.lines) {
      this.lines = [0];
      for (let i = this.source.indexOf("\n"); i >= 0; i = this.source.indexOf("\n", i + 1)) this.lines.push(i + 1);
    }
    let lo = 0;
    let hi = this.lines.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (this.lines[mid] <= node.startIndex) lo = mid;
      else hi = mid - 1;
    }
    return { repo: this.ctx.repo, file: this.rel, line: lo + 1, column: node.startIndex - this.lines[lo] + 1 };
  }
}

const repaired = new WeakMap<SitterFile, SitterFile>();

/** The file itself, or the same file with its misread declarations read as such. What stays misread is reported by jvm.ts. */
export function repairKotlin(file: SitterFile): SitterFile {
  if (file.language !== "kotlin" || file instanceof RepairedFile) return file;
  const known = repaired.get(file);
  if (known) return known;
  let out = file;
  let source = file.source;
  let broken = brokenText(file.root);
  const tried = new Set<number>();
  const parser = new Parser();
  parser.setLanguage(file.tree.language);
  /** Parses with separators at these offsets; kept unless the parser then gives up on more text than before. */
  const separate = (ends: number[]): boolean => {
    let masked = source;
    for (const end of ends) masked = `${masked.slice(0, end)};${masked.slice(end + 1)}`;
    const tree = parser.parse(masked);
    if (!tree) return false;
    const now = brokenText(tree.rootNode);
    if (now > broken) {
      tree.delete();
      return false;
    }
    broken = now;
    source = masked;
    out = new RepairedFile(file.ctx, file.abs, file.rel, file.source, file.language, tree, file.hooks);
    return true;
  };
  // a repaired declaration can bring out the next one; every offset is tried once
  for (;;) {
    const ends = misreadDeclarations(out.root).map((m) => m.end).filter((end) => !tried.has(end) && /\s/.test(source[end] ?? ""));
    if (!ends.length) break;
    for (const end of ends) tried.add(end);
    if (!separate(ends) && ends.length > 1) for (const end of ends) separate([end]);
  }
  parser.delete();
  repaired.set(file, out);
  return out;
}
