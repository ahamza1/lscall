import { dirname, join, resolve } from "node:path";
import { Node, Project, SyntaxKind, ts, type KindToNodeMappings, type SourceFile } from "ts-morph";
import type { CallNode, SourceLocation } from "../core/types.js";
import type { ExtractContext, Unresolved } from "./types.js";
import { getConfig } from "../resolvers/config.js";

const TS_EXT = /\.(?:[cm]?[jt]s|[jt]sx)$/;

/** Files the TS extractors examine (declaration files excluded). */
export function isTsLike(file: string): boolean {
  return TS_EXT.test(file) && !/\.d\.[cm]?ts$/.test(file);
}

/**
 * A packed bundle: thousands of statements on one line. ts-morph rescans the whole line for each of them, so such a
 * file takes minutes. Long embedded data (base64, one string) has few of these characters and is parsed as usual.
 */
function isPacked(text: string): boolean {
  if (text.length < 100_000) return false;
  return text.split("\n").some((l) => l.length >= 100_000 && (l.match(/[;{}]/g)?.length ?? 0) > 2_000);
}

export const BUNDLE_SKIPPED = "minified bundle skipped";

/** Nesting that ts-morph and the resolvers, which recurse, handle safely within the default JS call stack. */
const MAX_DEPTH = 800;
const CHAIN_KINDS = new Set([SyntaxKind.CallExpression, SyntaxKind.PropertyAccessExpression, SyntaxKind.ElementAccessExpression, SyntaxKind.BinaryExpression, SyntaxKind.ParenthesizedExpression, SyntaxKind.NonNullExpression, SyntaxKind.ConditionalExpression, SyntaxKind.ArrayLiteralExpression, SyntaxKind.ObjectLiteralExpression, SyntaxKind.PropertyAssignment, SyntaxKind.NewExpression]);

/** The deepest node of a file and its ancestors, root first; undefined when the file is shallow enough. */
function deepPath(root: ts.Node): ts.Node[] | undefined {
  type Item = { node: ts.Node; depth: number; up?: Item };
  let deepest: Item = { node: root, depth: 0 };
  const stack: Item[] = [deepest];
  for (let it = stack.pop(); it; it = stack.pop()) {
    if (it.depth > deepest.depth) deepest = it;
    const up = it;
    ts.forEachChild(it.node, (c) => void stack.push({ node: c, depth: up.depth + 1, up }));
  }
  if (deepest.depth <= MAX_DEPTH) return undefined;
  const path: ts.Node[] = [];
  for (let it: Item | undefined = deepest; it; it = it.up) path.push(it.node);
  return path.reverse();
}

/**
 * Generated code can chain thousands of calls or join thousands of strings in one expression, which would overflow
 * the call stack and lose the whole scan. Replaces such an expression with `0`, padded so that every other position
 * in the file stays the same. `text` is undefined when the nesting is not one long expression.
 */
