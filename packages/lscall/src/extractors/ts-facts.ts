import type { CallExpression, NewExpression, SourceFile, TaggedTemplateExpression } from "ts-morph";
import type { SourceLocation } from "../core/types.js";
import type { ExtractContext } from "./types.js";
import type { ArgView, LangBindingFact, MatchFileFacts } from "./languages/types.js";
import { customEndpoint } from "./llm-endpoint.js";
import { getOrigins } from "./ts-routers.js";
import { Node, SyntaxKind, locOf, propertyOf, resolveString, tsFiles, type Resolved, nodesOfKind, specifierOf } from "./ts-shared.js";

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
 *     (f) clients defined elsewhere in the project: `import { db } from "./db"` (relative, tsconfig `paths`, workspace
 *         package, barrels, `require`, `module.exports`) takes over the binding exported there, and a function
 *         that returns a client (`getStripe()`) is bound to that client,
 *     (g) parameters and fields typed with an imported class (`constructor(private pool: Pool)`; also project classes of
 *         kind (e)): `origin: "alias"`, ctorName = type name, no ctorArgs,
 *     (h) client parameters of well-known callbacks: `pool.getConnection((err, conn) => ...)`,
 *         `db.transaction((tx) => ...)` (see CALLBACK_CLIENT), `origin: "derived"`.
 *     (i) clients without a variable: `new Resend("k").emails.send()`, `(await getClient()).x()`, `ld.init("k").variation()`
 *         (see INLINE_FACTORY). The call has the binding and `calleePath` it would have through a variable.
 *   `a ?? new Client()`, `a || ...` and `c ? a : b` initialisers are bound to the first operand that is a client.
 *   Scoping is lexical-lite: a binding lives in the nearest enclosing block / function / source file (class for
 *   `this.x`); lookups walk outwards and a non-bound declaration of the same name shadows outer ones.
 * - `creations` — binding-creating `new`/factory calls ((b),(c)) plus unassigned `new Imported(...)`
 *                 expressions (e.g. `export default new Queue("x")`). Used by `on: new` rules.
 * - `calls`     — every CallExpression / NewExpression whose callee chain is rooted at a binding (or a
 *                 bare `require("m")`). `calleePath` is the chain after the root, passing through
 *                 intermediate calls: `client.db("x").collection("u").find()` -> ["db","collection","find"].
 *                 A tagged template on a binding (`sql.query`SELECT ...``) is a call with the template as argument.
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
  node: CallExpression | NewExpression | TaggedTemplateExpression;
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
const contexts = new WeakMap<TsFacts, ExtractContext>();

export function getTsFacts(ctx: ExtractContext): TsFacts {
  let f = cache.get(ctx);
  if (!f) {
    const project: ProjectBindings = new Map();
    f = { files: tsFiles(ctx).map((sf) => projectFile(ctx, sf, project)!.facts) };
    cache.set(ctx, f);
    contexts.set(f, ctx);
  }
  return f;
}

/** A file's facts plus the bindings visible to importers. */
interface ProjectFile {
  facts: FileFacts;
  /** Binding exported under a name ("default" = default export or `module.exports`). */
  exported(name: string): BindingFact | undefined;
}
/** `null` while the file is being processed (import cycle). */
type ProjectBindings = Map<SourceFile, ProjectFile | null>;

function projectFile(ctx: ExtractContext, sf: SourceFile, project: ProjectBindings): ProjectFile | undefined {
  const hit = project.get(sf);
  if (hit !== undefined) return hit ?? undefined;
  project.set(sf, null);
  const r = fileFacts(ctx, sf, project);
  project.set(sf, r);
  return r;
}

