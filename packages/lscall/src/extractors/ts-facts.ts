import type { ArrayLiteralExpression, CallExpression, NewExpression, ObjectLiteralExpression, SourceFile } from "ts-morph";
import type { SourceLocation } from "../core/types.js";
import type { ExtractContext } from "./types.js";
import type { ArgView, LangBindingFact, MatchFileFacts } from "./languages/types.js";
import { Node, SyntaxKind, locOf, propertyOf, resolveString, tsFiles, type Resolved } from "./ts-shared.js";

/**
 * Shared, generic TS/JS fact extractor (Phase 2, M2). Parse-only (no type checker): it tracks how
 * local identifiers relate to imported modules so declarative consumers (the rule matcher, later
 * phases) can ask "which SDK client is this call made on?" without re-walking the AST.
 *
 * Per file it produces, in document order:
 * - `imports`   — ES `import` (default / named / namespace / side-effect), `import x = require()`,
 *                 `require("m")` (plain, destructured, `.prop`), and `await import("m")`.
 * - `bindings`  — local identifiers (or `this.x` class fields) bound to an import:
 *     (a) the imported name itself (`origin: "import"`),
 *     (b) `const x = new Imported(...)`                       (`origin: "new"`),
 *     (c) `const x = Imported(...)` / `Imported.factory(...)` / `ns.Imported(...)` / `await` of those,
 *         `require("m")(...)`                                    (`origin: "factory"`),
 *     (d) `const db = client.db("x")` / `const users = db.users` (`origin: "derived"`, inherits
 *         module, importedName, ctorName and ctorArgs of the root binding),
 *     (e) round 4: `class User extends Model {}` where `Model` resolves to an import (or another such
 *         class) -> `User` (`origin: "class"`, ctorName = base simple name, className, classProps from
 *         `static x = ...`, `@Table({...})` and `User.init(attrs, {...})`); bindings derived from it
 *         keep className/classProps,
 *     plus plain aliases `const c = client` (`origin: "alias"`), `this.x = <init>` assignments,
 *     class field initialisers (`private s3 = new S3Client()` -> `this.s3`) and `x = <init>`
 *     assignments to an earlier `let x`.
 *   Scoping is lexical-lite: a binding lives in the nearest enclosing block / source file (class for
 *   `this.x`); lookups walk outwards and a non-bound declaration of the same name shadows outer ones.
 * - `creations` — binding-creating `new`/factory calls ((b),(c)) plus unassigned `new Imported(...)`
 *                 expressions (e.g. `export default new Queue("x")`). Used by `on: new` rules.
 * - `calls`     — every CallExpression / NewExpression whose callee chain is rooted at a binding (or a
 *                 bare `require("m")`). `calleePath` is the chain after the root, passing through
 *                 intermediate calls: `client.db("x").collection("u").find()` -> ["db","collection","find"].
 *
 * Results are cached per ExtractContext (WeakMap), so several consumers share one walk.
 */

export interface ImportFact {
  module: string;
  kind: "default" | "named" | "namespace" | "require" | "side-effect" | "dynamic";
  /** Local identifier, when the import introduces one. */
  local?: string;
  /** "default" | "*" | the exported name. */
  importedName: string;
  node: Node;
  loc: SourceLocation;
}

export interface BindingFact {
  /** Local name, or `this.<field>` for class fields. */
  name: string;
  module: string;
  importedName: string;
  /** Class / factory name used to create the binding (named "ctorName" to avoid Object#constructor). */
  ctorName?: string;
  /** Arguments of the creating `new` / factory call (empty for plain imports). */
  ctorArgs: Node[];
  origin: "import" | "new" | "factory" | "derived" | "alias" | "class";
  /** Round 4 model classes: declared class name (class bindings and bindings derived from them). */
  className?: string;
  /** Round 4 model classes: table options (static props, `X.init(_, opts)`, `@Table(opts)`) -> value node. */
  classProps?: Map<string, Node>;
  /** The declaration / assignment / import node that introduced the binding. */
  node: Node;
}

export interface CreationFact {
  module: string;
  importedName: string;
  ctorName?: string;
  args: Node[];
  isNew: boolean;
  node: CallExpression | NewExpression;
  loc: SourceLocation;
  /** The binding created, if the expression initialises one. */
  binding?: BindingFact;
}