function cutDeepExpressions(text: string): { text?: string; lines: number[] } {
  const lines: number[] = [];
  // each level needs at least one of these characters
  if ((text.match(/[.+([{?&|,:]/g)?.length ?? 0) < MAX_DEPTH / 2) return { text, lines };
  for (let round = 0; round < 50; round++) {
    const sf = ts.createSourceFile("x.tsx", text, ts.ScriptTarget.Latest, false, ts.ScriptKind.TSX);
    const path = deepPath(sf);
    if (!path) return { text, lines };
    // the longest run of expression nodes on the way down
    let best = { from: 0, length: 0 };
    for (let i = 0; i < path.length; i++) {
      let j = i;
      while (j < path.length && CHAIN_KINDS.has(path[j].kind) && (j > i || path[j].kind !== SyntaxKind.PropertyAssignment)) j++;
      if (j - i > best.length) best = { from: i, length: j - i };
      i = Math.max(i, j - 1);
    }
    if (best.length < MAX_DEPTH / 4) break;
    const start = path[best.from].getStart(sf);
    const end = path[best.from].end;
    lines.push(sf.getLineAndCharacterOfPosition(start).line + 1);
    text = `${text.slice(0, start)}0${text.slice(start + 1, end).replace(/[^\r\n]/g, " ")}${text.slice(end)}`;
  }
  return { lines: [1] };
}

const packedFiles = new WeakMap<ExtractContext, Unresolved[]>();

/** JS/TS code left out of the project: packed bundles, and expressions nested too deeply. Reported, never silent. */
export function skippedBundles(ctx: ExtractContext): Unresolved[] {
  getProject(ctx);
  return packedFiles.get(ctx) ?? [];
}

const projectCache = new WeakMap<ExtractContext, Project>();

/**
 * One shared, parse-only ts-morph Project per scan (no type checker, no module resolution,
 * no lib files) so ts-http and ts-kafka do not parse every file twice.
 */
export function getProject(ctx: ExtractContext): Project {
  let p = projectCache.get(ctx);
  if (p) return p;
  p = new Project({
    skipAddingFilesFromTsConfig: true,
    skipFileDependencyResolution: true,
    skipLoadingLibFiles: true,
    compilerOptions: { allowJs: true, noResolve: true, noLib: true, types: [], jsx: 1 },
  });
  const packed: Unresolved[] = [];
  packedFiles.set(ctx, packed);
  for (const f of ctx.files) {
    if (!isTsLike(f)) continue;
    try {
      const source = ctx.readText(f);
      if (isPacked(source)) {
        packed.push({ file: ctx.relPath(f), line: 1, reason: BUNDLE_SKIPPED });
        continue;
      }
      const { text, lines } = cutDeepExpressions(source);
      for (const line of lines) packed.push({ file: ctx.relPath(f), line, reason: "expression nested too deeply to analyse" });
      if (text !== undefined) p.createSourceFile(f, text, { overwrite: true });
    } catch {
      /* unreadable file: skip */
    }
  }
  projectCache.set(ctx, p);
  return p;
}

export function tsFiles(ctx: ExtractContext): SourceFile[] {
  const p = getProject(ctx);
  return ctx.files.filter(isTsLike).map((f) => p.getSourceFile(f)).filter((s): s is SourceFile => !!s);
}

// ---------------------------------------------------------------- syntax index

function childrenOf(n: ts.Node): ts.Node[] {
  const out: ts.Node[] = [];
  ts.forEachChild(n, (c) => void out.push(c));
  return out;
}

const indexCache = new WeakMap<SourceFile, Map<SyntaxKind, ts.Node[]>>();

/**
 * Compiler nodes of one kind in a file, in document order (as `getDescendantsOfKind`). The file is walked once for
 * all kinds and all extractors; filter these raw nodes first and `wrapNode` only the ones that matter, because
 * creating ts-morph wrappers costs far more than the walk.
 */
export function rawOfKind(sf: SourceFile, kind: SyntaxKind): readonly ts.Node[] {
  let index = indexCache.get(sf);
  if (!index) {
    const map = new Map<SyntaxKind, ts.Node[]>();
    // own stack: thousands of chained calls or joined strings nest deeper than the JS call stack allows
    const stack: ts.Node[] = childrenOf(sf.compilerNode).reverse();
    for (let n = stack.pop(); n; n = stack.pop()) {
      const l = map.get(n.kind);
      if (l) l.push(n);
      else map.set(n.kind, [n]);
      const children = childrenOf(n);
      for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]);
    }
    indexCache.set(sf, (index = map));
  }
  return index.get(kind) ?? [];
}

/** The ts-morph node of a compiler node of `sf` (the same object every other ts-morph call returns). */
export function wrapNode(sf: SourceFile, raw: ts.Node): Node {
  // `_getNodeFromCompilerNode` is what getDescendantsOfKind uses; the public API has no direct equivalent
  const wrap = (sf as unknown as { _getNodeFromCompilerNode?: (n: ts.Node) => Node })._getNodeFromCompilerNode;
  if (typeof wrap === "function") return wrap.call(sf, raw);
  return sf.getDescendantsOfKind(raw.kind).find((n) => n.compilerNode === raw)!;
}

/** `sf.getDescendantsOfKind(kind)` over the shared index, optionally filtered before wrapping. */
export function nodesOfKind<K extends SyntaxKind>(sf: SourceFile, kind: K, keep?: (n: ts.Node) => boolean): KindToNodeMappings[K][] {
  const raw = rawOfKind(sf, kind);
  return (keep ? raw.filter(keep) : raw).map((n) => wrapNode(sf, n) as KindToNodeMappings[K]);
}

export function locOf(ctx: ExtractContext, node: Node): SourceLocation {
  const sf = node.getSourceFile();
  // the compiler's cached line map: ts-morph's getLineAndColumnAtPos rescans the file on every call
  const { line, character } = sf.compilerNode.getLineAndCharacterOfPosition(node.getStart());
  return { repo: ctx.repo, file: ctx.relPath(sf.getFilePath()), line: line + 1, column: character + 1 };
}

export function serviceNode(service: string, loc: SourceLocation): CallNode {
  return { id: `service:${service}`, kind: "service", label: service, service, confidence: "exact", locations: [loc] };
}

// ---------------------------------------------------------------- env files

/**
 * Nearest config value for `name` as seen from `fromFile` (Phase 1 API; now backed by the M3
 * config/IaC resolver, see src/resolvers/config.ts for precedence).
 */
export function lookupEnv(ctx: ExtractContext, fromFile: string, name: string): { value: string; file: string } | undefined {
  const hit = getConfig(ctx).lookup(name, fromFile);
  return hit ? { value: hit.value, file: hit.file } : undefined;
}

/** Sorted unique evidence of a Resolved, or undefined when there is none (for CallEdge.resolvedFrom). */
export function evidenceOf(...rs: (Resolved | undefined)[]): string[] | undefined {
  const all = [...new Set(rs.flatMap((r) => r?.evidence ?? []))].sort();
  return all.length ? all : undefined;
}

/**
 * Apply a config hit for `name` to `out`. env/compose => note + evidence (inferred);
 * k8s/terraform => evidence only (exact-eligible); conflicts or a value from another workload's env
 * => extra note (at most inferred).
 */
export function applyConfigHit(ctx: ExtractContext, out: Resolved, name: string, fromFile: string, label: (file: string) => string): boolean {
  const cfg = getConfig(ctx);
  const hit = cfg.lookup(name, fromFile);
  if (!hit) return false;
  out.text += hit.value;
  out.evidence!.push(`${hit.file}:${hit.line}`);
  if (hit.kind === "env" || hit.kind === "compose") out.notes.push(label(hit.file));
  if (hit.foreignWorkloads?.length) out.notes.push(`${name} taken from another workload's env (${hit.foreignWorkloads.join(", ")})`);
  if (hit.conflicts.length) {
    const files = [...new Set([hit.file, ...hit.conflicts.map((c) => c.file)])].sort();
    out.notes.push(`conflicting values for ${name} (${files.join(", ")})`);
  }
  return true;
}

// ------------------------------------------------------------ value resolver

export interface Resolved {
  /** Resolved text; unresolvable sub-expressions are embedded as `${name}` placeholders. */
  text: string;
  /** How the value was derived (empty => pure literal). */
  notes: string[];
  /** Reasons a sub-expression could not be resolved (non-empty => placeholders in text). */
  problems: string[];
  /**
   * Phase 2 (M3): config/IaC evidence as `relFile:line` strings. Contract: env/compose hits push a
   * `note` AND evidence (=> inferred); k8s/terraform hits push evidence only, no note (=> exact-eligible).
   * Consumers copy sorted unique evidence into CallEdge.resolvedFrom.
   */
  evidence?: string[];
}

export function unwrap(n: Node): Node {
  for (;;) {
    if (Node.isParenthesizedExpression(n) || Node.isAsExpression(n) || Node.isNonNullExpression(n) || Node.isSatisfiesExpression(n) || Node.isTypeAssertion(n)) n = n.getExpression();
    else return n;
  }
}

function placeholderName(n: Node): string {
  n = unwrap(n);
  if (Node.isIdentifier(n)) return n.getText();
  if (Node.isPropertyAccessExpression(n)) return n.getName();
  return "param";
}

/** Source file a relative module specifier points to (`./x`, `./x.js`, `./x/index`), else undefined. */
export function importedSourceFile(ctx: ExtractContext, sf: SourceFile, spec: string): SourceFile | undefined {
  if (!spec.startsWith(".")) return undefined;
  return sourceFileAt(ctx, resolve(dirname(sf.getFilePath()), spec));
}

/** Source file for an absolute module path without (or with a JS) extension, trying the usual extensions and `index` files. */
export function sourceFileAt(ctx: ExtractContext, abs: string): SourceFile | undefined {
  const base = abs.replace(/\.(?:[cm]?js|jsx)$/, "");
  const p = getProject(ctx);
  const exts = [".ts", ".tsx", ".js", ".jsx", ".mts", ".cts", ".mjs", ".cjs"];
  for (const c of [base, ...exts.map((e) => base + e), ...exts.map((e) => join(base, "index" + e))]) {
    const f = p.getSourceFile(c);
    if (f) return f;
  }
  return undefined;
}

/** Is an exported `let`/`var` assigned again in its own file? */
function reassigned(sf: SourceFile, d: import("ts-morph").VariableDeclaration): boolean {
  const list = d.getParent();
  if (Node.isVariableDeclarationList(list) && list.getDeclarationKind() === "const") return false;
  const name = d.getName();
  return rawOfKind(sf, SyntaxKind.BinaryExpression).some((b) => ts.isBinaryExpression(b) && b.operatorToken.kind >= SyntaxKind.FirstAssignment && b.operatorToken.kind <= SyntaxKind.LastAssignment && ts.isIdentifier(b.left) && b.left.text === name);
}

function findConst(ctx: ExtractContext, ident: Node, name: string, depth: number): { init: Node; note: string } | undefined {
  for (let a: Node | undefined = ident.getParent(); a; a = a.getParent()) {
    if (Node.isBlock(a) || Node.isSourceFile(a) || Node.isModuleBlock(a)) {
      const d = a.getVariableDeclaration(name);
      if (d) {
        if (!Node.isIdentifier(d.getNameNode())) return undefined; // destructuring: see findEnvBinding
        const list = d.getParent();
        if (Node.isVariableDeclarationList(list) && list.getDeclarationKind() === "const" && d.getInitializer()) {
          return { init: d.getInitializer()!, note: `const ${name}` };
        }
        return undefined; // let/var: not a constant
      }
    }
  }
  // imported constant from a relative module
  const sf = ident.getSourceFile();
  if (depth < 4) {
    for (const imp of sf.getImportDeclarations()) {
      for (const spec of imp.getNamedImports()) {
        if ((spec.getAliasNode()?.getText() ?? spec.getName()) !== name) continue;
        const target = importedSourceFile(ctx, sf, specifierOf(imp));
        const d = target?.getVariableDeclaration(spec.getName());
        if (target && d && d.getInitializer() && !reassigned(target, d)) return { init: d.getInitializer()!, note: `imported const ${name} (${ctx.relPath(target.getFilePath())})` };
      }
    }
  }
  return undefined;
}

export function propertyOf(obj: Node, name: string): Node | undefined {
  const o = unwrap(obj);
  if (!Node.isObjectLiteralExpression(o)) return undefined;
  const p = o.getProperty(name);
  if (!p) return undefined;
  if (Node.isPropertyAssignment(p)) return p.getInitializer();
  if (Node.isShorthandPropertyAssignment(p)) return p.getNameNode();
  return undefined;
}

/** Resolve an expression to a (possibly templated) string. Never throws; failures become `problems`. */
export function resolveString(ctx: ExtractContext, expr: Node, depth = 0): Resolved {
  const out: Resolved = { text: "", notes: [], problems: [], evidence: [] };
  const fail = (reason: string) => {
    out.text += "${" + placeholderName(expr) + "}";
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
  const n = unwrap(expr);

  if (Node.isStringLiteral(n) || Node.isNoSubstitutionTemplateLiteral(n)) {
    out.text = n.getLiteralText();
    return out;
  }
  if (Node.isTemplateExpression(n)) {
    out.text = n.getHead().getLiteralText();
    for (const span of n.getTemplateSpans()) {
      merge(resolveString(ctx, span.getExpression(), depth + 1));
      out.text += span.getLiteral().getLiteralText();
    }
    return out;
  }
  if (Node.isBinaryExpression(n)) {
    const op = n.getOperatorToken().getKind();
    if (op === SyntaxKind.PlusToken) {
      merge(resolveString(ctx, n.getLeft(), depth + 1));
      merge(resolveString(ctx, n.getRight(), depth + 1));
      return out;
    }
    if (op === SyntaxKind.BarBarToken || op === SyntaxKind.QuestionQuestionToken) {
      const l = resolveString(ctx, n.getLeft(), depth + 1);
      if (l.problems.length === 0) return l;
      const r = resolveString(ctx, n.getRight(), depth + 1);
      if (r.problems.length === 0) {
        r.notes.push("fallback default used");
        return r;
      }
      return l;
    }
    return fail("unsupported binary expression");
  }
  // process.env.X / process.env["X"]
  const envName = envNameOf(n);
  if (envName) {
    if (applyConfigHit(ctx, out, envName, n.getSourceFile().getFilePath(), (f) => `process.env.${envName} from ${f}`)) return out;
    return fail(`unresolved env var: ${envName}`);
  }
  // config.get("X") / configService.get<string>("X") / this.configService.getOrThrow("X")
  const cfgKey = configKeyOf(ctx, n, depth);
  if (cfgKey) {
    const from = n.getSourceFile().getFilePath();
    const label = (f: string) => `config ${cfgKey} from ${f}`;
    if (applyConfigHit(ctx, out, cfgKey, from, label)) return out;
    const up = cfgKey.replace(/([a-z0-9])([A-Z])/g, "$1_$2").replace(/[^A-Za-z0-9]+/g, "_").toUpperCase();
    if (up !== cfgKey && applyConfigHit(ctx, out, up, from, label)) return out;
    return fail(`unresolved env var: ${cfgKey}`);
  }
  if (Node.isIdentifier(n)) {
    const c = findConst(ctx, n, n.getText(), depth);
    if (!c) {
      // const { X } = process.env  /  const { Y: X = "dflt" } = process.env
      const b = findEnvBinding(n, n.getText());
      if (b) {
        if (applyConfigHit(ctx, out, b.envName, n.getSourceFile().getFilePath(), (f) => `process.env.${b.envName} from ${f}`)) return out;
        if (b.dflt) {
          const r = resolveString(ctx, b.dflt, depth + 1);
          if (r.problems.length === 0) {
            r.notes.push("fallback default used");
            return r;
          }
        }
        return fail(`unresolved env var: ${b.envName}`);
      }
      return fail(`identifier ${n.getText()} is not a resolvable const`);
    }
    const r = resolveString(ctx, c.init, depth + 1);
    out.text = r.text;
    out.notes.push(c.note, ...r.notes);
    out.problems.push(...r.problems);
    out.evidence!.push(...(r.evidence ?? []));
    return out;
  }
  if (Node.isPropertyAccessExpression(n) || Node.isElementAccessExpression(n)) {
    // CONFIG.a.b  or  Enum.MEMBER
    const path: string[] = [];
    let cur: Node = n;
    while (true) {
      const c = unwrap(cur);
      if (Node.isPropertyAccessExpression(c)) {
        path.unshift(c.getName());
        cur = c.getExpression();
      } else if (Node.isElementAccessExpression(c) && c.getArgumentExpression() && Node.isStringLiteral(c.getArgumentExpression()!)) {
        path.unshift((c.getArgumentExpression() as import("ts-morph").StringLiteral).getLiteralText());
        cur = c.getExpression();
      } else {
        cur = c;
        break;
      }
    }
    if (Node.isIdentifier(cur)) {
      const rootName = cur.getText();
      const en = cur.getSourceFile().getEnum(rootName);
      if (en && path.length === 1) {
        const v = en.getMember(path[0])?.getValue();
        if (typeof v === "string") {
          out.text = v;
          out.notes.push(`enum ${rootName}.${path[0]}`);
          return out;
        }
      }
      const c = findConst(ctx, cur, rootName, depth);
      if (c) {
        let node: Node | undefined = c.init;
        for (const seg of path) node = node ? propertyOf(node, seg) : undefined;
        if (node) {
          const r = resolveString(ctx, node, depth + 1);
          out.text = r.text;
          out.notes.push(`const ${rootName}.${path.join(".")}`, ...r.notes);
          out.problems.push(...r.problems);
          out.evidence!.push(...(r.evidence ?? []));
          return out;
        }
      }
    }
    return fail(`cannot resolve ${n.getText().slice(0, 60)}`);
  }
  return fail(`unsupported expression (${n.getKindName()})`);
}

function envNameOf(n: Node): string | undefined {
  if (Node.isPropertyAccessExpression(n) && n.getExpression().getText() === "process.env") return n.getName();
  if (Node.isElementAccessExpression(n) && n.getExpression().getText() === "process.env") {
    const a = n.getArgumentExpression();
    if (a && Node.isStringLiteral(a)) return a.getLiteralText();
  }
  return undefined;
}

const CONFIG_RECEIVER = /config(?:Service)?$|^(?:conf|cfg|settings)$/i;

/** Key of a `config.get("X")`-style call (NestJS ConfigService / convict / node-config), else undefined. */
function configKeyOf(ctx: ExtractContext, n: Node, depth: number): string | undefined {
  if (!Node.isCallExpression(n)) return undefined;
  const callee = n.getExpression();
  if (!Node.isPropertyAccessExpression(callee) || !/^(?:get|getOrThrow)$/.test(callee.getName())) return undefined;
  const recv = unwrap(callee.getExpression());
  const recvName = Node.isIdentifier(recv) ? recv.getText() : Node.isPropertyAccessExpression(recv) ? recv.getName() : "";
  if (!CONFIG_RECEIVER.test(recvName)) return undefined;
  const arg = n.getArguments()[0];
  if (!arg) return undefined;
  const r = resolveString(ctx, arg, depth + 1);
  return r.problems.length === 0 && r.text ? r.text : undefined;
}

/** `const { X } = process.env` (or `{ Y: X = d }`) in scope of `ident`. */
function findEnvBinding(ident: Node, name: string): { envName: string; dflt?: Node } | undefined {
  for (let a: Node | undefined = ident.getParent(); a; a = a.getParent()) {
    if (!(Node.isBlock(a) || Node.isSourceFile(a) || Node.isModuleBlock(a))) continue;
    for (const st of a.getStatements()) {
      if (!Node.isVariableStatement(st)) continue;
      for (const d of st.getDeclarations()) {
        const pat = d.getNameNode();
        const init = d.getInitializer();
        if (!Node.isObjectBindingPattern(pat) || !init || unwrap(init).getText() !== "process.env") continue;
        for (const el of pat.getElements()) {
          if (el.getName() !== name || el.getDotDotDotToken()) continue;
          const prop = el.getPropertyNameNode();
          const envName = prop ? (Node.isStringLiteral(prop) ? prop.getLiteralText() : prop.getText()) : name;
          return { envName, dflt: el.getInitializer() };
        }
      }
    }
  }
  return undefined;
}

/** Resolve an array of strings (literal array, or identifier/property bound to one). */
export function resolveStringList(ctx: ExtractContext, expr: Node, depth = 0): Resolved[] | undefined {
  let n = unwrap(expr);
  const notes: string[] = [];
  if (Node.isIdentifier(n) && depth < 4) {
    const c = findConst(ctx, n, n.getText(), depth);
    if (!c) return undefined;
    notes.push(c.note);
    n = unwrap(c.init);
  }
  if (!Node.isArrayLiteralExpression(n)) return undefined;
  return n.getElements().map((e) => {
    const r = resolveString(ctx, e, depth + 1);
    r.notes.unshift(...notes);
    return r;
  });
}

export { SyntaxKind, Node, ts };

/** Module an import or export names, "" when it names none. ts-morph throws on a half-written `import x from ;`. */
export function specifierOf(d: { compilerNode: { moduleSpecifier?: { kind: SyntaxKind } } }): string {
  const s = d.compilerNode.moduleSpecifier as { kind: SyntaxKind; text?: string } | undefined;
  return s?.kind === SyntaxKind.StringLiteral ? (s.text ?? "") : "";
}