/** Call -> index of the callback parameter that is another client of the same SDK. */
const CALLBACK_CLIENT: Record<string, number> = { open: 1, connect: 1, getConnection: 1, createChannel: 1, createConfirmChannel: 1, channel: 1, transaction: 0, use: 0 };
/** Methods of an import that return a client, when used inline: `ld.init("k").variation()`, `mysql.createPool().query()`. */
const INLINE_FACTORY = /^(?:(?:create|init|connect|open)(?:[A-Z]\w*)?|(?:from|get)[A-Z]\w*|over|client)$/;
/** Promise-returning factories: the parameter of `X.connect(...).then((client) => ...)` is the client. */
const THEN_CLIENT = new Set(["open", "connect", "getConnection", "createConnection", "createChannel", "createConfirmChannel", "createClient", "acquire"]);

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

const FN_KINDS = new Set([SyntaxKind.ArrowFunction, SyntaxKind.FunctionExpression, SyntaxKind.FunctionDeclaration, SyntaxKind.MethodDeclaration, SyntaxKind.Constructor]);
const SCOPE_KINDS = new Set([...FN_KINDS, SyntaxKind.Block, SyntaxKind.SourceFile, SyntaxKind.ModuleBlock, SyntaxKind.CaseBlock]);
/** `=`, `??=`, `||=` */
const ASSIGNMENTS = new Set([SyntaxKind.EqualsToken, SyntaxKind.QuestionQuestionEqualsToken, SyntaxKind.BarBarEqualsToken]);
/** Kinds of nodes that can declare, assign, return or call something. */
const FACT_KINDS = new Set([
  ...FN_KINDS,
  SyntaxKind.CallExpression,
  SyntaxKind.NewExpression,
  SyntaxKind.TaggedTemplateExpression,
  SyntaxKind.ClassDeclaration,
  SyntaxKind.VariableDeclaration,
  SyntaxKind.BinaryExpression,
  SyntaxKind.PropertyDeclaration,
  SyntaxKind.ReturnStatement,
]);

function isScope(n: Node): boolean {
  return SCOPE_KINDS.has(n.getKind());
}