export interface CallFact {
  /** Root identifier as written (`stripe`, `this.s3`, `require(stripe)`). */
  root: string;
  binding: BindingFact;
  calleePath: string[];
  args: Node[];
  isNew: boolean;
  node: CallExpression | NewExpression;
  loc: SourceLocation;
}

export interface FileFacts {
  /** Absolute path. */
  file: string;
  rel: string;
  service: string;
  sourceFile: SourceFile;
  imports: ImportFact[];
  bindings: BindingFact[];
  creations: CreationFact[];
  calls: CallFact[];
}

export interface TsFacts {
  files: FileFacts[];
}

const cache = new WeakMap<ExtractContext, TsFacts>();

export function getTsFacts(ctx: ExtractContext): TsFacts {
  let f = cache.get(ctx);
  if (!f) {
    f = { files: tsFiles(ctx).map((sf) => fileFacts(ctx, sf)) };
    cache.set(ctx, f);
  }
  return f;
}

// ------------------------------------------------------------------ helpers

function unwrap(n: Node): Node {
  for (;;) {
    if (
      Node.isParenthesizedExpression(n) ||
      Node.isAsExpression(n) ||
      Node.isNonNullExpression(n) ||
      Node.isSatisfiesExpression(n) ||
      Node.isTypeAssertion(n) ||
      Node.isAwaitExpression(n)
    )
      n = n.getExpression();
    else return n;
  }
}

/** `require("m")` / `import("m")` -> "m". */
function requireModule(n: Node): string | undefined {
  n = unwrap(n);
  if (!Node.isCallExpression(n)) return undefined;
  const callee = n.getExpression();
  const isReq = Node.isIdentifier(callee) && callee.getText() === "require";
  const isDyn = callee.getKind() === SyntaxKind.ImportKeyword;
  if (!isReq && !isDyn) return undefined;
  const a = n.getArguments()[0];
  if (a && (Node.isStringLiteral(a) || Node.isNoSubstitutionTemplateLiteral(a))) return a.getLiteralText();
  return undefined;
}

function isScope(n: Node): boolean {
  return Node.isBlock(n) || Node.isSourceFile(n) || Node.isModuleBlock(n) || Node.isCaseBlock(n);
}

function scopeOf(n: Node): Node {
  for (let a = n.getParent(); a; a = a.getParent()) if (isScope(a)) return a;
  return n.getSourceFile();
}

function classOf(n: Node): Node | undefined {
  for (let a = n.getParent(); a; a = a.getParent()) if (Node.isClassDeclaration(a) || Node.isClassExpression(a)) return a;
  return undefined;
}

// ------------------------------------------------------------------ per-file extraction

function fileFacts(ctx: ExtractContext, sf: SourceFile): FileFacts {
  const file = sf.getFilePath();
  const imports: ImportFact[] = [];
  const bindings: BindingFact[] = [];
  const creations: CreationFact[] = [];
  const calls: CallFact[] = [];
  /** scope node (block/sourcefile/class) -> name -> binding (null = shadowing non-binding declaration) */
  const scopes = new Map<Node, Map<string, BindingFact | null>>();
  const creationNodes = new Set<Node>();
  /** require()/import() calls already represented by a binding import fact. */
  const consumedRequires = new Set<Node>();

  const setScoped = (scope: Node, name: string, b: BindingFact | null) => {
    let m = scopes.get(scope);
    if (!m) scopes.set(scope, (m = new Map()));
    m.set(name, b);
    if (b) bindings.push(b);
  };
  const lookup = (site: Node, name: string): BindingFact | undefined => {
    if (name.startsWith("this.")) {
      const cls = classOf(site);
      return (cls && scopes.get(cls)?.get(name)) || undefined;
    }
    for (let a: Node | undefined = site; a; a = a.getParent()) {
      if (!isScope(a)) continue;
      const m = scopes.get(a);
      if (m && m.has(name)) return m.get(name) ?? undefined;
    }
    return undefined;
  };
  /** Scope holding the declaration of `name` visible from `site` (for `x = ...` re-assignment). */
  const declScope = (site: Node, name: string): Node | undefined => {
    for (let a: Node | undefined = site; a; a = a.getParent()) if (isScope(a) && scopes.get(a)?.has(name)) return a;
    return undefined;
  };
  const addImport = (module: string, kind: ImportFact["kind"], importedName: string, node: Node, local?: string) => {
    imports.push({ module, kind, importedName, node, loc: locOf(ctx, node), ...(local !== undefined ? { local } : {}) });
    if (local !== undefined) setScoped(sf, local, { name: local, module, importedName, ctorArgs: [], origin: "import", node });
  };

  // ---- ES imports
  for (const d of sf.getImportDeclarations()) {
    if (d.isTypeOnly()) continue;
    const module = d.getModuleSpecifierValue();
    const def = d.getDefaultImport();
    const ns = d.getNamespaceImport();
    const named = d.getNamedImports().filter((n) => !n.isTypeOnly());
    if (!def && !ns && d.getNamedImports().length === 0 && !d.getImportClause()) addImport(module, "side-effect", "*", d);
    if (def) addImport(module, "default", "default", d, def.getText());
    if (ns) addImport(module, "namespace", "*", d, ns.getText());
    for (const n of named) addImport(module, "named", n.getName(), d, n.getAliasNode()?.getText() ?? n.getName());
  }
  for (const d of sf.getDescendantsOfKind(SyntaxKind.ImportEqualsDeclaration)) {
    const ref = d.getModuleReference();
    if (Node.isExternalModuleReference(ref)) {
      const e = ref.getExpression();
      if (e && Node.isStringLiteral(e)) addImport(e.getLiteralText(), "require", "default", d, d.getName());
    }
  }

  // ---- chain resolution
  interface Chain {
    binding: BindingFact;
    path: string[];
    root: string;
  }
  const resolveChain = (expr: Node): Chain | undefined => {
    const path: string[] = [];
    let cur = unwrap(expr);
    for (;;) {
      if (Node.isPropertyAccessExpression(cur)) {
        path.unshift(cur.getName());
        cur = unwrap(cur.getExpression());
      } else if (Node.isElementAccessExpression(cur)) {
        const a = cur.getArgumentExpression();
        if (!a || !(Node.isStringLiteral(a) || Node.isNoSubstitutionTemplateLiteral(a))) return undefined;
        path.unshift(a.getLiteralText());
        cur = unwrap(cur.getExpression());
      } else if (Node.isCallExpression(cur) && requireModule(cur) === undefined) {
        cur = unwrap(cur.getExpression());
      } else break;
    }
    if (Node.isIdentifier(cur)) {
      const b = lookup(cur, cur.getText());
      return b ? { binding: b, path, root: cur.getText() } : undefined;
    }
    if (cur.getKind() === SyntaxKind.ThisKeyword && path.length > 0) {
      const name = `this.${path[0]}`;
      const b = lookup(cur, name);
      return b ? { binding: b, path: path.slice(1), root: name } : undefined;
    }
    const m = requireModule(cur);
    if (m !== undefined && Node.isCallExpression(cur) && cur.getExpression().getText() === "require") {
      return { binding: { name: `require(${m})`, module: m, importedName: "default", ctorArgs: [], origin: "import", node: cur }, path, root: `require(${m})` };
    }
    return undefined;
  };

  type Init = Omit<BindingFact, "name" | "node"> & { creation?: CallExpression | NewExpression };
  const analyzeInit = (init: Node): Init | undefined => {
    const e = unwrap(init);
    if (Node.isNewExpression(e) || Node.isCallExpression(e)) {
      const callee = unwrap(e.getExpression());
      const args = e.getArguments() as Node[];
      const isNew = Node.isNewExpression(e);
      const rm = requireModule(callee);
      if (rm !== undefined) return { module: rm, importedName: "default", ctorArgs: args, origin: isNew ? "new" : "factory", creation: e };
      const r = resolveChain(callee);
      if (!r) return undefined;
      const b = r.binding;
      if (b.origin === "import") {
        const ctorName = r.path.length ? r.path[r.path.length - 1] : b.importedName === "default" || b.importedName === "*" ? r.root : b.importedName;
        return { module: b.module, importedName: b.importedName, ctorName, ctorArgs: args, origin: isNew ? "new" : "factory", creation: e };
      }
      return { module: b.module, importedName: b.importedName, ...(b.ctorName !== undefined ? { ctorName: b.ctorName } : {}), ctorArgs: b.ctorArgs, origin: "derived", ...classFields(b) };
    }
    if (Node.isIdentifier(e) || Node.isPropertyAccessExpression(e) || Node.isElementAccessExpression(e)) {
      const r = resolveChain(e);
      if (!r) return undefined;
      const b = r.binding;
      if (r.path.length === 0) return { module: b.module, importedName: b.importedName, ...(b.ctorName !== undefined ? { ctorName: b.ctorName } : {}), ctorArgs: b.ctorArgs, origin: b.origin === "import" ? "import" : "alias", ...classFields(b) };
      if (b.origin === "import") return { module: b.module, importedName: r.path[r.path.length - 1], ctorArgs: [], origin: "import" }; // const Queue = bullmq.Queue
      return { module: b.module, importedName: b.importedName, ...(b.ctorName !== undefined ? { ctorName: b.ctorName } : {}), ctorArgs: b.ctorArgs, origin: "derived", ...classFields(b) };
    }
    return undefined;
  };

  /** Model-class fields to carry over to a binding derived from `b` (none for ordinary bindings). */
  const classFields = (b: BindingFact): Pick<BindingFact, "className" | "classProps"> =>
    b.className !== undefined ? { className: b.className, ...(b.classProps ? { classProps: b.classProps } : {}) } : {};
  /** Object-literal properties (name -> value) merged into a class's options. */
  const mergeProps = (into: Map<string, Node>, obj: Node | undefined) => {
    const o = obj ? unwrap(obj) : undefined;
    if (!o || !Node.isObjectLiteralExpression(o)) return;
    for (const p of o.getProperties()) {
      if (Node.isPropertyAssignment(p) && !Node.isComputedPropertyName(p.getNameNode())) {
        const k = p.getNameNode();
        const key = Node.isStringLiteral(k) ? k.getLiteralText() : k.getText();
        if (!into.has(key)) into.set(key, p.getInitializerOrThrow());
      }
    }
  };
  /** (e) `class X extends <bound import | model class>` -> class binding. */
  const bindClass = (cls: import("ts-morph").ClassDeclaration) => {
    const name = cls.getName();
    const ext = cls.getExtends();
    if (!name || !ext) return;
    const r = resolveChain(ext.getExpression());
    if (!r) return;
    const b = r.binding;
    let base: Omit<BindingFact, "name" | "node" | "ctorArgs" | "origin" | "className" | "classProps">;
    if (b.origin === "import") {
      const ctorName = r.path.length ? r.path[r.path.length - 1] : b.importedName === "default" || b.importedName === "*" ? r.root : b.importedName;
      base = { module: b.module, importedName: b.importedName, ctorName };
    } else if (b.origin === "class" && r.path.length === 0) {
      base = { module: b.module, importedName: b.importedName, ...(b.ctorName !== undefined ? { ctorName: b.ctorName } : {}) };
    } else return;
    const props = new Map<string, Node>();
    for (const d of cls.getDecorators()) if (["Table", "Entity"].includes(d.getName())) mergeProps(props, d.getArguments()[0]);
    for (const pd of cls.getStaticProperties()) {
      if (!Node.isPropertyDeclaration(pd)) continue;
      const init = pd.getInitializer();
      if (init && Node.isIdentifier(pd.getNameNode()) && !props.has(pd.getName())) props.set(pd.getName(), init);
    }
    setScoped(scopeOf(cls), name, { name, ...base, ctorArgs: [], origin: "class", className: name, classProps: props, node: cls });
  };

  const bindInit = (scope: Node, name: string, init: Node, node: Node, shadowOnFail = true) => {
    const a = analyzeInit(init);
    if (!a) {
      if (shadowOnFail) setScoped(scope, name, null);
      return;
    }
    const { creation, ...rest } = a;
    const b: BindingFact = { name, ...rest, node };
    setScoped(scope, name, b);
    if (creation) {
      creationNodes.add(creation);
      creations.push({ module: b.module, importedName: b.importedName, ...(b.ctorName !== undefined ? { ctorName: b.ctorName } : {}), args: b.ctorArgs, isNew: Node.isNewExpression(creation), node: creation, loc: locOf(ctx, creation), binding: b });
    }
  };

  // ---- pass 1: declarations & assignments, in document order (so derived chains see their roots)
  const callNodes: (CallExpression | NewExpression)[] = [];
  sf.forEachDescendant((n) => {
    if (Node.isCallExpression(n) || Node.isNewExpression(n)) callNodes.push(n);
    if (Node.isClassDeclaration(n)) bindClass(n);
    else if (Node.isCallExpression(n)) {
      // round 4: `User.init(attrs, { tableName })` adds options to a model class
      const callee = unwrap(n.getExpression());
      if (Node.isPropertyAccessExpression(callee) && callee.getName() === "init" && Node.isIdentifier(callee.getExpression())) {
        const b = lookup(callee, callee.getExpression().getText());
        if (b?.origin === "class" && b.classProps) mergeProps(b.classProps, n.getArguments()[1]);
      }
    }
    if (Node.isVariableDeclaration(n)) {
      const scope = scopeOf(n);
      const nameNode = n.getNameNode();
      const init = n.getInitializer();
      if (Node.isIdentifier(nameNode)) {
        const name = nameNode.getText();
        const rm = init ? requireModule(init) : undefined;
        if (init && rm !== undefined) {
          consumedRequires.add(unwrap(init));
          const isDyn = unwrap(init).getFirstChild()?.getKind() === SyntaxKind.ImportKeyword;
          imports.push({ module: rm, kind: isDyn ? "dynamic" : "require", importedName: isDyn ? "*" : "default", local: name, node: n, loc: locOf(ctx, n) });
          setScoped(scope, name, { name, module: rm, importedName: isDyn ? "*" : "default", ctorArgs: [], origin: "import", node: n });
          return;
        }
        // const Queue = require("bullmq").Queue
        const ui = init ? unwrap(init) : undefined;
        if (ui && Node.isPropertyAccessExpression(ui)) {
          const m = requireModule(ui.getExpression());
          if (m !== undefined) {
            consumedRequires.add(unwrap(ui.getExpression()));
            imports.push({ module: m, kind: "require", importedName: ui.getName(), local: name, node: n, loc: locOf(ctx, n) });
            setScoped(scope, name, { name, module: m, importedName: ui.getName(), ctorArgs: [], origin: "import", node: n });
            return;
          }
        }
        if (init) bindInit(scope, name, init, n);
        else setScoped(scope, name, null);
      } else if (Node.isObjectBindingPattern(nameNode)) {
        const m = init ? requireModule(init) : undefined;
        if (m !== undefined) {
          consumedRequires.add(unwrap(init!));
          const isDyn = unwrap(init!).getFirstChild()?.getKind() === SyntaxKind.ImportKeyword;
          for (const el of nameNode.getElements()) {
            const local = el.getNameNode().getText();
            const imported = el.getPropertyNameNode()?.getText() ?? local;
            imports.push({ module: m, kind: isDyn ? "dynamic" : "require", importedName: imported, local, node: n, loc: locOf(ctx, n) });
            setScoped(scope, local, { name: local, module: m, importedName: imported, ctorArgs: [], origin: "import", node: n });
          }
        } else {
          for (const el of nameNode.getElements()) setScoped(scope, el.getNameNode().getText(), null);
        }
      }
    } else if (Node.isBinaryExpression(n) && n.getOperatorToken().getKind() === SyntaxKind.EqualsToken) {
      const left = unwrap(n.getLeft());
      if (Node.isPropertyAccessExpression(left) && left.getExpression().getKind() === SyntaxKind.ThisKeyword) {
        const cls = classOf(n);
        if (cls) bindInit(cls, `this.${left.getName()}`, n.getRight(), n);
      } else if (Node.isIdentifier(left)) {
        // `x = <init>` re-assigning an earlier declaration: only ever upgrades (never clears) a binding
        const name = left.getText();
        const scope = declScope(n, name);
        if (scope && scopes.get(scope)!.get(name)?.origin !== "import") bindInit(scope, name, n.getRight(), n, false);
      }
    } else if (Node.isPropertyDeclaration(n) && !n.isStatic()) {
      const init = n.getInitializer();
      const cls = n.getParent();
      if (init && cls && Node.isIdentifier(n.getNameNode())) bindInit(cls, `this.${n.getName()}`, init, n);
    }
  });

  // bare require("m") / import("m") not bound to anything -> side-effect style import facts
  for (const c of callNodes) {
    const m = requireModule(c);
    if (m === undefined || consumedRequires.has(c)) continue;
    imports.push({ module: m, kind: c.getExpression().getText() === "require" ? "require" : "dynamic", importedName: "*", node: c, loc: locOf(ctx, c) });
  }

  // ---- pass 2: calls and unassigned creations
  for (const c of callNodes) {
    if (requireModule(c) !== undefined) continue;
    const r = resolveChain(c.getExpression());
    if (!r) continue;
    const isNew = Node.isNewExpression(c);
    const args = c.getArguments() as Node[];
    const loc = locOf(ctx, c);
    calls.push({ root: r.root, binding: r.binding, calleePath: r.path, args, isNew, node: c, loc });
    if (isNew && !creationNodes.has(c) && r.binding.origin === "import") {
      const b = r.binding;
      const ctorName = r.path.length ? r.path[r.path.length - 1] : b.importedName === "default" || b.importedName === "*" ? r.root : b.importedName;
      creationNodes.add(c);
      creations.push({ module: b.module, importedName: b.importedName, ctorName, args, isNew, node: c, loc });
    }
  }

  const byPos = <T extends { node: Node }>(a: T, b: T) => a.node.getStart() - b.node.getStart();
  imports.sort(byPos);
  creations.sort(byPos);
  return { file, rel: ctx.relPath(file), service: ctx.serviceOf(file), sourceFile: sf, imports, bindings, creations, calls };
}