type Fn = Node & { getParameters(): import("ts-morph").ParameterDeclaration[] };
function isFn(n: Node): n is Fn {
  return FN_KINDS.has(n.getKind());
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

function fileFacts(ctx: ExtractContext, sf: SourceFile, project: ProjectBindings): ProjectFile {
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
  /** Binding of a name imported from another project file, else the plain import binding. */
  const importBinding = (local: string, module: string, importedName: string, node: Node): BindingFact => {
    const target = getOrigins(ctx)["moduleFile"](sf, module);
    const b = target && target !== sf ? projectFile(ctx, target, project)?.exported(importedName === "*" ? "default" : importedName) : undefined;
    return b ? { ...b, name: local, origin: b.origin === "new" || b.origin === "factory" ? "alias" : b.origin, node } : { name: local, module, importedName, ctorArgs: [], origin: "import", node };
  };
  /** Local type name -> imported name, type-only imports included. */
  const types = new Map<string, { module: string; importedName: string }>();
  const addImport = (module: string, kind: ImportFact["kind"], importedName: string, node: Node, local?: string) => {
    imports.push({ module, kind, importedName, node, loc: locOf(ctx, node), ...(local !== undefined ? { local } : {}) });
    if (local !== undefined) setScoped(sf, local, importBinding(local, module, importedName, node));
  };

  // ---- ES imports
  for (const d of sf.getImportDeclarations()) {
    const module = specifierOf(d);
    const def = d.getDefaultImport();
    const ns = d.getNamespaceImport();
    if (def) types.set(def.getText(), { module, importedName: "default" });
    if (ns) types.set(ns.getText(), { module, importedName: "*" });
    for (const n of d.getNamedImports()) types.set(n.getAliasNode()?.getText() ?? n.getName(), { module, importedName: n.getName() });
    if (d.isTypeOnly()) continue;
    const named = d.getNamedImports().filter((n) => !n.isTypeOnly());
    if (!def && !ns && d.getNamedImports().length === 0 && !d.getImportClause()) addImport(module, "side-effect", "*", d);
    if (def) addImport(module, "default", "default", d, def.getText());
    if (ns) addImport(module, "namespace", "*", d, ns.getText());
    for (const n of named) addImport(module, "named", n.getName(), d, n.getAliasNode()?.getText() ?? n.getName());
  }
  for (const d of nodesOfKind(sf, SyntaxKind.ImportEqualsDeclaration)) {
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
        const made = path.length ? inlineClient(cur) : undefined;
        if (made) return { binding: made, path, root: made.name };
        cur = unwrap(cur.getExpression());
      } else break;
    }
    if (path.length && (Node.isNewExpression(cur) || Node.isBinaryExpression(cur) || Node.isConditionalExpression(cur))) {
      const made = inlineClient(cur);
      return made && { binding: made, path, root: made.name };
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

  /** (i) Client created and used in one expression: the binding a variable holding it would have. */
  const inlineClient = (e: Node): BindingFact | undefined => {
    let name = "";
    if (Node.isCallExpression(e)) {
      const callee = unwrap(e.getExpression());
      if (Node.isPropertyAccessExpression(callee) ? !INLINE_FACTORY.test(callee.getName()) : !Node.isIdentifier(callee)) return undefined;
      const r = resolveChain(callee);
      if (r?.binding.origin !== "import") return undefined; // `client.db("x").find()`: the chain of a known client
      // a direct call keeps the root's name, so that `argN@()` finds it
      name = Node.isIdentifier(callee) ? r.root : `${callee.getText()}()`;
    }
    const a = analyzeInit(e);
    if (!a || a.origin === "import") return undefined;
    const { creation, ...rest } = a;
    return { name: name || `new ${rest.ctorName ?? rest.importedName}`, ...rest, node: creation ?? e };
  };

  type Init = Omit<BindingFact, "name" | "node"> & { creation?: CallExpression | NewExpression };
  const analyzeInit = (init: Node): Init | undefined => {
    const e = unwrap(init);
    if (Node.isBinaryExpression(e) && [SyntaxKind.BarBarToken, SyntaxKind.QuestionQuestionToken].includes(e.getOperatorToken().getKind())) return analyzeInit(e.getLeft()) ?? analyzeInit(e.getRight());
    if (Node.isConditionalExpression(e)) return analyzeInit(e.getWhenTrue()) ?? analyzeInit(e.getWhenFalse());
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

  /** (g) Binding described by a type annotation. */
  const typeBinding = (name: string, type: Node | undefined, node: Node): BindingFact | undefined => {
    if (!type) return undefined;
    if (Node.isUnionTypeNode(type) || Node.isIntersectionTypeNode(type)) {
      for (const t of type.getTypeNodes()) {
        const b = typeBinding(name, t, node);
        if (b) return b;
      }
      return undefined;
    }
    if (!Node.isTypeReference(type)) return undefined;
    const tn = type.getTypeName();
    if (Node.isQualifiedName(tn)) {
      const ns = types.get(tn.getLeft().getText());
      const last = tn.getRight().getText();
      // `Stripe.Event` is data; only client-like members of a namespace count
      return ns && /(?:Client|Pool|Connection|Database|Channel|Session)$/.test(last) ? { name, module: ns.module, importedName: last, ctorName: last, ctorArgs: [], origin: "alias", node } : undefined;
    }
    const local = tn.getText();
    const cls = lookup(node, local);
    if (cls?.origin === "class") return { ...cls, name, origin: "derived", node };
    const t = types.get(local);
    if (!t) return undefined;
    // a project class imported as a type (`import type { PrismaService }`)
    const b = importBinding(name, t.module, t.importedName, node);
    if (b.origin === "class") return { ...b, origin: "derived" };
    return b.origin === "import" ? { ...b, ctorName: b.importedName === "default" ? local : b.importedName, origin: "alias" } : undefined;
  };
  // one walk per file: the nodes pass 1 looks at, in document order, and what (f) needs to know about the whole file
  const nodes: Node[] = [];
  /** Right-hand sides assigned to a name in this file (`x = e`, `x ??= e`, `const x = e`). */
  const assigned = new Map<string, Node[]>();
  /** Function -> expressions it returns. */
  const returned = new Map<Node, Node[]>();
  const push = <K>(m: Map<K, Node[]>, k: K, v: Node) => {
    const l = m.get(k);
    if (l) l.push(v);
    else m.set(k, [v]);
  };
  sf.forEachDescendant((n) => {
    const kind = n.getKind();
    if (!FACT_KINDS.has(kind)) return;
    if (kind === SyntaxKind.ReturnStatement) {
      const e = (n as import("ts-morph").ReturnStatement).getExpression();
      const fn = e && n.getFirstAncestor(isFn);
      if (fn && e) push(returned, fn, e);
      return;
    }
    if (Node.isBinaryExpression(n)) {
      if (!ASSIGNMENTS.has(n.getOperatorToken().getKind())) return;
      push(assigned, n.getLeft().getText(), n.getRight());
    } else if (Node.isVariableDeclaration(n) && n.getInitializer()) push(assigned, n.getName(), n.getInitializer()!);
    nodes.push(n);
  });
  /** (f) Client returned by a top-level function. */
  const returnedClient = (fn: Fn): Init | undefined => {
    const body = Node.isArrowFunction(fn) ? fn.getBody() : undefined;
    const exprs: Node[] = [];
    if (body && !Node.isBlock(body)) exprs.push(body);
    else exprs.push(...(returned.get(fn) ?? []));
    for (const x of exprs) {
      const e = unwrap(x);
      for (const init of Node.isIdentifier(e) ? (assigned.get(e.getText()) ?? []) : [e]) {
        const a = analyzeInit(init);
        if (a && (a.origin === "new" || a.origin === "factory")) return a;
      }
    }
    return undefined;
  };
  const bindReturned = (name: string | undefined, fn: Fn, node: Node): boolean => {
    const a = name ? returnedClient(fn) : undefined;
    if (!a) return false;
    const { creation: _creation, ...rest } = a;
    setScoped(sf, name!, { name: name!, ...rest, origin: "derived", node });
    return true;
  };
  for (const f of sf.getFunctions()) bindReturned(f.getName() ?? "default", f, f);

  // ---- pass 1: declarations & assignments, in document order (so derived chains see their roots)
  const callNodes: (CallExpression | NewExpression | TaggedTemplateExpression)[] = [];
  const declare = (n: Node): void => {
    if (Node.isCallExpression(n) || Node.isNewExpression(n) || Node.isTaggedTemplateExpression(n)) callNodes.push(n);
    if (isFn(n)) {
      const cls = Node.isConstructorDeclaration(n) ? n.getParent() : undefined;
      for (const p of n.getParameters()) {
        if (!Node.isIdentifier(p.getNameNode())) continue;
        const b = typeBinding(p.getName(), p.getTypeNode(), p);
        if (!b) continue;
        setScoped(n, p.getName(), b);
        if (cls && p.isParameterProperty()) setScoped(cls, `this.${p.getName()}`, { ...b, name: `this.${p.getName()}` });
      }
    }
    if (Node.isClassDeclaration(n)) bindClass(n);
    else if (Node.isCallExpression(n)) {
      // (h) callbacks that receive a client
      const target = unwrap(n.getExpression());
      const method = Node.isPropertyAccessExpression(target) ? target.getName() : "";
      const prev = method === "then" && Node.isPropertyAccessExpression(target) ? unwrap(target.getExpression()) : undefined;
      const viaThen = Node.isCallExpression(prev) && THEN_CLIENT.has(/\w+$/.exec(prev.getExpression().getText())?.[0] ?? "");
      const cb = viaThen || Object.hasOwn(CALLBACK_CLIENT, method) ? n.getArguments().find(isFn) : undefined;
      const p = cb?.getParameters()[viaThen ? 0 : CALLBACK_CLIENT[method]];
      if (cb && p && !p.getTypeNode() && Node.isIdentifier(p.getNameNode())) {
        const r = resolveChain(target);
        if (r) setScoped(cb, p.getName(), { name: p.getName(), module: r.binding.module, importedName: r.binding.importedName, ...(r.binding.ctorName !== undefined ? { ctorName: r.binding.ctorName } : {}), ctorArgs: r.binding.ctorArgs, origin: "derived", ...classFields(r.binding), node: p });
      }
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
          setScoped(scope, name, importBinding(name, rm, isDyn ? "*" : "default", n));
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
        const fn = ui && Node.isSourceFile(scope) && isFn(ui) ? ui : undefined;
        if (fn && bindReturned(name, fn, n)) return;
        const typed = typeBinding(name, n.getTypeNode(), n);
        if (typed) setScoped(scope, name, typed);
        if (init) bindInit(scope, name, init, n, !typed);
        else if (!typed) setScoped(scope, name, null);
      } else if (Node.isObjectBindingPattern(nameNode)) {
        const m = init ? requireModule(init) : undefined;
        if (m !== undefined) {
          consumedRequires.add(unwrap(init!));
          const isDyn = unwrap(init!).getFirstChild()?.getKind() === SyntaxKind.ImportKeyword;
          for (const el of nameNode.getElements()) {
            const local = el.getNameNode().getText();
            const imported = el.getPropertyNameNode()?.getText() ?? local;
            imports.push({ module: m, kind: isDyn ? "dynamic" : "require", importedName: imported, local, node: n, loc: locOf(ctx, n) });
            setScoped(scope, local, importBinding(local, m, imported, n));
          }
        } else {
          for (const el of nameNode.getElements()) setScoped(scope, el.getNameNode().getText(), null);
        }
      }
    } else if (Node.isBinaryExpression(n)) {
      const left = unwrap(n.getLeft());
      if (Node.isPropertyAccessExpression(left) && left.getExpression().getKind() === SyntaxKind.ThisKeyword) {
        const cls = classOf(n);
        const key = `this.${left.getName()}`;
        if (cls) bindInit(cls, key, n.getRight(), n, !scopes.get(cls)?.get(key));
      } else if (Node.isIdentifier(left)) {
        // `x = <init>` re-assigning an earlier declaration: only ever upgrades (never clears) a binding
        const name = left.getText();
        const scope = declScope(n, name);
        if (scope && scopes.get(scope)!.get(name)?.origin !== "import") bindInit(scope, name, n.getRight(), n, false);
      }
    } else if (Node.isPropertyDeclaration(n) && !n.isStatic()) {
      const init = n.getInitializer();
      const cls = n.getParent();
      if (!cls || !Node.isIdentifier(n.getNameNode())) return;
      const typed = typeBinding(`this.${n.getName()}`, n.getTypeNode(), n);
      if (typed) setScoped(cls, typed.name, typed);
      if (init) bindInit(cls, `this.${n.getName()}`, init, n, !typed);
    }
  };
  nodes.forEach(declare);

  // bare require("m") / import("m") not bound to anything -> side-effect style import facts
  for (const c of callNodes) {
    const m = requireModule(c);
    if (m === undefined || consumedRequires.has(c) || !Node.isCallExpression(c)) continue;
    imports.push({ module: m, kind: c.getExpression().getText() === "require" ? "require" : "dynamic", importedName: "*", node: c, loc: locOf(ctx, c) });
  }

  // ---- pass 2: calls and unassigned creations
  for (const c of callNodes) {
    if (requireModule(c) !== undefined) continue;
    const tagged = Node.isTaggedTemplateExpression(c);
    const r = resolveChain(tagged ? c.getTag() : c.getExpression());
    if (!r) continue;
    const isNew = Node.isNewExpression(c);
    const args: Node[] = tagged ? [c.getTemplate()] : c.getArguments();
    const loc = locOf(ctx, c);
    calls.push({ root: r.root, binding: r.binding, calleePath: r.path, args, isNew, node: c, loc });
    if (Node.isNewExpression(c) && !creationNodes.has(c) && r.binding.origin === "import") {
      const b = r.binding;
      const ctorName = r.path.length ? r.path[r.path.length - 1] : b.importedName === "default" || b.importedName === "*" ? r.root : b.importedName;
      creationNodes.add(c);
      creations.push({ module: b.module, importedName: b.importedName, ctorName, args, isNew, node: c, loc });
    }
  }

  const byPos = <T extends { node: Node }>(a: T, b: T) => a.node.getStart() - b.node.getStart();
  imports.sort(byPos);
  creations.sort(byPos);
  const facts: FileFacts = { file, rel: ctx.relPath(file), service: ctx.serviceOf(file), sourceFile: sf, imports, bindings, creations, calls };

  // ---- bindings visible to importers
  const local = (name: string) => scopes.get(sf)?.get(name) ?? undefined;
  const ofExpr = (e: Node): BindingFact | undefined => {
    const a = analyzeInit(e);
    if (!a) return undefined;
    const { creation: _creation, ...rest } = a;
    return { name: "default", ...rest, node: e };
  };
  const cjs = new Map<string, Node>();
  for (const s of sf.getStatements()) {
    const e = Node.isExpressionStatement(s) ? s.getExpression() : undefined;
    if (!e || !Node.isBinaryExpression(e) || e.getOperatorToken().getKind() !== SyntaxKind.EqualsToken) continue;
    const m = /^(?:module\.)?exports(?:\.(\w+))?$/.exec(e.getLeft().getText());
    if (!m) continue;
    const right = unwrap(e.getRight());
    cjs.set(m[1] ?? "default", right);
    if (!m[1] && Node.isObjectLiteralExpression(right)) for (const p of right.getProperties()) {
      if (Node.isPropertyAssignment(p)) cjs.set(p.getName(), p.getInitializerOrThrow());
      else if (Node.isShorthandPropertyAssignment(p)) cjs.set(p.getName(), p.getNameNode());
    }
  }
  const active = new Set<string>(); // re-export cycles
  const exported = (name: string): BindingFact | undefined => {
    if (active.has(name)) return undefined;
    active.add(name);
    try {
      return findExport(name);
    } finally {
      active.delete(name);
    }
  };
  const findExport = (name: string): BindingFact | undefined => {
    const from = (spec: string, n: string): BindingFact | undefined => {
      const target = getOrigins(ctx)["moduleFile"](sf, spec);
      if (!target) return spec.startsWith(".") ? undefined : { name: n, module: spec, importedName: n, ctorArgs: [], origin: "import", node: sf };
      return projectFile(ctx, target, project)?.exported(n);
    };
    if (name === "default") {
      const ea = sf.getExportAssignments()[0];
      if (ea) return ofExpr(ea.getExpression());
      const fn = sf.getFunctions().find((f) => f.isDefaultExport());
      if (fn) return local(fn.getName() ?? "default");
      const cls = sf.getClasses().find((c) => c.isDefaultExport())?.getName();
      if (cls) return local(cls);
    }
    for (const ed of sf.getExportDeclarations()) {
      const spec = specifierOf(ed);
      const e = ed.getNamedExports().find((x) => (x.getAliasNode()?.getText() ?? x.getName()) === name);
      if (e) return spec ? from(spec, e.getName()) : local(e.getName());
    }
    const c = cjs.get(name);
    if (c) return ofExpr(c);
    if (name === "default") return undefined;
    const own = local(name);
    // an import is not an export of this file
    if (own && !sf.getImportDeclarations().some((d) => d === own.node)) return own;
    for (const ed of sf.getExportDeclarations()) {
      const spec = specifierOf(ed);
      if (!spec || ed.getNamedExports().length || ed.getNamespaceExport() || !getOrigins(ctx)["moduleFile"](sf, spec)) continue;
      const b = from(spec, name);
      if (b) return b;
    }
    return undefined;
  };
  return { facts, exported };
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

/** `ident` -> initializer of the visible `const ident = ...` when `is` accepts it (same file); other nodes unchanged. */
function visibleInit(n: Node, is: (n: Node) => boolean): Node {
  if (!Node.isIdentifier(n)) return n;
  const name = n.getText();
  for (let a: Node | undefined = n.getParent(); a; a = a.getParent()) {
    if (Node.isBlock(a) || Node.isSourceFile(a) || Node.isModuleBlock(a)) {
      const init = a.getVariableDeclaration(name)?.getInitializer();
      if (a.getVariableDeclaration(name)) return init && is(unwrapArg(init)) ? unwrapArg(init) : n;
    } else if (isFn(a) && a.getParameters().some((p) => p.getName() === name)) return n;
  }
  return n;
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
  /** SQL text of a driver config object: pg `{ text, values }`, mysql2 `{ sql, values }`. */
  private sqlText(): Node | undefined {
    const o = visibleInit(unwrapArg(this.node), Node.isObjectLiteralExpression);
    return Node.isObjectLiteralExpression(o) ? (propertyOf(o, "text") ?? propertyOf(o, "sql")) : undefined;
  }
  isStringLike(): boolean {
    const u = unwrapArg(this.node);
    return !!this.sqlText() || !(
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
    return resolveString(ctx, this.sqlText() ?? this.node);
  }
  envName(): string | undefined {
    return envNameOf(this.node);
  }
  prop(name: string): ArgView | undefined | "spread" | "opaque" {
    const u = unwrapArg(this.node);
    if (/^\d+$/.test(name)) {
      // round 4: numeric segment indexes an array literal (`arg0.Entries.0.EventBusName`)
      const arr = visibleInit(u, Node.isArrayLiteralExpression);
      if (!Node.isArrayLiteralExpression(arr)) return "opaque";
      const els = arr.getElements();
      const i = Number(name);
      for (let k = 0; k < els.length && k <= i; k++) if (Node.isSpreadElement(els[k])) return "spread";
      return i < els.length ? new TsArgView(els[i]) : undefined;
    }
    const obj = visibleInit(u, Node.isObjectLiteralExpression);
    if (!Node.isObjectLiteralExpression(obj)) return "opaque";
    const next = propertyOf(obj, name);
    if (next) return new TsArgView(next);
    if (obj.getProperties().some((p) => Node.isSpreadAssignment(p))) return "spread";
    return undefined;
  }
  /** `new X(...)`, or a variable initialised with one (`const cmd = new PutObjectCommand(...); s3.send(cmd)`). */
  asNew(): { name: string; args: ArgView[] } | undefined {
    const u = visibleInit(unwrapArg(this.node), Node.isNewExpression);
    if (!Node.isNewExpression(u)) return undefined;
    const callee = unwrapArg(u.getExpression());
    const local = Node.isPropertyAccessExpression(callee) ? callee.getName() : callee.getText();
    // import { Request as Req }
    const spec = callee.getSourceFile().getImportDeclarations().flatMap((d) => d.getNamedImports()).find((i) => i.getAliasNode()?.getText() === local);
    const name = spec ? spec.getName() : local;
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
  // LLM clients with a base URL of their own are reported by ts-ai: a rule only sees the SDK, not the host
  const ctx = contexts.get(facts);
  const endpoints = new Map<BindingFact, boolean>();
  const redirected = (b: BindingFact): boolean => {
    let v = endpoints.get(b);
    if (v === undefined) endpoints.set(b, (v = !!ctx && !!customEndpoint(ctx, b.module, b.ctorName, b.ctorArgs)));
    return v;
  };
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
      creations: ff.creations.filter((c) => !ctx || !customEndpoint(ctx, c.module, c.ctorName, c.args)).map((c) => ({ module: c.module, importedName: c.importedName, ...(c.ctorName !== undefined ? { ctorName: c.ctorName } : {}), args: views(c.args), isNew: c.isNew, loc: c.loc })),
      calls: ff.calls.filter((c) => !redirected(c.binding)).map((c) => ({ root: c.root, binding: binding(c.binding), calleePath: c.calleePath, args: views(c.args), isNew: c.isNew, loc: c.loc })),
    };
  });
  matchCache.set(facts, out);
  return out;
}