// ------------------------------------------------------------------ ArgView adapter (Phase 3, M1)

/** Parentheses / `as` / `!` / `satisfies` / `<T>x` stripped (NOT await — matches the Phase 2 matcher). */
function unwrapArg(n: Node): Node {
  for (;;) {
    if (Node.isParenthesizedExpression(n) || Node.isAsExpression(n) || Node.isNonNullExpression(n) || Node.isSatisfiesExpression(n) || Node.isTypeAssertion(n)) n = n.getExpression();
    else return n;
  }
}

function envNameOf(n: Node): string | undefined {
  n = unwrapArg(n);
  if (Node.isPropertyAccessExpression(n) && n.getExpression().getText() === "process.env") return n.getName();
  if (Node.isElementAccessExpression(n) && n.getExpression().getText() === "process.env") {
    const a = n.getArgumentExpression();
    if (a && Node.isStringLiteral(a)) return a.getLiteralText();
  }
  return undefined;
}

/** `ident` -> initializer of a visible `const ident = {...}` object literal (same file). */
function constObject(n: Node): Node | undefined {
  if (!Node.isIdentifier(n)) return undefined;
  const name = n.getText();
  for (let a: Node | undefined = n.getParent(); a; a = a.getParent()) {
    if (Node.isBlock(a) || Node.isSourceFile(a) || Node.isModuleBlock(a)) {
      const d = a.getVariableDeclaration(name);
      if (d) {
        const init = d.getInitializer();
        return init && Node.isObjectLiteralExpression(unwrapArg(init)) ? unwrapArg(init) : undefined;
      }
    }
  }
  return undefined;
}

/** `ident` -> initializer of a visible `const ident = [...]` array literal (same file). */
function constArray(n: Node): ArrayLiteralExpression | undefined {
  if (!Node.isIdentifier(n)) return undefined;
  const name = n.getText();
  for (let a: Node | undefined = n.getParent(); a; a = a.getParent()) {
    if (Node.isBlock(a) || Node.isSourceFile(a) || Node.isModuleBlock(a)) {
      const d = a.getVariableDeclaration(name);
      if (d) {
        const init = d.getInitializer();
        const u = init ? unwrapArg(init) : undefined;
        return u && Node.isArrayLiteralExpression(u) ? u : undefined;
      }
    }
  }
  return undefined;
}

/**
 * ts-morph implementation of ArgView with exactly the Phase 2 matcher behaviour (the helpers above
 * moved here verbatim from src/rules/matcher.ts).
 */
export class TsArgView implements ArgView {
  constructor(readonly node: Node) {}
  get text(): string {
    return this.node.getText();
  }
  get bareText(): string {
    return unwrapArg(this.node).getText();
  }
  isStringLike(): boolean {
    const u = unwrapArg(this.node);
    return !(
      Node.isObjectLiteralExpression(u) ||
      Node.isArrayLiteralExpression(u) ||
      Node.isArrowFunction(u) ||
      Node.isFunctionExpression(u) ||
      Node.isNewExpression(u) ||
      Node.isNumericLiteral(u) ||
      Node.isTrueLiteral(u) ||
      Node.isFalseLiteral(u) ||
      Node.isNullLiteral(u) ||
      Node.isRegularExpressionLiteral(u)
    );
  }
  resolveString(ctx: ExtractContext): Resolved {
    return resolveString(ctx, this.node);
  }
  envName(): string | undefined {
    return envNameOf(this.node);
  }
  prop(name: string): ArgView | undefined | "spread" | "opaque" {
    const u = unwrapArg(this.node);
    if (/^\d+$/.test(name)) {
      // round 4: numeric segment indexes an array literal (`arg0.Entries.0.EventBusName`)
      const arr = Node.isArrayLiteralExpression(u) ? u : constArray(u);
      if (!arr) return "opaque";
      const els = arr.getElements();
      const i = Number(name);
      for (let k = 0; k < els.length && k <= i; k++) if (Node.isSpreadElement(els[k])) return "spread";
      return i < els.length ? new TsArgView(els[i]) : undefined;
    }
    const obj = Node.isObjectLiteralExpression(u) ? u : constObject(u);
    if (!obj) return "opaque";
    const next = propertyOf(obj, name);
    if (next) return new TsArgView(next);
    if ((obj as ObjectLiteralExpression).getProperties().some((p) => Node.isSpreadAssignment(p))) return "spread";
    return undefined;
  }
  asNew(): { name: string; args: ArgView[] } | undefined {
    const u = unwrapArg(this.node);
    if (!Node.isNewExpression(u)) return undefined;
    const callee = unwrapArg(u.getExpression());
    const name = Node.isPropertyAccessExpression(callee) ? callee.getName() : callee.getText();
    return { name, args: u.getArguments().map((a) => new TsArgView(a as Node)) };
  }
  keyword(): undefined {
    return undefined;
  }
}

const matchCache = new WeakMap<TsFacts, MatchFileFacts[]>();

/** Adapt TS facts to the language-neutral MatchFileFacts consumed by src/rules/matcher.ts (cached). */
export function tsMatchFiles(facts: TsFacts): MatchFileFacts[] {
  let out = matchCache.get(facts);
  if (out) return out;
  const views = (ns: Node[]) => ns.map((n) => new TsArgView(n));
  out = facts.files.map((ff) => {
    const bmap = new Map<BindingFact, LangBindingFact>();
    const binding = (b: BindingFact): LangBindingFact => {
      let lb = bmap.get(b);
      if (!lb) {
        lb = { name: b.name, module: b.module, importedName: b.importedName, ...(b.ctorName !== undefined ? { ctorName: b.ctorName } : {}), ctorArgs: views(b.ctorArgs), origin: b.origin };
        if (b.className !== undefined) {
          lb.className = b.className;
          const cp: Record<string, ArgView> = Object.create(null);
          for (const [k, v] of b.classProps ?? []) cp[k] = new TsArgView(v);
          lb.classProps = cp;
        }
        bmap.set(b, lb);
      }
      return lb;
    };
    return {
      rel: ff.rel,
      service: ff.service,
      language: "ts" as const,
      imports: ff.imports.map((i) => ({ module: i.module, kind: i.kind, importedName: i.importedName, loc: i.loc, ...(i.local !== undefined ? { local: i.local } : {}) })),
      creations: ff.creations.map((c) => ({ module: c.module, importedName: c.importedName, ...(c.ctorName !== undefined ? { ctorName: c.ctorName } : {}), args: views(c.args), isNew: c.isNew, loc: c.loc })),
      calls: ff.calls.map((c) => ({ root: c.root, binding: binding(c.binding), calleePath: c.calleePath, args: views(c.args), isNew: c.isNew, loc: c.loc })),
    };
  });
  matchCache.set(facts, out);
  return out;
}
