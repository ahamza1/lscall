import { dirname, join, resolve } from "node:path";
import { type ClassDeclaration, type ClassExpression, type SourceFile } from "ts-morph";
import { normalizeMethod } from "../core/canonical.js";
import type { ExtractContext } from "./types.js";
import { Node, SyntaxKind, nodesOfKind, rawOfKind, resolveString, sourceFileAt, ts, tsFiles, unwrap as unwrapCasts, wrapNode, type Resolved, specifierOf } from "./ts-shared.js";

/**
 * Origin tracking for TS/JS values (parse-only, no type checker), used for server routers, HTTP client
 * instances and tRPC routers/clients. `evaluate(expr)` answers "what is this expression?" by following
 * variables, imports (relative, tsconfig `paths`, workspace packages), CommonJS and barrel exports, class
 * members, object properties, type annotations and the return value of project functions.
 *
 * Server routers
 * - Origin: express()/Router(), Fastify(), new Hono()/OpenAPIHono, new Router() from @koa/router or koa-router,
 *   parameters and fields typed with those packages' types, Fastify plugin parameters, and parameters that receive
 *   a router at a call site (`registerUsers(app)`, `new UsersRoutes(app)`).
 * - Unknown origin (undeclared, untyped, unknown package): the SERVER_RECEIVER name heuristic decides ("weak"), the
 *   last argument has to look like a handler, and the route is at most inferred.
 *   A known other origin (HTTP client, Map, project class, ...) is never a router, whatever its name.
 * - Mounts: Express/Koa `use`, Fastify `register(plugin, { prefix })` (fastify-plugin wrapped plugins ignore the
 *   prefix, as Fastify does), Hono `route` and `basePath`, Koa `prefix` option / `.prefix()`, koa-mount. A router has
 *   one path per mount; an unmounted one keeps its own paths. Loops over literal arrays/objects are unrolled.
 * - A prefix that cannot be resolved adds nothing to the path but leaves a problem, so the route is inferred.
 * - A mounted expression may be a conditional (both sides are mounted), a list filled with `push`, a `require()` /
 *   `import()` with a computed path (every matching module), or a call of an unknown wrapper (its router arguments).
 * - Mounts made by test files are ignored for routers declared outside tests.
 * - Mounts and paths built from parameters (`mount(app, "/users", router)`) are evaluated per call site, one level deep.
 * - @fastify/autoload: every plugin file under a resolvable `dir` is registered with its directory prefix (see
 *   `autoload`), always inferred. Filters given as patterns or functions are not applied.
 * - An unmounted application (`express()`, `Fastify()`, Hono, Koa) serves its own paths. Anything else that needs a
 *   mount (`Router()`, plugin and registration function parameters, routers from a DI container) but has no visible
 *   one is inferred: its prefix is unknown.
 */
export type Framework = "express" | "fastify" | "hono" | "koa" | "unknown";

/** Names that identify a server object when its origin is unknown. */
const SERVER_RECEIVER = /^(app|router|server|fastify|api|instance|routes?)$|(router|app|server|fastify)$/i;
const VERBS = new Set(["get", "post", "put", "patch", "delete", "head", "options", "all", "del"]);
/** Of those, names of an application rather than of something to be mounted. */
const APP_NAME = /(app|server)$/i;
const HANDLER_NAME = /^(h|cb|fn|next|mw|ctrl)$|handler|controller|callback|middleware|^(wrap|catch|async)|Ctrl$/i;
/** Names of request data and options, never of a handler. */
const DATA_NAME = /^(body|data|payload|opts|options|config|cfg|conf|params?|headers?|query|input|dto|req|request|res|response|json|form|values?|state|props|args|init|settings|variables|item|record|user|model|entity|content|message|file)$|(Body|Data|Payload|Opts|Options|Config|Params|Headers|Query|Input|Dto|DTO|Request|Values?|Form|Props|State|Args|Settings)$/;
/** Router methods that return the router itself. */
const CHAINED = new Set([...VERBS, "use", "on", "onError", "notFound", "openapi", "register", "decorate", "addHook", "after", "withTypeProvider", "setErrorHandler", "setNotFoundHandler", "setValidatorCompiler", "setSerializerCompiler", "param", "prefix", "routes", "middleware", "mount", "route", "enable", "disable", "set"]);

const AUTOLOAD = new Set(["@fastify/autoload", "fastify-autoload"]);
const MOUNTS = new Set(["use", "register", "route", "prefix"]);

const KOA_ROUTER = new Set(["@koa/router", "koa-router"]);
const ROOT_NAMES = new Set(["*", "default"]);
/** Packages whose objects have get/post/use-like methods but are never servers. */
const NOT_ROUTER = /^(axios|ky|ky-universal|got|supertest|superagent|chai-http|nock|msw|undici|node-fetch|needle|request|request-promise|apisauce|wretch|ofetch|redaxios|openapi-fetch|node-cache|lru-cache|cache-manager|keyv|ioredis|redis|iovalkey|config|conf|react-router|react-router-dom|vue-router|next|expo-router|lodash|immutable|@angular|@tanstack|@playwright|@testing-library|light-my-request|pactum|frisby|@aws-sdk|@nestjs\/axios)(\/|$)/;
const BUILTIN = new Set(["Map", "Set", "WeakMap", "WeakSet", "URL", "URLSearchParams", "Headers", "FormData", "Request", "Response", "Proxy", "Object", "Array", "Reflect", "caches", "localStorage", "sessionStorage"]);

type Fn = Node & { getParameters(): import("ts-morph").ParameterDeclaration[] };
type Class = ClassDeclaration | ClassExpression;
type Call = import("ts-morph").CallExpression | import("ts-morph").NewExpression;
export type ClientLib = "axios" | "ky" | "got";

/** A router object, or a function parameter that may hold one. */
export interface Router {
  fw: Framework;
  /** Only the receiver name says this is a server. */
  weak: boolean;
  /** Serves its own paths when nothing mounts it (an application, not a router or plugin instance). */
  app: boolean;
  file: string;
  /** Own prefix (Koa `prefix`). */
  base: Resolved[];
  parents: { to: View; prefix: Resolved[] }[];
  /** Set for parameters without a router type: values passed at call sites. */
  flows?: { v: Value; prefix: Resolved[]; plugin: boolean; test: boolean }[];
}
/** A router seen through a path offset (Hono `basePath` shares its routes with the original). */
export interface View {
  r: Router;
  off: Resolved[];
}

export type Value =
  | ({ k: "router" } & View)
  | ({ k: "route"; path: Node } & View) // router.route("/x")
  | { k: "multi"; items: { v: Value; prefix?: Node; note?: string }[] } // koa-compose, koa-mount, computed require()
  | { k: "pkg"; mod: string; name: string }
  | { k: "file"; sf: SourceFile }
  | { k: "obj"; node: Node }
  | { k: "arr"; node: Node }
  | { k: "str"; node: Node; several?: boolean } // several: a field with different values
  | { k: "fn"; node: Fn; fp?: boolean }
  | { k: "class"; node: Class }
  | { k: "inst"; node: Class }
  | { k: "client"; lib: ClientLib; base?: Node; unknownBase?: string; node?: Node } // node: the create() call
  | { k: "nest"; node: Node } // NestFactory.create()
  | { k: "trpcInit" }
  | { k: "trpc"; what: string } // initTRPC.create() ("t"), t.router ("router"), t.procedure...("procedure"), ...
  | { k: "trpcRouter"; node: Call; merge: boolean; assumed?: boolean } // assumed: wrapper known by name only
  | { k: "trpcProc"; node: Node }
  | { k: "trpcClient"; path: string[]; mode: "client" | "utils" | "direct" }
  | { k: "trpcContext" } // createTRPCContext(): { useTRPC, ... }
  | { k: "unk"; decl: Node; name: string; init?: Node }
  | { k: "other" };

type Item = { node?: Node; text?: string; pair?: [Item, Item] };
/** Loop variables bound to one element: declaration node -> element. */
type Env = Map<Node, Item>;

export interface RouteHit {
  method: string;
  path: Resolved;
  text: string;
}
export interface RouteResult {
  hits: RouteHit[];
  problems: string[];
}

const TEST_FILE = /(^|\/)(__tests__|tests?|e2e|spec)\/|\.(test|spec|e2e|e2e-spec)\.[cm]?[jt]sx?$/;
export const isTestFile = (rel: string) => TEST_FILE.test(rel);
const MAX_PATHS = 100;
/** Bound on the work spent on one router's mount chains (only reached with dense mount cycles). */
const MAX_VISITS = 3000;
const noted = (note: string): Resolved => ({ text: "", notes: [note], problems: [], evidence: [] });
const lit = (text: string): Resolved => ({ text, notes: [], problems: [], evidence: [] });

function unwrap(n: Node): Node {
  for (;;) {
    n = unwrapCasts(n);
    if (Node.isAwaitExpression(n)) n = n.getExpression();
    else return n;
  }
}

const isFn = (n: Node | undefined): n is Fn =>
  !!n && (Node.isArrowFunction(n) || Node.isFunctionExpression(n) || Node.isFunctionDeclaration(n) || Node.isMethodDeclaration(n) || Node.isConstructorDeclaration(n) || Node.isGetAccessorDeclaration(n));
const isClass = (n: Node | undefined): n is Class => !!n && (Node.isClassDeclaration(n) || Node.isClassExpression(n));
const argsOf = (c: Call): Node[] => c.getArguments();

function frameworkOf(mod: string, name: string): Framework | undefined {
  if (mod === "express" || mod === "express-promise-router") return ROOT_NAMES.has(name) || name === "Router" ? "express" : undefined;
  if (mod === "fastify") return ROOT_NAMES.has(name) || name === "fastify" ? "fastify" : undefined;
  if (mod === "hono" || mod.startsWith("hono/") || mod === "@hono/zod-openapi") return name === "Hono" || name === "OpenAPIHono" ? "hono" : undefined;
  if (KOA_ROUTER.has(mod)) return ROOT_NAMES.has(name) || name === "Router" ? "koa" : undefined;
  if (mod === "koa") return ROOT_NAMES.has(name) ? "koa" : undefined;
  return undefined;
}

function frameworkOfType(mod: string, name: string): Framework | undefined {
  if (mod === "express" || mod === "express-serve-static-core") return /^(Express|Application|Router|IRouter)$/.test(name) ? "express" : undefined;
  if (mod === "fastify") return name === "FastifyInstance" ? "fastify" : undefined;
  return mod === "express-promise-router" ? undefined : frameworkOf(mod, name);
}

/** Does this framework export (factory, class or type) make an application rather than a router? */
const isApp = (mod: string, name: string): boolean => name !== "Router" && name !== "IRouter" && !KOA_ROUTER.has(mod) && mod !== "express-promise-router";

function clientLib(mod: string, name: string): ClientLib | undefined {
  const lib = mod === "axios" ? "axios" : mod === "ky" || mod === "ky-universal" ? "ky" : mod === "got" ? "got" : undefined;
  return lib && (ROOT_NAMES.has(name) || name === lib) ? lib : undefined;
}

const TRPC_CLIENT_FACTORY: Record<string, RegExp> = {
  "@trpc/client": /^createTRPC(Proxy|Untyped)?Client$/,
  "@trpc/react-query": /^createTRPCReact$/,
  "@trpc/next": /^createTRPCNext$/,
  "@trpc/tanstack-react-query": /^createTRPCOptionsProxy$/,
};
const TRPC_CLIENT_TYPE = /^(TRPCClient|CreateTRPCClient|CreateTRPCProxyClient|CreateTRPCReact|CreateTRPCNext|TRPCOptionsProxy)$/;

export class Origins {
  private readonly memo = new Map<Node, Value | undefined>();
  private readonly active = new Set<Node>();
  private readonly exporting = new Set<string>();
  private readonly spreading = new Set<Node>();
  private readonly scopes = new Map<Node, Map<string, Node>>();
  private readonly created = new Map<Node, Router>();
  private readonly named = new Map<string, Router>();
  private readonly assigned = new Map<SourceFile, Map<string, ts.Node[]>>();
  private readonly loopMemo = new Map<Node, Env[] | undefined>();
  private readonly pathMemo = new Map<Router, Resolved[][]>();
  private readonly aliasMemo = new Map<string, { base: string; paths: [string, string[]][]; baseUrl?: string } | undefined>();
  private readonly fileSet: Set<string>;
  private packages?: Map<string, string>;
  private visits = 0;
  /** Arguments of every call of a project function (test files' calls of non-test functions excluded). */
  private readonly sites = new Map<Node, (Item | undefined)[][]>();
  private collected = false;
  /** `list.push(...)` calls by the last name of `list`. */
  private pushes?: Map<string, Call[]>;
  /** Values assigned to `X.defaults.baseURL`, by the create() call of X ("axios" for the package itself). */
  private baseUrls?: Map<Node | "axios", Node[]>;
  /** Set when an autoloaded directory could not be determined. */
  private unknownAutoload?: string;

  constructor(private readonly ctx: ExtractContext) {
    this.fileSet = new Set(ctx.files);
  }

  /** Index the project's calls and mounts on first use; module and scope lookups do not need it. */
  private ready(): void {
    if (this.collected) return;
    this.collected = true;
    this.collect();
  }

  private get callSites(): Map<Node, (Item | undefined)[][]> {
    this.ready();
    return this.sites;
  }

  // ---------------------------------------------------------------- names and modules

  private scope(n: Node): Map<string, Node> | undefined {
    const hit = this.scopes.get(n);
    if (hit) return hit;
    const out = new Map<string, Node>();
    const bind = (name: Node, decl: Node) => {
      if (Node.isIdentifier(name)) out.set(name.getText(), decl);
      else if (Node.isObjectBindingPattern(name) || Node.isArrayBindingPattern(name)) for (const e of name.getElements()) if (Node.isBindingElement(e)) bind(e.getNameNode(), e);
    };
    if (Node.isSourceFile(n) || Node.isBlock(n) || Node.isModuleBlock(n)) {
      for (const s of n.getStatements()) {
        if (Node.isVariableStatement(s)) for (const d of s.getDeclarations()) bind(d.getNameNode(), d);
        else if (Node.isFunctionDeclaration(s) || Node.isClassDeclaration(s)) {
          const name = s.getName();
          if (name && !(Node.isFunctionDeclaration(s) && s.isOverload())) out.set(name, s);
        } else if (Node.isInterfaceDeclaration(s) || Node.isTypeAliasDeclaration(s) || Node.isEnumDeclaration(s)) {
          if (!out.has(s.getName())) out.set(s.getName(), s);
        } else if (Node.isImportEqualsDeclaration(s)) out.set(s.getName(), s);
        else if (Node.isImportDeclaration(s)) {
          const d = s.getDefaultImport();
          if (d) out.set(d.getText(), d);
          const ns = s.getNamespaceImport();
          if (ns) out.set(ns.getText(), ns);
          for (const i of s.getNamedImports()) out.set(i.getAliasNode()?.getText() ?? i.getName(), i);
        }
      }
    } else if (isFn(n)) for (const p of n.getParameters()) bind(p.getNameNode(), p);
    else if (Node.isForOfStatement(n) || Node.isForInStatement(n) || Node.isForStatement(n)) {
      const init = n.getInitializer();
      if (init && Node.isVariableDeclarationList(init)) for (const d of init.getDeclarations()) bind(d.getNameNode(), d);
    } else return undefined;
    this.scopes.set(n, out);
    return out;
  }

  private lookup(at: Node, name: string): Node | undefined {
    for (let a: Node | undefined = at.getParent(); a; a = a.getParent()) {
      const d = this.scope(a)?.get(name);
      if (d) return d;
    }
    return undefined;
  }

  /** Project file a module specifier points to: relative, tsconfig/jsconfig `paths`, or a workspace package. */
  private moduleFile(sf: SourceFile, spec: string): SourceFile | undefined {
    if (spec.startsWith(".")) return sourceFileAt(this.ctx, resolve(dirname(sf.getFilePath()), spec));
    const cfg = this.tsconfig(dirname(sf.getFilePath()));
    for (const [pattern, targets] of cfg?.paths ?? []) {
      const star = pattern.indexOf("*");
      const [pre, post] = star < 0 ? [pattern, ""] : [pattern.slice(0, star), pattern.slice(star + 1)];
      if (star < 0 ? spec !== pattern : !(spec.startsWith(pre) && spec.endsWith(post) && spec.length >= pre.length + post.length)) continue;
      const rest = spec.slice(pre.length, spec.length - post.length);
      for (const t of targets) {
        const f = sourceFileAt(this.ctx, resolve(cfg!.base, t.replace("*", () => rest)));
        if (f) return f;
      }
    }
    if (cfg?.baseUrl) {
      const f = sourceFileAt(this.ctx, resolve(cfg.baseUrl, spec));
      if (f) return f;
    }
    const m = /^((?:@[^/]+\/)?[^/]+)(?:\/(.+))?$/.exec(spec);
    const dir = m ? this.workspacePackages().get(m[1]) : undefined;
    if (!dir) return undefined;
    for (const c of m![2] ? [join(dir, m![2]), join(dir, "src", m![2])] : [join(dir, "src"), dir, join(dir, "lib")]) {
      const f = sourceFileAt(this.ctx, c);
      if (f) return f;
    }
    return undefined;
  }

  private workspacePackages(): Map<string, string> {
    if (this.packages) return this.packages;
    this.packages = new Map();
    for (const f of this.ctx.files) {
      if (!/[\\/]package\.json$/.test(f)) continue;
      try {
        const name = JSON.parse(this.ctx.readText(f))?.name;
        if (typeof name === "string" && !this.packages.has(name)) this.packages.set(name, dirname(f));
      } catch {
        /* malformed package.json */
      }
    }
    return this.packages;
  }

  private tsconfig(dir: string): { base: string; paths: [string, string[]][]; baseUrl?: string } | undefined {
    if (this.aliasMemo.has(dir)) return this.aliasMemo.get(dir);
    const file = ["tsconfig.json", "jsconfig.json"].map((f) => join(dir, f)).find((f) => this.fileSet.has(f));
    let res: { base: string; paths: [string, string[]][]; baseUrl?: string } | undefined;
    if (file) {
      let cur: string | undefined = file;
      for (let i = 0; cur && i < 5; i++) {
        let cfg: { extends?: unknown; compilerOptions?: { baseUrl?: unknown; paths?: unknown } } | undefined;
        try {
          cfg = ts.parseConfigFileTextToJson(cur, this.ctx.readText(cur)).config;
        } catch {
          break;
        }
        const o = cfg?.compilerOptions;
        const baseUrl = typeof o?.baseUrl === "string" ? resolve(dirname(cur), o.baseUrl) : undefined;
        if (baseUrl || (o?.paths && typeof o.paths === "object")) {
          const paths = Object.entries((o?.paths ?? {}) as Record<string, unknown>).map(([k, v]): [string, string[]] => [k, Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []]);
          // the longest pattern prefix wins, as in tsc
          paths.sort((a, b) => b[0].length - a[0].length || (a[0] < b[0] ? -1 : 1));
          res = { base: baseUrl ?? dirname(cur), paths, baseUrl };
          break;
        }
        const ext: unknown = Array.isArray(cfg?.extends) ? cfg.extends[0] : cfg?.extends;
        if (typeof ext !== "string" || !ext.startsWith(".")) break;
        const next = resolve(dirname(cur), ext);
        cur = [next, next + ".json"].find((f) => this.fileSet.has(f));
      }
    } else if (dirname(dir) !== dir && this.ctx.roots.some((r) => dir !== r && dir.startsWith(r))) res = this.tsconfig(dirname(dir));
    this.aliasMemo.set(dir, res);
    return res;
  }

  /** Value of `require(spec)` / `import * as x`. */
  private moduleValue(sf: SourceFile, spec: string, name: string): Value | undefined {
    const f = this.moduleFile(sf, spec);
    if (!f) return spec.startsWith(".") ? undefined : { k: "pkg", mod: spec.replace(/^npm:/, ""), name };
    if (name === "*") return this.moduleExports(f) ?? { k: "file", sf: f };
    return this.exported(f, name);
  }

  /** `module.exports = X` / `export = X`. */
  private moduleExports(sf: SourceFile): Value | undefined {
    const eq = sf.getExportAssignments().find((e) => e.isExportEquals());
    if (eq) return this.evaluate(eq.getExpression());
    const rhs = this.assignments(sf, "module.exports");
    return rhs ? this.evaluate(rhs[rhs.length - 1]) : undefined;
  }

  /** Value exported by a project file under `name` ("default" included). Export cycles give undefined. */
  exported(sf: SourceFile, name: string): Value | undefined {
    this.ready();
    const key = `${sf.getFilePath()}#${name}`;
    if (this.exporting.has(key)) return undefined;
    this.exporting.add(key);
    try {
      return this.findExport(sf, name);
    } finally {
      this.exporting.delete(key);
    }
  }

  private findExport(sf: SourceFile, name: string): Value | undefined {
    if (name === "default") {
      const ea = sf.getExportAssignments().find((e) => !e.isExportEquals());
      if (ea) return this.evaluate(ea.getExpression());
      for (const s of sf.getStatements()) if ((Node.isFunctionDeclaration(s) || Node.isClassDeclaration(s)) && s.isDefaultExport()) return isFn(s) ? { k: "fn", node: s } : { k: "class", node: s as Class };
    }
    for (const ed of sf.getExportDeclarations()) {
      const spec = specifierOf(ed);
      const ns = ed.getNamespaceExport();
      if (ns && spec && ns.getName() === name) return this.moduleValue(sf, spec, "*");
      for (const e of ed.getNamedExports()) {
        if ((e.getAliasNode()?.getText() ?? e.getName()) !== name) continue;
        if (!spec) return this.byName(e, e.getName());
        const f = this.moduleFile(sf, spec);
        return f ? this.exported(f, e.getName()) : this.moduleValue(sf, spec, e.getName());
      }
    }
    if (name !== "default") {
      const d = this.scope(sf)?.get(name);
      const v = d && this.evalDecl(d, name);
      if (d) return v?.k === "str" && Node.isVariableDeclaration(d) ? this.stringAt(d.getNameNode(), d, true) : v;
    }
    for (const lhs of [`exports.${name}`, `module.exports.${name}`]) {
      const rhs = this.assignments(sf, lhs);
      if (rhs) return this.evaluate(rhs[rhs.length - 1]);
    }
    const me = this.moduleExports(sf);
    if (me) return name === "default" ? me : this.member(me, name);
    if (name === "default") return undefined;
    for (const ed of sf.getExportDeclarations()) {
      const spec = specifierOf(ed);
      if (!spec || ed.getNamespaceExport() || ed.getNamedExports().length) continue;
      const f = this.moduleFile(sf, spec);
      const v = f ? this.exported(f, name) : undefined;
      if (v) return v;
    }
    return undefined;
  }

  /** Right-hand sides of `lhs = expr` in a file, by the left side's text. */
  private assignments(sf: SourceFile, lhs: string): Node[] | undefined {
    let m = this.assigned.get(sf);
    if (!m) {
      m = new Map();
      for (const b of rawOfKind(sf, SyntaxKind.BinaryExpression)) {
        if (!ts.isBinaryExpression(b) || b.operatorToken.kind !== SyntaxKind.EqualsToken) continue;
        if (!ts.isIdentifier(b.left) && !ts.isPropertyAccessExpression(b.left)) continue;
        const key = b.left.getText(sf.compilerNode).replace(/\s+/g, "");
        const arr = m.get(key);
        if (arr) arr.push(b.right);
        else m.set(key, [b.right]);
      }
      this.assigned.set(sf, m);
    }
    return m.get(lhs)?.map((n) => wrapNode(sf, n));
  }

  // ---------------------------------------------------------------- evaluation

  evaluate(expr: Node, env?: Env): Value | undefined {
    this.ready();
    const n = unwrap(expr);
    if (this.active.has(n)) return undefined;
    if (!env && this.memo.has(n)) return this.memo.get(n);
    this.active.add(n);
    let v: Value | undefined;
    try {
      v = this.evalNode(n, env);
    } finally {
      this.active.delete(n);
    }
    if (!env) this.memo.set(n, v);
    return v;
  }

  private evalNode(n: Node, env?: Env): Value | undefined {
    if (Node.isIdentifier(n)) {
      const v = this.byName(n, n.getText(), env);
      const d = v?.k === "str" ? this.lookup(n, n.getText()) : undefined;
      return Node.isVariableDeclaration(d) && !env?.has(d) ? this.stringAt(n, d) : v;
    }
    if (Node.isObjectLiteralExpression(n)) return { k: "obj", node: n };
    if (Node.isArrayLiteralExpression(n)) return { k: "arr", node: n };
    if (Node.isStringLiteral(n) || Node.isNoSubstitutionTemplateLiteral(n) || Node.isTemplateExpression(n)) return { k: "str", node: n };
    if (Node.isArrowFunction(n) || Node.isFunctionExpression(n)) return { k: "fn", node: n };
    if (Node.isClassExpression(n)) return { k: "class", node: n };
    if (n.getKind() === SyntaxKind.ThisKeyword) {
      const cls = n.getFirstAncestor((a) => isClass(a));
      return isClass(cls) ? this.instance(cls) : undefined;
    }
    if (Node.isPropertyAccessExpression(n)) {
      const v = this.evaluate(n.getExpression(), env);
      const m = v && this.member(v, n.getName(), env);
      return m?.k === "str" && m.several ? { k: "str", node: n } : m;
    }
    if (Node.isElementAccessExpression(n)) {
      const v = this.evaluate(n.getExpression(), env);
      const a = n.getArgumentExpression();
      if (!v || !a) return undefined;
      const key = this.text(a, env);
      if (!key.problems.length) return this.member(v, key.text, env);
      return v.k === "trpcClient" ? this.member(v, "<dynamic>") : undefined;
    }
    if (Node.isConditionalExpression(n)) {
      const [a, b] = [this.evaluate(n.getWhenTrue(), env), this.evaluate(n.getWhenFalse(), env)];
      if (a?.k !== "str" && b?.k !== "str") return a ?? b;
      return a?.k === "str" && b?.k === "str" && this.sameText(a.node, b.node) ? a : { k: "str", node: n };
    }
    if (Node.isBinaryExpression(n)) {
      const op = n.getOperatorToken().getKind();
      if (op === SyntaxKind.EqualsToken) return this.evaluate(n.getRight(), env);
      if (op === SyntaxKind.PlusToken) return { k: "str", node: n };
      if (op === SyntaxKind.BarBarToken || op === SyntaxKind.QuestionQuestionToken) return this.evaluate(n.getLeft(), env) ?? this.evaluate(n.getRight(), env);
      return undefined;
    }
    if (Node.isCallExpression(n) || Node.isNewExpression(n)) return this.evalCall(n, env);
    return undefined;
  }

  private byName(at: Node, name: string, env?: Env): Value | undefined {
    const d = this.lookup(at, name);
    // an undeclared `axios` is the global build
    if (!d) return BUILTIN.has(name) ? { k: "other" } : name === "axios" ? { k: "pkg", mod: "axios", name: "default" } : undefined;
    const item = env?.get(d);
    if (item) return item.node ? this.evaluate(item.node) : undefined;
    return this.evalDecl(d, name);
  }

  private sameText(a: Node, b: Node): boolean {
    if (a === b) return true;
    const [x, y] = [resolveString(this.ctx, a), resolveString(this.ctx, b)];
    return !x.problems.length && !y.problems.length && x.text === y.text;
  }

  /**
   * The string a variable holds where it is used. An assignment that always runs before the use replaces earlier
   * values; one that may run adds a value. With several different values the result is the identifier itself, which
   * `text` reports as unresolved.
   */
  private stringAt(use: Node, d: import("ts-morph").VariableDeclaration, imported = false): Value | undefined {
    const name = d.getName();
    const sf = d.getSourceFile();
    const init = d.getInitializer();
    const list = d.getParent();
    if (Node.isVariableDeclarationList(list) && list.getDeclarationKind() === "const") return init && this.evaluate(init);
    const writes = nodesOfKind(sf, SyntaxKind.BinaryExpression, (b) => {
      if (!ts.isBinaryExpression(b) || !ts.isIdentifier(b.left) || b.left.text !== name) return false;
      return b.operatorToken.kind >= SyntaxKind.FirstAssignment && b.operatorToken.kind <= SyntaxKind.LastAssignment;
    }).filter((b) => this.lookup(b, name) === d);
    const chain = (n: Node) => [n, ...n.getAncestors()];
    const fnOf = (n: Node) => n.getFirstAncestor((a) => isFn(a) || Node.isSetAccessorDeclaration(a));
    const useChain = imported ? [] : chain(use);
    const [useFn, home] = [useChain.length ? fnOf(use) : null, fnOf(d)];
    const isLoop = (a: Node) => Node.isForStatement(a) || Node.isForOfStatement(a) || Node.isForInStatement(a) || Node.isWhileStatement(a) || Node.isDoStatement(a);

    let values: Node[] = init ? [init] : [];
    for (const w of writes) {
      const fn = fnOf(w);
      const local = fn === useFn;
      const at = chain(w);
      const shared = at.find((a) => useChain.includes(a));
      if (local) {
        const loops = at.some((a) => isLoop(a) && useChain.includes(a) && !d.getAncestors().includes(a));
        if (w.getPos() > use.getPos() && !loops) continue;
        // the other side of the same if/else or conditional
        const inside = (x: Node | undefined, c: Node[]) => !!x && c.includes(x);
        if (!loops && Node.isIfStatement(shared) && !inside(shared.getExpression(), at) && !inside(shared.getExpression(), useChain)) continue;
      }
      const block = w.getParent()?.getParent();
      const straight = Node.isExpressionStatement(w.getParent()) && !!block;
      // it always runs first: a statement of a block around the use, or for a use in another function, of the declaring block
      const always = straight && (local ? w.getPos() < use.getPos() && useChain.includes(block) : fn === home && block === d.getVariableStatement()?.getParent());
      const value = w.getOperatorToken().getKind() === SyntaxKind.EqualsToken ? w.getRight() : w;
      values = always ? [value] : [...values, value];
    }
    if (values.length === 1) return values[0].getKind() === SyntaxKind.BinaryExpression && writes.some((w) => w === values[0]) ? { k: "str", node: use } : this.evaluate(values[0]) ?? { k: "str", node: use };
    const found = values.map((x) => this.evaluate(x));
    const first = found[0];
    return first?.k === "str" && found.every((v) => v?.k === "str" && this.sameText(v.node, first.node)) ? first : { k: "str", node: use };
  }

  private evalDecl(d: Node, name: string): Value | undefined {
    if (this.memo.has(d)) return this.memo.get(d);
    if (this.active.has(d)) return undefined;
    this.active.add(d);
    let v: Value | undefined;
    try {
      v = this.declValue(d, name);
    } finally {
      this.active.delete(d);
    }
    this.memo.set(d, v);
    return v;
  }

  private declValue(d: Node, name: string): Value | undefined {
    if (Node.isFunctionDeclaration(d)) return { k: "fn", node: d };
    if (Node.isClassDeclaration(d)) return { k: "class", node: d };
    if (Node.isEnumDeclaration(d)) return { k: "other" };
    if (Node.isVariableDeclaration(d)) {
      const init = d.getInitializer();
      let v = init && this.evaluate(init);
      if (!v || v.k === "unk") {
        for (const rhs of this.assignments(d.getSourceFile(), name) ?? []) {
          if (this.lookup(rhs, name) !== d) continue;
          const w = this.evaluate(rhs);
          if (w && w.k !== "unk") {
            v = w;
            break;
          }
        }
      }
      if (!v || v.k === "unk") v = this.typeValue(d.getTypeNode(), d) ?? v;
      return v ?? { k: "unk", decl: d, name, init };
    }
    if (Node.isBindingElement(d)) {
      const owner = d.getFirstAncestor((a) => Node.isVariableDeclaration(a) || Node.isParameterDeclaration(a));
      if (Node.isParameterDeclaration(owner)) return this.paramValue(d, owner);
      const src = Node.isVariableDeclaration(owner) && d.getParent().getParent() === owner ? owner.getInitializer() : undefined;
      const from = src && this.evaluate(src);
      return (from && Node.isObjectBindingPattern(d.getParent()) ? this.member(from, propKey(d)) : undefined) ?? { k: "unk", decl: d, name };
    }
    if (Node.isParameterDeclaration(d)) return this.paramValue(d, d);
    if (Node.isImportEqualsDeclaration(d)) {
      const ref = d.getModuleReference();
      const e = Node.isExternalModuleReference(ref) ? ref.getExpression() : undefined;
      return e && Node.isStringLiteral(e) ? this.moduleValue(d.getSourceFile(), e.getLiteralText(), "*") : undefined;
    }
    const imp = d.getFirstAncestorByKind(SyntaxKind.ImportDeclaration);
    if (!imp) return undefined;
    const member = Node.isImportSpecifier(d) ? d.getName() : Node.isNamespaceImport(d.getParent()) ? "*" : "default";
    return this.moduleValue(d.getSourceFile(), specifierOf(imp), member) ?? { k: "unk", decl: d, name };
  }

  private newRouter(at: Node, fw: Framework, weak: boolean, app: boolean): Router {
    let r = this.created.get(at);
    if (!r) this.created.set(at, (r = { fw, weak, app, file: this.ctx.relPath(at.getSourceFile().getFilePath()), base: [], parents: [] }));
    return r;
  }

  /** A declaration of unknown origin whose name says it is a server. */
  private weakRouter(v: Value & { k: "unk" }): Router {
    return this.newRouter(v.decl, "unknown", true, !/router$|^(routes?|api)$/i.test(v.name));
  }

  /** Parameter (or destructured parameter member): typed value, Fastify plugin instance, or call-site flows. */
  private paramValue(d: Node, owner: import("ts-morph").ParameterDeclaration): Value {
    let type = owner.getTypeNode();
    if (d !== owner && type) {
      const lit = Node.isTypeLiteral(type) ? type : undefined;
      type = Node.isBindingElement(d) ? lit?.getProperty(propKey(d))?.getTypeNode() : undefined;
    }
    const typed = this.typeValue(type, d);
    if (typed) {
      // DI: a parameter typed as a client keeps an unknown base; typed routers may still be passed a parent
      if (typed.k !== "router") return typed;
      // a Fastify instance passed as a parameter is a plugin's; a parameter typed as an application is the application
      const app = typed.r.app && typed.r.fw !== "fastify";
      const own = this.newRouter(d, typed.r.fw, false, app);
      own.app = app;
      own.flows ??= [];
      return { k: "router", r: own, off: [] };
    }
    const plugin = d === owner && this.isPluginParam(owner);
    const r = this.newRouter(d, plugin ? "fastify" : "unknown", false, !plugin && APP_NAME.test(d === owner ? owner.getName() : (d as import("ts-morph").BindingElement).getName()));
    r.flows ??= [];
    return { k: "router", r, off: [] };
  }

  /** First parameter of a function typed `FastifyPluginAsync`/... or wrapped in fastify-plugin. */
  private isPluginParam(p: import("ts-morph").ParameterDeclaration): boolean {
    const fn = p.getParent();
    if (!isFn(fn) || fn.getParameters()[0] !== p) return false;
    let up: Node | undefined = fn.getParent();
    while (up && (Node.isParenthesizedExpression(up) || Node.isAsExpression(up) || Node.isSatisfiesExpression(up))) {
      if (!Node.isParenthesizedExpression(up) && this.isPluginType(up.getTypeNode())) return true;
      up = up.getParent();
    }
    if (Node.isVariableDeclaration(up)) return this.isPluginType(up.getTypeNode());
    if (!Node.isCallExpression(up)) return false;
    const c = this.evaluate(up.getExpression());
    return c?.k === "pkg" && c.mod === "fastify-plugin";
  }

  private isPluginType(t: Node | undefined): boolean {
    if (!t || !Node.isTypeReference(t)) return false;
    const ref = this.typeName(t.getTypeName());
    return !!ref && !(ref instanceof Node) && ref.k === "pkg" && /^(fastify|@fastify\/type-provider-.+)$/.test(ref.mod) && /^FastifyPlugin/.test(ref.name);
  }

  private typeName(n: Node): Value | Node | undefined {
    if (Node.isQualifiedName(n)) {
      const l = this.typeName(n.getLeft());
      return l instanceof Node || !l ? undefined : this.member(l, n.getRight().getText());
    }
    const d = this.lookup(n, n.getText());
    if (!d) return undefined;
    if (Node.isImportSpecifier(d) || (Node.isIdentifier(d) && d.getFirstAncestorByKind(SyntaxKind.ImportDeclaration))) {
      const imp = d.getFirstAncestorByKind(SyntaxKind.ImportDeclaration)!;
      const f = this.moduleFile(d.getSourceFile(), specifierOf(imp));
      if (f && Node.isImportSpecifier(d)) {
        const t = this.scope(f)?.get(d.getName());
        if (t && (Node.isInterfaceDeclaration(t) || Node.isTypeAliasDeclaration(t))) return t;
      }
      return this.evalDecl(d, d.getText());
    }
    return Node.isInterfaceDeclaration(d) || Node.isTypeAliasDeclaration(d) ? d : this.evalDecl(d, n.getText());
  }

  /** Value described by a type annotation; undefined when the type says nothing useful. */
  private typeValue(type: Node | undefined, at: Node, depth = 0): Value | undefined {
    if (!type || depth > 5) return undefined;
    if (Node.isIntersectionTypeNode(type) || Node.isUnionTypeNode(type)) {
      for (const t of type.getTypeNodes()) {
        const v = this.typeValue(t, at, depth + 1);
        if (v && v.k !== "other") return v;
      }
      return undefined;
    }
    if (/^(string|number|boolean)$/.test(type.getText())) return { k: "other" };
    const nameNode = Node.isTypeReference(type) ? type.getTypeName() : Node.isExpressionWithTypeArguments(type) ? type.getExpression() : undefined;
    if (!nameNode) return undefined;
    if (nameNode.getText() === "ReturnType" && Node.isTypeReference(type)) {
      const q = type.getTypeArguments()[0];
      const f = q && Node.isTypeQuery(q) ? this.evaluate(q.getExprName()) : undefined;
      if (f?.k === "pkg") return this.typeFromPkg(f.mod, f.name === "Router" ? "Router" : frameworkOf(f.mod, f.name) === "express" ? "Express" : f.mod === "fastify" ? "FastifyInstance" : f.name, at);
      const r = f?.k === "fn" ? this.returned(f, [], undefined) : undefined;
      return r?.k === "router" && r.r.flows ? undefined : r;
    }
    const ref = this.typeName(nameNode);
    if (!ref) return BUILTIN.has(nameNode.getText()) ? { k: "other" } : undefined;
    if (ref instanceof Node) {
      if (Node.isTypeAliasDeclaration(ref)) return this.typeValue(ref.getTypeNode(), at, depth + 1);
      if (!Node.isInterfaceDeclaration(ref)) return undefined;
      let open = false;
      for (const e of ref.getExtends()) {
        const v = this.typeValue(e, at, depth + 1);
        if (v && v.k !== "other") return v;
        open ||= !v;
      }
      return open ? undefined : { k: "other" };
    }
    if (ref.k === "class") return this.instance(ref.node, at);
    return ref.k === "pkg" ? this.typeFromPkg(ref.mod, ref.name, at) : undefined;
  }

  private typeFromPkg(mod: string, name: string, at: Node): Value | undefined {
    const fw = frameworkOfType(mod, name);
    if (fw) return { k: "router", r: this.newRouter(at, fw, false, isApp(mod, name)), off: [] };
    const lib: ClientLib | undefined = mod === "axios" && /^Axios(Instance|Static)$/.test(name) ? "axios" : mod === "ky" && name === "KyInstance" ? "ky" : mod === "got" && /^(Got|ExtendedGot)$/.test(name) ? "got" : undefined;
    if (lib) return { k: "client", lib, unknownBase: `${name} instance is injected; its base URL is unknown` };
    if (/^@trpc\//.test(mod) && TRPC_CLIENT_TYPE.test(name)) return { k: "trpcClient", path: [], mode: "client" };
    return NOT_ROUTER.test(mod) ? { k: "other" } : undefined;
  }

  private baseClass(cls: Class): Value | undefined {
    const e = cls.getExtends()?.getExpression();
    return e && this.evaluate(e);
  }

  /** `new C()` / `this` in C: a router when C extends one, otherwise an instance. */
  private instance(cls: Class, at?: Node): Value {
    let c: Class = cls;
    for (let i = 0; i < 10; i++) {
      const b = this.baseClass(c);
      if (b?.k === "pkg") {
        const fw = frameworkOf(b.mod, b.name);
        if (fw) return { k: "router", r: this.newRouter(at && Node.isParameterDeclaration(at) ? at : cls, fw, false, isApp(b.mod, b.name)), off: [] };
      }
      if (b?.k !== "class") break;
      c = b.node;
    }
    return { k: "inst", node: cls };
  }

  private hasUnknownBase(cls: Class): boolean {
    for (let c = cls, i = 0; i < 10; i++) {
      if (!c.getExtends()) return false;
      const b = this.baseClass(c);
      if (b?.k !== "class") return !(b?.k === "pkg" && NOT_ROUTER.test(b.mod));
      c = b.node;
    }
    return false;
  }

  private ctorOf(cls: Class): Fn | undefined {
    for (let c = cls, i = 0; i < 10; i++) {
      const own = c.getConstructors()[0];
      if (own) return own;
      const b = this.baseClass(c);
      if (b?.k !== "class") return undefined;
      c = b.node;
    }
    return undefined;
  }

  member(v: Value, name: string, env?: Env): Value | undefined {
    this.ready();
    switch (v.k) {
      case "pkg":
        if (clientLib(v.mod, v.name) && name === "default") return v;
        return { k: "pkg", mod: v.mod, name: ROOT_NAMES.has(v.name) ? name : `${v.name}.${name}` };
      case "file":
        return this.exported(v.sf, name);
      case "obj": {
        const p = objectProp(v.node, name);
        if (p) return Node.isMethodDeclaration(p) ? { k: "fn", node: p } : isFn(p) && Node.isGetAccessorDeclaration(p) ? this.returned({ k: "fn", node: p }, [], env) : this.evaluate(p, env);
        if (!Node.isObjectLiteralExpression(v.node) || this.spreading.has(v.node)) return undefined; // x = { ...x }
        this.spreading.add(v.node);
        try {
          for (const s of v.node.getProperties()) {
            if (!Node.isSpreadAssignment(s)) continue;
            const from = this.evaluate(s.getExpression(), env);
            const m = from && from.k !== "router" ? this.member(from, name, env) : undefined;
            if (m) return m;
          }
        } finally {
          this.spreading.delete(v.node);
        }
        return undefined;
      }
      case "multi": {
        const items = v.items.flatMap((i) => {
          const m = this.member(i.v, name, env);
          return m ? [{ ...i, v: m }] : [];
        });
        return items.length ? { k: "multi", items } : undefined;
      }
      case "class":
      case "inst":
        return this.classMember(v.node, name, v.k === "class");
      case "trpc":
        return { k: "trpc", what: v.what === "t" ? name : v.what === "procedure" ? "procedure" : "" };
      case "trpcClient":
        return { ...v, path: [...v.path, name] };
      case "trpcContext":
        return name === "useTRPC" ? { k: "trpcContext" } : undefined;
      default:
        return undefined;
    }
  }

  private classMember(cls: Class, name: string, isStatic: boolean, depth = 0): Value | undefined {
    if (depth > 10) return undefined;
    for (const m of cls.getMembers()) {
      if (Node.isConstructorDeclaration(m)) {
        const p = isStatic ? undefined : m.getParameters().find((x) => x.isParameterProperty() && x.getName() === name);
        if (p) return this.evalDecl(p, name);
        continue;
      }
      if (!("getName" in m) || !("isStatic" in m) || m.getName() !== name || m.isStatic() !== isStatic) continue;
      if (Node.isMethodDeclaration(m)) return { k: "fn", node: m };
      if (Node.isGetAccessorDeclaration(m)) return this.returned({ k: "fn", node: m }, [], undefined);
      if (!Node.isPropertyDeclaration(m)) continue;
      const init = m.getInitializer();
      const v = init && this.evaluate(init);
      if (v && v.k !== "unk") return v.k === "str" && !isStatic ? this.fieldString(cls, name, init, v) : v;
      const assigned = this.fieldAssignment(cls, name);
      if (assigned && assigned.k !== "unk") return assigned;
      return this.typeValue(m.getTypeNode(), m) ?? { k: "unk", decl: m, name };
    }
    const assigned = isStatic ? undefined : this.fieldAssignment(cls, name);
    if (assigned) return assigned;
    const b = this.baseClass(cls);
    return b?.k === "class" ? this.classMember(b.node, name, isStatic, depth + 1) : undefined;
  }

  private fieldAssignment(cls: Class, name: string): Value | undefined {
    for (const rhs of this.assignments(cls.getSourceFile(), `this.${name}`) ?? []) {
      if (rhs.getFirstAncestor((a) => isClass(a)) !== cls) continue;
      const v = this.evaluate(rhs);
      if (v) return v.k === "str" ? this.fieldString(cls, name, undefined, v) : v;
    }
    return undefined;
  }

  /** The string held by a field: assignments at the top level of the constructor replace earlier values, others add one. */
  private fieldString(cls: Class, name: string, init: Node | undefined, first: Value & { k: "str" }): Value {
    const sf = cls.getSourceFile();
    const writes = nodesOfKind(sf, SyntaxKind.BinaryExpression, (b) => {
      if (!ts.isBinaryExpression(b) || !ts.isPropertyAccessExpression(b.left) || b.left.name.text !== name || b.left.expression.kind !== SyntaxKind.ThisKeyword) return false;
      return b.operatorToken.kind >= SyntaxKind.FirstAssignment && b.operatorToken.kind <= SyntaxKind.LastAssignment;
    }).filter((b) => b.getFirstAncestor((a) => isClass(a)) === cls);
    const isCtor = (n: Node) => Node.isConstructorDeclaration(n.getFirstAncestor((a) => isFn(a)));
    let values: Node[] = init ? [init] : [];
    for (const w of [...writes.filter(isCtor), ...writes.filter((x) => !isCtor(x))]) {
      const value = w.getOperatorToken().getKind() === SyntaxKind.EqualsToken ? w.getRight() : w;
      const always = value !== w && Node.isExpressionStatement(w.getParent()) && Node.isConstructorDeclaration(w.getParent()?.getParent()?.getParent());
      values = always ? [value] : [...values, value];
    }
    const found = values.map((x) => (writes.some((w) => w === x) ? undefined : this.evaluate(x)));
    const one = found[0];
    return one?.k === "str" && found.every((v) => v?.k === "str" && this.sameText(v.node, one.node)) ? one : { ...first, several: true };
  }

  /** Value returned by a project function; a returned parameter is replaced by the caller's argument. */
  private returned(f: { k: "fn"; node: Fn }, args: Node[], env: Env | undefined): Value | undefined {
    const exprs: Node[] = [];
    const body = Node.isArrowFunction(f.node) ? f.node.getBody() : undefined;
    if (body && !Node.isBlock(body)) exprs.push(body);
    else for (const r of f.node.getDescendantsOfKind(SyntaxKind.ReturnStatement)) {
      const e = r.getExpression();
      if (e && r.getFirstAncestor((a) => isFn(a)) === f.node) exprs.push(e);
    }
    let first: Value | undefined;
    for (const e of exprs) {
      const id = unwrap(e);
      const d = Node.isIdentifier(id) ? this.lookup(id, id.getText()) : undefined;
      const i = d ? f.node.getParameters().findIndex((p) => p === d) : -1;
      const v = i >= 0 ? args[i] && this.evaluate(args[i], env) : this.evaluate(e);
      if (v?.k === "router" || v?.k === "client" || v?.k === "trpcRouter") return v;
      if (v?.k !== "unk") first ??= v;
    }
    return first;
  }

  private evalCall(n: Call, env?: Env): Value | undefined {
    const callee = unwrap(n.getExpression());
    const args = argsOf(n);
    const isNew = Node.isNewExpression(n);
    if (!isNew && args[0] && (callee.getKind() === SyntaxKind.ImportKeyword || (Node.isIdentifier(callee) && callee.getText() === "require" && !this.lookup(callee, "require")))) {
      return Node.isStringLiteral(args[0]) ? this.moduleValue(n.getSourceFile(), args[0].getLiteralText(), "*") : this.computedModules(args[0], env);
    }
    if (!isNew && Node.isPropertyAccessExpression(callee)) {
      const name = callee.getName();
      const recv = this.evaluate(callee.getExpression(), env);
      if (name === "bind" && recv?.k === "fn") return recv;
      // import("./x").then((m) => m.router)
      if (name === "then" && recv && (recv.k === "file" || recv.k === "obj" || recv.k === "pkg")) {
        const cb = args[0] && this.evaluate(args[0], env);
        const body = cb?.k === "fn" && Node.isArrowFunction(cb.node) ? unwrap(cb.node.getBody()) : undefined;
        return body && Node.isPropertyAccessExpression(body) ? this.member(recv, body.getName()) : recv;
      }
      if (recv?.k === "router") {
        if (name === "basePath" && args[0]) return { k: "router", r: recv.r, off: [...recv.off, this.prefix(args[0], env)] };
        if (name === "route" && args.length === 1 && recv.r.fw !== "fastify" && !this.isObject(args[0], env)) return { k: "route", r: recv.r, off: recv.off, path: args[0] };
        if (VERBS.has(name) && args.length < 2 && recv.r.fw !== "hono") return undefined; // app.get("setting")
        return CHAINED.has(name) ? recv : undefined;
      }
      if (recv?.k === "route") return VERBS.has(name) ? recv : undefined;
      const lib = recv?.k === "client" ? recv.lib : recv?.k === "pkg" ? clientLib(recv.mod, recv.name) : undefined;
      if (lib && (name === "create" || name === "extend")) return this.newClient(n, lib, args, name === "extend" && recv?.k === "client" ? recv : undefined, env);
      if (recv?.k === "trpcInit") return name === "create" ? { k: "trpc", what: "t" } : recv;
      if (recv?.k === "pkg" && recv.mod === "@trpc/server" && recv.name === "initTRPC") return name === "create" ? { k: "trpc", what: "t" } : { k: "trpcInit" };
      if (recv?.k === "trpc" && recv.what === "procedure") return /^(query|mutation|subscription)$/.test(name) ? { k: "trpcProc", node: n } : recv;
      if (recv?.k === "trpcClient" && !recv.path.length) {
        if (name === "useUtils" || name === "useContext") return { ...recv, mode: "utils" };
        if (name === "createClient") return recv;
      }
    }
    if (callee.getKind() === SyntaxKind.SuperKeyword) return undefined;
    const f = this.evaluate(callee, env);
    if (!f) return undefined;
    switch (f.k) {
      case "fn":
        return this.returned(f, args, env);
      case "multi": {
        const items = f.items.flatMap((i) => {
          const r = i.v.k === "fn" ? this.returned(i.v, args, env) : undefined;
          return r ? [{ ...i, v: r }] : [];
        });
        return items.length ? { k: "multi", items } : undefined;
      }
      case "class":
        return isNew ? this.instance(f.node) : undefined;
      case "trpc":
        if (f.what === "router" || f.what === "mergeRouters") return { k: "trpcRouter", node: n, merge: f.what === "mergeRouters" };
        return f.what === "procedure" ? f : undefined;
      case "trpcContext":
        return { k: "trpcClient", path: [], mode: "client" };
      case "pkg":
        return this.packageCall(n, f.mod, f.name, args, env);
      case "other":
        return f;
      default:
        return undefined;
    }
  }

  private packageCall(n: Call, mod: string, name: string, args: Node[], env?: Env): Value | undefined {
    const fw = frameworkOf(mod, name);
    if (fw) {
      const r = this.newRouter(n, fw, false, isApp(mod, name));
      const p = KOA_ROUTER.has(mod) && args[0] ? this.optionText(args[0], "prefix", env) : undefined;
      if (p) r.base = [p];
      return { k: "router", r, off: [] };
    }
    if (mod === "@nestjs/core" && name === "NestFactory.create") return { k: "nest", node: n };
    if (mod === "fastify-plugin") {
      const f = args[0] && this.evaluate(args[0], env);
      return f?.k === "fn" ? { ...f, fp: true } : undefined;
    }
    if (mod === "koa-mount" && args.length > 0) {
      const v = this.evaluate(args[args.length - 1], env);
      return v && { k: "multi", items: [{ v, prefix: args.length > 1 ? args[0] : undefined }] };
    }
    if (mod === "koa-compose") {
      const list = args[0] ? this.elements(args[0], env) : [];
      return { k: "multi", items: list.map((e) => this.evaluate(e, env)).filter((v): v is Value => !!v).map((v) => ({ v })) };
    }
    if (mod === "@hono/zod-openapi" && name === "createRoute") return args[0] && this.evaluate(args[0], env);
    if (mod === "@trpc/server" && name === "lazy") {
      const f = args[0] && this.evaluate(args[0], env);
      const v = f?.k === "fn" ? this.returned(f, [], env) : undefined;
      if (v?.k !== "file") return v;
      const dflt = this.exported(v.sf, "default");
      if (dflt) return dflt;
      const routers = [...(this.scope(v.sf)?.keys() ?? [])].map((k) => this.exported(v.sf, k)).filter((x) => x?.k === "trpcRouter");
      return routers.length === 1 ? routers[0] : undefined;
    }
    if (name === "createTRPCRouter" && !mod.startsWith("@trpc/")) return { k: "trpcRouter", node: n, merge: false, assumed: true };
    if (TRPC_CLIENT_FACTORY[mod]?.test(name)) return { k: "trpcClient", path: [], mode: "client" };
    if (mod === "@trpc/tanstack-react-query" && name === "createTRPCContext") return { k: "trpcContext" };
    if (mod === "@trpc/react-query" && name === "createTRPCQueryUtils") return { k: "trpcClient", path: [], mode: "utils" };
    return NOT_ROUTER.test(mod) ? { k: "other" } : undefined;
  }

  private newClient(at: Node, lib: ClientLib, args: Node[], parent: (Value & { k: "client" }) | undefined, env?: Env): Value {
    const out: Value & { k: "client" } = { k: "client", lib, base: parent?.base, unknownBase: parent?.unknownBase, node: at };
    const key = lib === "axios" ? "baseURL" : "prefixUrl";
    for (const a of args) {
      const v = this.evaluate(a, env);
      if (v?.k === "client") Object.assign(out, { base: v.base ?? out.base, unknownBase: v.unknownBase ?? out.unknownBase }); // got.extend(other, {...})
      else if (v?.k === "obj") {
        const b = this.objectNode(v.node, key);
        if (b === null) out.unknownBase = `${lib} options are not statically known`;
        else if (b) Object.assign(out, { base: b, unknownBase: undefined });
      } else out.unknownBase = `${lib} options are not statically known: ${a.getText().slice(0, 40)}`;
    }
    return out;
  }

  /** Modules a `require()` / `import()` with a partly known path can load: every project file that matches it. */
  private computedModules(arg: Node, env?: Env): Value | undefined {
    const from = arg.getSourceFile();
    const here = dirname(from.getFilePath());
    const e = unwrap(arg);
    const callee = Node.isCallExpression(e) ? unwrap(e.getExpression()) : undefined;
    const fn = callee && (Node.isPropertyAccessExpression(callee) ? callee.getName() : callee.getText());
    let text: string;
    if (Node.isCallExpression(e) && (fn === "join" || fn === "resolve") && e.getArguments().length) {
      const [first, ...rest] = e.getArguments();
      text = join(this.pathOf(first, env) ?? this.text(first, env).text, ...rest.map((a) => this.text(a, env).text));
    } else text = this.text(e, env).text;
    text = text.replace(/^\$\{__dirname\}/, () => here);
    if (!/^\.{0,2}\//.test(text)) return undefined;
    const path = resolve(here, text);
    if (!path.includes("${")) {
      const f = sourceFileAt(this.ctx, path);
      return f && (this.moduleExports(f) ?? { k: "file", sf: f });
    }
    const parts = path.replace(/\.(?:[cm]?[jt]s|[jt]sx)$/, "").replace(/(?:\$\{[^}]*\})+/g, "\0").split("\0");
    if (parts.length > 4) return undefined; // keeps the pattern cheap to match
    const re = new RegExp(`^${parts.map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("[^/]+")}(?:/index)?\\.(?:[cm]?[jt]s|[jt]sx)$`);
    const files = tsFiles(this.ctx).filter((f) => f !== from && re.test(f.getFilePath()) && !isTestFile(this.ctx.relPath(f.getFilePath())));
    if (!files.length || files.length > MAX_PATHS * 2) return undefined;
    const note = `module loaded by a computed path: ${arg.getText().replace(/\s+/g, " ").slice(0, 60)}`;
    return { k: "multi", items: files.map((f) => ({ v: this.moduleExports(f) ?? { k: "file", sf: f }, note })) };
  }

  // ---------------------------------------------------------------- objects, arrays, strings, loops

  /** Property node of an object literal, following spreads; null when an unknown spread may define it. */
  private objectNode(obj: Node, name: string, depth = 0): Node | undefined | null {
    const own = objectProp(obj, name);
    if (own) return own;
    if (!Node.isObjectLiteralExpression(obj) || depth > 4) return undefined;
    let unknown = false;
    for (const s of obj.getProperties()) {
      if (!Node.isSpreadAssignment(s)) continue;
      const v = this.evaluate(s.getExpression());
      const p = v?.k === "obj" ? this.objectNode(v.node, name, depth + 1) : null;
      if (p) return p;
      unknown ||= p === null;
    }
    return unknown ? null : undefined;
  }

  /** Expression of `options.<name>`, for literal or statically known options. */
  option(options: Node | undefined, name: string): Node | undefined {
    this.ready();
    const v = options && this.evaluate(options);
    return (v?.k === "obj" && this.objectNode(v.node, name)) || undefined;
  }

  /**
   * `options.<name>` for each value the options can have (one per side of a conditional): its expression, nothing
   * when the property is absent, or `unknown` when the options or a spread in them are not statically known.
   */
  settings(options: Node | undefined, name: string): { node?: Node; unknown?: boolean; note?: string }[] {
    this.ready();
    if (!options) return [{}];
    return this.alternatives(options).map((n) => {
      const e = unwrap(n);
      if (/^(undefined|null)$/.test(e.getText())) return {};
      const v = this.evaluate(e);
      const node = v?.k === "obj" ? this.objectNode(v.node, name) : null;
      const d = Node.isIdentifier(e) ? this.lookup(e, e.getText()) : undefined;
      const set = d ? (this.assignments(e.getSourceFile(), `${e.getText()}.${name}`) ?? []).filter((r) => this.lookup(r, e.getText()) === d) : [];
      if (set.length === 1 && node === undefined) return { node: set[0], note: `${e.getText()}.${name} is assigned after its declaration` };
      return node === null || set.length ? { unknown: true } : { node };
    });
  }

  /** The sides of a conditional or default expression (also behind a variable); other expressions as they are. */
  alternatives(n: Node, env?: Env, depth = 0): Node[] {
    const u = unwrap(n);
    if (depth > 5) return [n];
    if (Node.isConditionalExpression(u)) return [u.getWhenTrue(), u.getWhenFalse()].flatMap((x) => this.alternatives(x, env, depth + 1));
    if (Node.isBinaryExpression(u)) {
      const op = u.getOperatorToken().getKind();
      if (op === SyntaxKind.BarBarToken || op === SyntaxKind.QuestionQuestionToken) return [u.getLeft(), u.getRight()].flatMap((x) => this.alternatives(x, env, depth + 1));
      if (op === SyntaxKind.AmpersandAmpersandToken) return this.alternatives(u.getRight(), env, depth + 1);
    }
    if (Node.isIdentifier(u)) {
      const d = this.lookup(u, u.getText());
      const init = Node.isVariableDeclaration(d) && !env?.has(d) ? d.getInitializer() : undefined;
      const e = init && unwrap(init);
      if (Node.isConditionalExpression(e) || Node.isBinaryExpression(e)) {
        const sides = this.alternatives(e, env, depth + 1);
        if (sides.length > 1) return sides;
      }
    }
    return [n];
  }

  private isObject(n: Node, env?: Env): boolean {
    return this.evaluate(n, env)?.k === "obj";
  }

  /** Text of `options.<name>`; undefined when absent, a problem when the options are not statically known. */
  private optionText(options: Node, name: string, env?: Env): Resolved | undefined {
    const v = this.evaluate(options, env);
    const p = v?.k === "obj" ? this.objectNode(v.node, name) : v?.k === "fn" || !v || v.k === "router" || v.k === "unk" ? null : undefined;
    if (p === null) return unresolvedPrefix(options);
    return p && this.prefix(p, env);
  }

  /** Arguments of every `list.push(...)` on the variable, field or property that holds this array literal. */
  private pushed(arr: Node): Node[] {
    let up = arr.getParent();
    while (Node.isAsExpression(up) || Node.isParenthesizedExpression(up) || Node.isSatisfiesExpression(up) || Node.isTypeAssertion(up)) up = up.getParent();
    const left = Node.isBinaryExpression(up) && up.getOperatorToken().getKind() === SyntaxKind.EqualsToken ? up.getLeft() : undefined;
    const name = Node.isVariableDeclaration(up) || Node.isPropertyDeclaration(up) || Node.isPropertyAssignment(up) ? up.getName() : left && receiverName(left);
    if (!name) return [];
    if (!this.pushes) {
      this.pushes = new Map();
      for (const sf of tsFiles(this.ctx)) {
        for (const c of nodesOfKind(sf, SyntaxKind.CallExpression, (x) => ts.isCallExpression(x) && x.arguments.length > 0 && ts.isPropertyAccessExpression(x.expression) && /^(push|unshift)$/.test(x.expression.name.text))) {
          const key = receiverName((c.getExpression() as import("ts-morph").PropertyAccessExpression).getExpression());
          const l = this.pushes.get(key);
          if (l) l.push(c);
          else this.pushes.set(key, [c]);
        }
      }
    }
    const inTest = (n: Node) => isTestFile(this.ctx.relPath(n.getSourceFile().getFilePath()));
    return (this.pushes.get(name) ?? []).flatMap((c) => {
      if (inTest(c) && !inTest(arr)) return [];
      const v = this.evaluate((c.getExpression() as import("ts-morph").PropertyAccessExpression).getExpression());
      return v?.k === "arr" && v.node === arr ? argsOf(c) : [];
    });
  }

  /** Elements of an array expression (spreads flattened, later `push`es included), or the expression itself. */
  elements(n: Node, env?: Env, depth = 0): Node[] {
    const v = this.evaluate(n, env);
    if (v?.k !== "arr" || !Node.isArrayLiteralExpression(v.node) || depth > 4) return [n];
    return [...v.node.getElements(), ...this.pushed(v.node)].flatMap((e) => (Node.isSpreadElement(e) ? this.elements(e.getExpression(), env, depth + 1) : [e]));
  }

  /** resolveString plus loop variables and values reached only through `evaluate` (default imports, barrels). */
  text(expr: Node, env?: Env): Resolved {
    this.ready();
    const n = unwrap(expr);
    const item = env && this.item(n, env);
    if (item) {
      const r = item.text !== undefined ? lit(item.text) : item.node && item.node !== n ? this.text(item.node) : undefined;
      if (r) return { ...r, notes: [`value passed as ${n.getText().slice(0, 40)}`, ...r.notes] };
    }
    const r = resolveString(this.ctx, n);
    if (!r.problems.length) return r;
    if (Node.isTemplateExpression(n)) return concat([lit(n.getHead().getLiteralText()), ...n.getTemplateSpans().flatMap((s) => [this.text(s.getExpression(), env), lit(s.getLiteral().getLiteralText())])]);
    if (Node.isBinaryExpression(n) && n.getOperatorToken().getKind() === SyntaxKind.PlusToken) return concat([this.text(n.getLeft(), env), this.text(n.getRight(), env)]);
    if (!(Node.isIdentifier(n) || Node.isPropertyAccessExpression(n) || Node.isConditionalExpression(n))) return r;
    const v = this.evaluate(n);
    if (v?.k !== "str") return r;
    if (v.several || v.node === n || Node.isIdentifier(v.node) || Node.isConditionalExpression(v.node)) return { ...r, problems: [`${n.getText().replace(/\s+/g, " ").slice(0, 60)} has several possible values`] };
    const s = resolveString(this.ctx, v.node);
    return { ...s, notes: [`value of ${n.getText().slice(0, 40)}`, ...s.notes] };
  }

  private item(n: Node, env: Env): Item | undefined {
    n = unwrap(n);
    if (Node.isIdentifier(n)) {
      const d = this.lookup(n, n.getText());
      return d && env.get(d);
    }
    if (!Node.isPropertyAccessExpression(n)) return undefined;
    const o = this.item(n.getExpression(), env)?.node;
    const v = o && this.evaluate(o);
    const p = v?.k === "obj" ? this.objectNode(v.node, n.getName()) : undefined;
    return p ? { node: p } : undefined;
  }

  /** Literal keys of an object, with their values. */
  private entries(n: Node): [Item, Item][] | undefined {
    const o = this.evaluate(n);
    if (o?.k !== "obj" || !Node.isObjectLiteralExpression(o.node)) return undefined;
    return o.node.getProperties().flatMap((p): [Item, Item][] => {
      if (!Node.isPropertyAssignment(p) && !Node.isShorthandPropertyAssignment(p)) return [];
      return [[{ text: p.getName().replace(/^["'`]|["'`]$/g, "") }, { node: Node.isPropertyAssignment(p) ? p.getInitializer() : p.getNameNode() }]];
    });
  }

  /** Items iterated by `X.forEach(...)` / `for (... of X)` when X is a literal array or Object.entries/values/keys of a literal. */
  private iterated(n: Node): Item[] | undefined {
    n = unwrap(n);
    const m = Node.isCallExpression(n) ? /^Object\.(entries|values|keys)$/.exec(n.getExpression().getText()) : null;
    if (m && Node.isCallExpression(n) && n.getArguments()[0]) {
      return this.entries(n.getArguments()[0])?.map(([key, value]): Item => (m[1] === "entries" ? { pair: [key, value] } : m[1] === "values" ? value : key));
    }
    const v = this.evaluate(n);
    if (v?.k === "arr") return this.elements(n).map((node) => ({ node }));
    // a list parameter: the array literals passed at the call sites
    const lists = v?.k === "router" && v.r.flows ? this.passed(v.r).filter((x) => x.k === "arr") : [];
    return lists.length ? [...new Set(lists.flatMap((l) => (l.k === "arr" ? this.elements(l.node) : [])))].map((node) => ({ node })) : undefined;
  }

  /** Values that reach a parameter, through any number of calls. */
  private passed(p: Router, seen = new Set<Router>()): Value[] {
    if (seen.has(p)) return [];
    seen.add(p);
    return (p.flows ?? []).flatMap((f) => (f.v.k === "router" && f.v.r.flows ? this.passed(f.v.r, seen) : [f.v]));
  }

  /** `n`'s loop environments, combined with the arguments of each call of the enclosing project function. */
  private callerEnvs(n: Node): (Env | undefined)[] {
    const loops = this.envs(n);
    for (let a = n.getParent(); a; a = a.getParent()) {
      const sites = isFn(a) ? this.callSites.get(a) : undefined;
      if (!sites?.length || sites.length * loops.length > MAX_PATHS * 10) continue;
      const params = (a as Fn).getParameters();
      return sites.flatMap((s) =>
        loops.map((l) => {
          const env: Env = new Map(l ?? []);
          params.forEach((p, i) => s[i] && this.bindItem(p.getNameNode(), p, s[i]!, env));
          return env;
        }),
      );
    }
    return loops;
  }

  private bindItem(name: Node, decl: Node, it: Item, env: Env): void {
    if (Node.isIdentifier(name)) env.set(decl, it);
    else if (Node.isObjectBindingPattern(name)) {
      const v = it.node && this.evaluate(it.node);
      for (const e of name.getElements()) {
        const p = v?.k === "obj" ? this.objectNode(v.node, propKey(e)) : undefined;
        if (p) this.bindItem(e.getNameNode(), e, { node: p }, env);
      }
    } else if (Node.isArrayBindingPattern(name)) {
      const parts = it.pair ?? (it.node ? this.elements(it.node).map((node): Item => ({ node })) : []);
      name.getElements().forEach((e, i) => {
        if (Node.isBindingElement(e) && parts[i]) this.bindItem(e.getNameNode(), e, parts[i], env);
      });
    }
  }

  /** One environment per iteration of the literal loops enclosing `n`; `[undefined]` outside such loops. */
  private envs(n: Node): (Env | undefined)[] {
    for (let a = n.getParent(); a; a = a.getParent()) {
      if (!Node.isForOfStatement(a) && !Node.isForInStatement(a) && !isFn(a)) continue;
      if (!this.loopMemo.has(a)) this.loopMemo.set(a, this.loopEnvs(a));
      const e = this.loopMemo.get(a);
      if (e) return e;
    }
    return [undefined];
  }

  private loopEnvs(a: Node): Env[] | undefined {
    let name: Node | undefined;
    let decl: Node | undefined;
    let over: Node | undefined;
    if (Node.isForOfStatement(a) || Node.isForInStatement(a)) {
      const init = a.getInitializer();
      decl = Node.isVariableDeclarationList(init) ? init.getDeclarations()[0] : undefined;
      name = Node.isVariableDeclaration(decl) ? decl.getNameNode() : undefined;
      over = a.getExpression();
    } else {
      const call = a.getParent();
      const callee = Node.isCallExpression(call) && call.getArguments()[0] === a ? call.getExpression() : undefined;
      if (!callee || !Node.isPropertyAccessExpression(callee) || !/^(forEach|map)$/.test(callee.getName())) return undefined;
      decl = (a as Fn).getParameters()[0];
      name = Node.isParameterDeclaration(decl) ? decl.getNameNode() : undefined;
      over = callee.getExpression();
    }
    const items = over && name && decl ? (Node.isForInStatement(a) ? this.entries(over)?.map(([key]) => key) : this.iterated(over)) : undefined;
    if (!items || items.length > MAX_PATHS) return undefined;
    const outer = this.envs(a);
    if (outer.length * items.length > 1000) return undefined;
    return outer.flatMap((o) =>
      items.map((it) => {
        const env: Env = new Map(o ?? []);
        this.bindItem(name!, decl!, it, env);
        return env;
      }),
    );
  }

  private prefix(n: Node, env?: Env): Resolved {
    const r = this.text(n, env);
    if (!r.problems.length) return r;
    const u = unresolvedPrefix(n);
    // `/api/${version}` keeps its known part; a wholly unknown prefix adds nothing to the path
    return { ...u, text: /^\//.test(r.text) ? r.text : r.text.replace(/^\$\{[^}]*\}/, ""), notes: r.notes, evidence: r.evidence };
  }

  // ---------------------------------------------------------------- mounts and flows

  /**
   * Value of a mounted expression. A router or plugin handed to a call of unknown origin (`asyncify(router)`) is taken
   * to be what the call returns, with a note; applications are not, since middleware factories often receive one.
   */
  private mounted(n: Node, env: Env | undefined, depth = 0): Value | undefined {
    const v = this.evaluate(n, env);
    if ((v && v.k !== "unk" && v.k !== "pkg") || depth > 3) return v;
    const u = unwrap(v?.k === "unk" && v.init ? v.init : n);
    if (!Node.isCallExpression(u) && !Node.isNewExpression(u)) return v;
    const f = this.evaluate(u.getExpression(), env);
    if (f && f.k !== "pkg" && f.k !== "unk" && f.k !== "fn") return v;
    const note = `passed through ${u.getExpression().getText().replace(/\s+/g, " ").slice(0, 40)}()`;
    const items = argsOf(u).flatMap((a) => this.elements(a, env)).flatMap((a) => {
      const x = this.mounted(a, env, depth + 1);
      const ok = x?.k === "router" ? (x.r.flows ? x.r.fw !== "unknown" || this.sources(x.r).length > 0 : !x.r.app || x.r.fw === "hono" || x.r.fw === "koa") : x?.k === "fn" || x?.k === "multi" || x?.k === "file";
      return x && ok ? [{ v: x, note }] : [];
    });
    return items.length ? { k: "multi", items } : v;
  }

  /** The plugins or routers of a (nested) `multi`, each with the notes on how it was reached. */
  private flat(v: Value | undefined, notes: Resolved[] = []): { v: Value; notes: Resolved[] }[] {
    if (v?.k !== "multi") return v ? [{ v, notes }] : [];
    return v.items.flatMap((i) => this.flat(i.v, i.note ? [...notes, noted(i.note)] : notes));
  }

  private collect(): void {
    const push = (sub: Router, to: View, prefix: Resolved[], file: string) => {
      if (!(isTestFile(file) && !isTestFile(sub.file))) sub.parents.push({ to, prefix });
    };
    const mount = (v: Value | undefined, to: View, prefix: Resolved[], file: string, env: Env | undefined): void => {
      if (!v) return;
      if (v.k === "file" || (v.k === "obj" && objectProp(v.node, "default"))) return mount(this.member(v, "default"), to, prefix, file, env);
      if (v.k === "multi") for (const i of v.items) mount(i.v, to, [...prefix, ...(i.prefix ? [this.prefix(i.prefix, env)] : []), ...(i.note ? [noted(i.note)] : [])], file, env);
      const sub = v.k === "router" ? v.r : v.k === "unk" && SERVER_RECEIVER.test(v.name) ? this.weakRouter(v) : undefined;
      if (!sub) return;
      const src = sub.flows ? this.sources(sub) : [];
      for (const r of src.length ? src : [sub]) push(r, to, prefix, file);
    };
    const addSite = (fn: Node, items: (Item | undefined)[], file: string) => {
      if (isTestFile(file) && !isTestFile(this.ctx.relPath(fn.getSourceFile().getFilePath()))) return;
      const l = this.callSites.get(fn);
      if (l) l.push(items);
      else this.callSites.set(fn, [items]);
    };
    const flow = (param: Node | undefined, v: Value | undefined, prefix: Resolved[], plugin: boolean, file: string) => {
      if (!v || !Node.isParameterDeclaration(param)) return;
      const name = param.getNameNode();
      const add = (d: Node, text: string, value: Value) => {
        const t = this.evalDecl(d, text);
        if (t?.k === "router") t.r.flows?.push({ v: value, prefix, plugin, test: isTestFile(file) && !isTestFile(t.r.file) });
      };
      if (Node.isObjectBindingPattern(name)) {
        for (const e of name.getElements()) {
          const m = v.k === "router" ? undefined : this.member(v, propKey(e));
          if (m && Node.isIdentifier(e.getNameNode())) add(e, e.getName(), m);
        }
      } else add(param, param.getName(), v);
    };
    const argItem = (n: Node, env?: Env): Item => (env && this.item(n, env)) || { node: n };

    // ---- pass 1: arguments flowing into project functions and constructors
    const mounts: { call: import("ts-morph").CallExpression; file: string }[] = [];
    const files = tsFiles(this.ctx);
    const names = declaredNames(files);
    const keep = (n: ts.Node) => mayCallProject(n, names);
    for (const sf of files) {
      const file = this.ctx.relPath(sf.getFilePath());
      const calls: Call[] = [...nodesOfKind(sf, SyntaxKind.CallExpression, keep), ...nodesOfKind(sf, SyntaxKind.NewExpression, keep)];
      for (const call of calls) {
        const args = argsOf(call);
        if (!args.length) continue;
        const callee = unwrap(call.getExpression());
        if (Node.isCallExpression(call) && Node.isPropertyAccessExpression(callee) && MOUNTS.has(callee.getName())) mounts.push({ call, file });
        for (const env of this.envs(call)) {
          let fns: { fn: Fn | undefined; notes: Resolved[] }[];
          if (callee.getKind() === SyntaxKind.SuperKeyword) {
            const cls = call.getFirstAncestor((a) => isClass(a));
            const b = isClass(cls) ? this.baseClass(cls) : undefined;
            fns = [{ fn: b?.k === "class" ? this.ctorOf(b.node) : undefined, notes: [] }];
          } else {
            fns = this.flat(this.evaluate(callee, env)).map(({ v: f, notes }) => ({ fn: f.k === "fn" ? f.node : f.k === "class" ? this.ctorOf(f.node) : undefined, notes }));
          }
          for (const { fn, notes } of fns) {
            if (!fn) continue;
            fn.getParameters().forEach((p, i) => args[i] && flow(p, this.evaluate(args[i], env), notes, false, file));
            addSite(fn, args.map((a) => argItem(a, env)), file);
          }
        }
      }
    }
    this.loopMemo.clear(); // loops over list parameters can be unrolled now

    // ---- pass 2: mounts. One that depends on a parameter (mounted router or prefix) is retried per call site
    const run = (m: (typeof mounts)[number], envs: (Env | undefined)[], final: boolean): boolean => {
      const { call, file } = m;
      const callee = unwrap(call.getExpression());
      if (!Node.isPropertyAccessExpression(callee)) return true;
      const args = call.getArguments().map((a) => (Node.isSpreadElement(a) ? a.getExpression() : a));
      const name = callee.getName();
      const todo: (() => void)[] = [];
      for (const env of envs) {
        const to = this.serverView(this.evaluate(callee.getExpression(), env), callee.getExpression());
        if (!to) continue;
        const ready = (p: Resolved | undefined) => final || !p?.problems.length;
        if (name === "prefix") {
          if (to.r.fw === "koa") to.r.base = [this.prefix(args[0], env)];
        } else if (name === "register") {
          if (to.r.fw !== "fastify" && to.r.fw !== "unknown") continue;
          const auto = this.evaluate(args[0], env);
          if (auto?.k === "pkg" && AUTOLOAD.has(auto.mod)) {
            const mounts = this.autoload(args[1], env, final);
            if (!mounts) return false;
            for (const x of mounts) todo.push(() => flow(x.param, { k: "router", ...to }, x.prefix, true, file));
            continue;
          }
          const typed = SERVER_RECEIVER.test(receiverName(callee.getExpression())) || !to.r.weak;
          for (const { v, notes } of this.alternatives(args[0], env).flatMap((a) => this.flat(this.mounted(a, env)))) {
            const plugin = v.k === "file" || (v.k === "obj" && objectProp(v.node, "default")) ? this.member(v, "default") : v;
            if (plugin?.k !== "fn") continue;
            const fn = plugin.node;
            const p = args[1] && !plugin.fp ? this.optionText(args[1], "prefix", env) : undefined;
            if (!ready(p)) return false;
            todo.push(() => {
              flow(fn.getParameters()[0], { k: "router", ...to }, [...(p ? [p] : []), ...notes], typed, file);
              // the instance is left out: inside the plugin it carries the prefix, which only the flow above knows
              addSite(fn, [undefined, args[1] && argItem(args[1], env)], file);
            });
          }
        } else {
          const isPath = name === "route" ? args.length === 2 : this.isPathArg(args[0], args.length, env);
          if (name === "route" && !isPath) continue;
          const paths = isPath ? this.elements(args[0], env).map((p) => this.prefix(p, env)) : [undefined];
          const subs = (isPath ? args.slice(1) : args).flatMap((a) => this.alternatives(a, env)).flatMap((a) => this.elements(a, env)).flatMap((a) => this.alternatives(a, env)).map((e): Value | undefined => {
            const v = this.mounted(e, env);
            const by = e.getParent();
            const pushed = Node.isCallExpression(by) && by !== call && /\.(push|unshift)$/.test(by.getExpression().getText());
            return v && pushed ? { k: "multi", items: [{ v, note: `mounted from a list filled with ${by.getExpression().getText().slice(0, 40)}()` }] } : v;
          });
          if (!paths.every(ready) && subs.some((v) => v)) return false;
          for (const v of subs) {
            if (!final && this.flat(v).some((x) => x.v.k === "router" && x.v.r.flows)) return false;
            for (const p of paths) todo.push(() => mount(v, to, p ? [p] : [], file, env));
          }
        }
      }
      for (const f of todo) f();
      return true;
    };
    const later = mounts.filter((m) => !run(m, this.envs(m.call), false));
    for (const m of later) run(m, this.callerEnvs(m.call), true);
  }

  // ---------------------------------------------------------------- @fastify/autoload

  /**
   * Plugins loaded by `register(autoload, options)` with their prefixes; undefined when the options have to be
   * resolved per call site first. As the package does: a directory with an `index` file loads only that file (plus
   * its subdirectories); the prefix is `options.prefix` + the directory path, where a file's `autoPrefix` replaces
   * the directory path (or follows it, `appendAutoPrefix`) and `prefixOverride` replaces everything; files wrapped
   * in fastify-plugin, and all files under `encapsulate: false`, get no prefix.
   */
  private autoload(options: Node | undefined, env: Env | undefined, final: boolean): { param: Node | undefined; prefix: Resolved[] }[] | undefined {
    const o = options && this.evaluate(options, env);
    const opt = (name: string) => (o?.k === "obj" ? this.objectNode(o.node, name) : null);
    const dirNode = opt("dir");
    const dir = dirNode && this.pathOf(dirNode, env);
    if (!dir) {
      if (!final) return undefined;
      this.unknownAutoload = `the directory loaded by @fastify/autoload is not statically resolvable${dirNode ? `: ${dirNode.getText().replace(/\s+/g, " ").slice(0, 60)}` : ""}`;
      return [];
    }
    const shared = opt("options");
    const base = shared && this.optionText(shared, "prefix", env);
    if (base?.problems.length && !final) return undefined;
    const literal = (name: string, dflt: string) => opt(name)?.getText() ?? dflt;
    const [names, append, params, depth] = [literal("dirNameRoutePrefix", "true"), literal("appendAutoPrefix", "false"), literal("routeParams", "false"), Number(literal("maxDepth", "Infinity"))];
    const filters = [opt("matchFilter"), opt("ignoreFilter")].map((n) => (n && Node.isStringLiteral(n) ? n.getLiteralText() : undefined));

    const files = tsFiles(this.ctx).filter((f) => f.getFilePath().startsWith(dir + "/") && /\.[cm]?[jt]s$/.test(f.getFilePath()));
    const indexed = new Set(files.filter((f) => /^index\./i.test(f.getBaseName())).map((f) => dirname(f.getFilePath())));
    const out: { param: Node | undefined; prefix: Resolved[] }[] = [];
    for (const sf of files) {
      const path = sf.getFilePath();
      const dirs = path.slice(dir.length + 1).split("/").slice(0, -1);
      if (isTestFile(this.ctx.relPath(path)) || dirs.length > depth) continue;
      if (/^[_.]?auto_?hooks\./i.test(sf.getBaseName()) || (indexed.has(dirname(path)) && !/^index\./i.test(sf.getBaseName()))) continue;
      const rel = path.slice(dir.length);
      if ((filters[0] && !rel.includes(filters[0])) || (filters[1] && rel.includes(filters[1]))) continue;
      if (this.pluginProperty(sf, "autoload")?.getText() === "false") continue;
      const plugin = this.moduleExports(sf) ?? this.exported(sf, "default");
      const fn = plugin?.k === "obj" ? this.member(plugin, "default") : plugin;
      if (fn?.k !== "fn") continue;

      const prefix: Resolved[] = [{ ...lit(""), notes: ["prefix derived from @fastify/autoload"] }];
      const override = this.pluginProperty(sf, "prefixOverride");
      if (fn.fp || literal("encapsulate", "true") === "false") {
        // registered without encapsulation: Fastify ignores the prefix
      } else if (override) prefix.push(this.prefix(override));
      else {
        const config = this.pluginProperty(sf, "autoConfig");
        const own = base ?? (config && this.optionText(config, "prefix"));
        if (own) prefix.push(own);
        const auto = this.pluginProperty(sf, "autoPrefix");
        if (dirs.length && (!auto || append !== "false") && names !== "false") {
          let text = "/" + dirs.join("/");
          if (params !== "false") text = text.includes("__") ? text.replace(/__/g, ":") : text.replace(/\/_/g, "/:");
          prefix.push(names === "true" ? lit(text) : { ...lit(""), problems: ["@fastify/autoload dirNameRoutePrefix is computed; the directory prefix is unknown"] });
        }
        if (auto) prefix.push(this.prefix(auto));
      }
      out.push({ param: fn.node.getParameters()[0], prefix });
    }
    return out;
  }

  /** Expression assigned to a plugin module's property: `export const x = e`, `module.exports.x = e`, `plugin.x = e`. */
  private pluginProperty(sf: SourceFile, name: string): Node | undefined {
    const d = this.scope(sf)?.get(name);
    if (Node.isVariableDeclaration(d) && d.isExported()) return d.getInitializer();
    const dflt = sf.getExportAssignments()[0]?.getExpression() ?? this.assignments(sf, "module.exports")?.at(-1) ?? sf.getFunctions().find((f) => f.isDefaultExport())?.getNameNode();
    const holders = ["module.exports", "exports", "module.exports.default", "exports.default", ...(dflt && Node.isIdentifier(dflt) ? [dflt.getText()] : [])];
    for (const h of holders) {
      const rhs = this.assignments(sf, `${h}.${name}`);
      if (rhs) return rhs[rhs.length - 1];
    }
    return undefined;
  }

  /** Absolute path of a directory expression built from `__dirname`, `import.meta`, `process.cwd()` and path helpers. */
  private pathOf(expr: Node, env?: Env, depth = 0): string | undefined {
    const n = unwrap(expr);
    const file = n.getSourceFile().getFilePath();
    if (depth > 8) return undefined;
    const text = n.getText().replace(/\s+/g, "");
    if (text === "__dirname" || text === "import.meta.dirname") return dirname(file);
    if (text === "__filename" || text === "import.meta.filename" || text === "import.meta.url") return file;
    if (text === "process.cwd()") {
      for (let d = dirname(file); ; d = dirname(d)) {
        if (this.fileSet.has(join(d, "package.json"))) return d;
        if (dirname(d) === d) return undefined;
      }
    }
    if (Node.isIdentifier(n)) {
      const item = env && this.item(n, env);
      const v = this.evaluate(n, env);
      const next = item?.node ?? (v?.k === "unk" ? v.init : v?.k === "str" ? v.node : undefined);
      return next && next !== n ? this.pathOf(next, undefined, depth + 1) : undefined;
    }
    if (Node.isPropertyAccessExpression(n) && n.getName() === "pathname") return this.pathOf(n.getExpression(), env, depth + 1);
    const lead = Node.isTemplateExpression(n) && !n.getHead().getLiteralText() ? n.getTemplateSpans()[0].getExpression() : Node.isBinaryExpression(n) && n.getOperatorToken().getKind() === SyntaxKind.PlusToken ? n.getLeft() : undefined;
    if (lead) {
      const start = this.pathOf(lead, env, depth + 1);
      const rest = Node.isBinaryExpression(n) ? this.text(n.getRight(), env) : concat((n as import("ts-morph").TemplateExpression).getTemplateSpans().flatMap((s, i) => [...(i ? [this.text(s.getExpression(), env)] : []), lit(s.getLiteral().getLiteralText())]));
      return start && !rest.problems.length ? resolve(start + rest.text) : undefined;
    }
    if (!Node.isCallExpression(n) && !Node.isNewExpression(n)) return undefined;
    const callee = unwrap(n.getExpression());
    const fn = Node.isPropertyAccessExpression(callee) ? callee.getName() : callee.getText();
    const args = argsOf(n);
    if (!args.length) return undefined;
    if (fn === "URL" && args[1]) {
      const at = this.pathOf(args[1], env, depth + 1);
      const rel = this.text(args[0], env);
      return at && !rel.problems.length ? resolve(dirname(at), rel.text) : undefined;
    }
    const first = this.pathOf(args[0], env, depth + 1);
    if (!first) return undefined;
    if (fn === "fileURLToPath") return first;
    if (fn === "dirname") return dirname(first);
    if (fn !== "join" && fn !== "resolve") return undefined;
    const parts = args.slice(1).map((a) => this.text(a, env));
    return parts.some((p) => p.problems.length) ? undefined : fn === "join" ? join(first, ...parts.map((p) => p.text)) : resolve(first, ...parts.map((p) => p.text));
  }

  /** Concrete routers that reach a parameter. */
  private sources(p: Router): Router[] {
    return [...new Set(this.passed(p).flatMap((v) => (v.k === "router" ? [v.r] : [])))];
  }

  /** Is the first argument of `use(...)` a path (not a middleware)? */
  private isPathArg(n: Node, argc: number, env?: Env): boolean {
    if (argc < 2) return false;
    const first = this.elements(n, env)[0];
    const e = first && unwrap(first);
    if (!e) return false;
    if (Node.isStringLiteral(e) || Node.isNoSubstitutionTemplateLiteral(e) || Node.isTemplateExpression(e) || Node.isBinaryExpression(e)) return true;
    if (!this.text(e, env).problems.length) return true;
    if (Node.isIdentifier(e)) {
      const d = this.lookup(e, e.getText());
      if (Node.isParameterDeclaration(d) && d.getTypeNode()?.getText() === "string") return true;
    }
    const v = this.evaluate(e, env);
    if (v?.k === "str") return true;
    if (v && v.k !== "unk" && !(v.k === "router" && v.r.flows)) return false;
    return /process\.env|(path|prefix|base|url|mount|version)\b|(Path|Prefix|Base|Url|Version|PATH|PREFIX|BASE|URL|VERSION)$/.test(e.getText());
  }

  // ---------------------------------------------------------------- receivers and paths

  /** "router" / "other" / undefined (unknown) for a parameter, from its type and the values passed in. */
  private paramKind(r: Router, seen = new Set<Router>()): "router" | "other" | undefined {
    if (r.fw !== "unknown") return "router";
    if (!r.flows || seen.has(r)) return undefined;
    seen.add(r);
    let others = 0;
    for (const f of r.flows) {
      if (f.plugin) return "router";
      const v = f.v;
      if (v.k === "router") {
        const k = v.r.weak ? undefined : v.r.flows ? this.paramKind(v.r, seen) : "router";
        if (k === "router") return k;
        if (k === "other") others++;
      } else if (v.k !== "unk" && v.k !== "pkg" && !(v.k === "inst" && this.hasUnknownBase(v.node))) others++;
    }
    return others && others === r.flows.length ? "other" : undefined;
  }

  /** The value as a server router, applying the name heuristic when its origin is unknown. */
  private serverView(v: Value | undefined, expr: Node): View | undefined {
    if (v?.k === "router") return v;
    if (v && v.k !== "unk" && v.k !== "pkg" && v.k !== "nest" && !(v.k === "inst" && this.hasUnknownBase(v.node))) return undefined;
    if (v?.k === "pkg" && NOT_ROUTER.test(v.mod)) return undefined;
    const name = receiverName(expr);
    if (!SERVER_RECEIVER.test(name)) return undefined;
    if (v?.k === "unk") return { r: this.weakRouter(v), off: [] };
    const file = this.ctx.relPath(expr.getSourceFile().getFilePath());
    const key = `${file}#${name}`;
    let r = this.named.get(key);
    if (!r) this.named.set(key, (r = { fw: "unknown", weak: true, app: true, file, base: [], parents: [] }));
    return { r, off: [] };
  }

  /** Every full prefix of a router (one per mount chain). Cycles end the chain; the work is bounded. */
  private prefixes(r: Router, stack: Router[]): { paths: Resolved[][]; cyclic: boolean } {
    const hit = this.pathMemo.get(r);
    if (hit) return { paths: hit, cyclic: false };
    if (stack.includes(r) || ++this.visits > MAX_VISITS) return { paths: [], cyclic: true };
    stack.push(r);
    const parents = [...r.parents];
    for (const f of r.flows ?? []) {
      const v = f.v.k === "unk" && SERVER_RECEIVER.test(f.v.name) ? { r: this.weakRouter(f.v), off: [] } : f.v;
      if (!f.test && "r" in v) parents.push({ to: v, prefix: f.prefix });
    }
    let cyclic = false;
    const byText = new Map<string, Resolved[]>();
    for (const p of parents) {
      const up = this.prefixes(p.to.r, stack);
      cyclic ||= up.cyclic;
      this.visits += up.paths.length;
      for (const u of up.paths) {
        const full = [...u, ...p.to.off, ...p.prefix];
        const key = joinPath(full).text;
        const prev = byText.get(key);
        // the same path reached twice: keep the better resolved one
        if (!prev || weight(full) < weight(prev)) if (prev || byText.size < MAX_PATHS) byText.set(key, full);
      }
    }
    stack.pop();
    if (!byText.size && (!cyclic || !stack.length)) byText.set("", r.app ? [] : [this.unmounted(r)]);
    const paths = [...byText.values()].map((p) => [...p, ...r.base]);
    if (!cyclic || !stack.length) this.pathMemo.set(r, paths);
    return { paths, cyclic };
  }

  private unmounted(r: Router): Resolved {
    const why = (r.fw === "fastify" || (r.fw === "unknown" && r.flows)) && this.unknownAutoload ? `; ${this.unknownAutoload}` : "";
    return { ...lit(""), problems: [`no mount of this router is visible, so a prefix may be missing${why}`] };
  }

  private fullPaths(view: View): Resolved[][] {
    this.visits = 0;
    return this.prefixes(view.r, []).paths.map((p) => [...p, ...view.off]);
  }

  /** Server routes registered by a call expression; undefined when it registers none. */
  routes(call: import("ts-morph").CallExpression): RouteResult | undefined {
    const callee = unwrap(call.getExpression());
    const args = call.getArguments();
    const access = Node.isPropertyAccessExpression(callee) || Node.isElementAccessExpression(callee) ? callee : undefined;
    if (!access || !args.length) return undefined;
    const fixed = Node.isPropertyAccessExpression(access) ? access.getName() : undefined;
    if (fixed !== undefined && !VERBS.has(fixed) && fixed !== "route" && fixed !== "on" && fixed !== "openapi") return undefined;
    const out = this.routesIn(call, access, fixed, this.envs(call));
    if (out.problems.length || out.hits.some((h) => h.path.problems.length)) {
      // the path may be built from a parameter: use the arguments of each call
      const byCall = this.routesIn(call, access, fixed, this.callerEnvs(call));
      if (byCall.hits.length && !byCall.problems.length) return byCall;
    }
    return out.hits.length || out.problems.length ? out : undefined;
  }

  private routesIn(call: import("ts-morph").CallExpression, access: import("ts-morph").PropertyAccessExpression | import("ts-morph").ElementAccessExpression, fixed: string | undefined, envs: (Env | undefined)[]): RouteResult {
    const args = call.getArguments();
    const out: RouteResult = { hits: [], problems: [] };
    for (const env of envs) {
      const v = this.evaluate(access.getExpression(), env);
      if (v?.k === "route" || (!v && fixed && VERBS.has(fixed))) {
        const chain = v ?? this.weakRoute(access.getExpression());
        if (chain?.k === "route") {
          const kind = chain.r.flows ? this.paramKind(chain.r) : chain.r.weak ? undefined : "router";
          if (kind === "other" || (!kind && !this.handlerLike(args[args.length - 1], env))) continue;
          if (fixed && VERBS.has(fixed) && !(fixed === "all" && hasVerbSibling(call))) this.addHits(out, chain, [fixed], [chain.path], env, kind ? undefined : access.getExpression());
          continue;
        }
      }
      const view = this.serverView(v, access.getExpression());
      if (!view) continue;
      const kind = view.r.flows ? this.paramKind(view.r) : view.r.weak ? undefined : "router";
      if (kind === "other" || (!kind && !SERVER_RECEIVER.test(receiverName(access.getExpression())))) continue;
      const known = kind === "router";
      const byNameOnly = known ? undefined : access.getExpression();
      let name = fixed;
      if (name === undefined) {
        const key = Node.isElementAccessExpression(access) ? access.getArgumentExpression() : undefined;
        if (!known || !key || args.length < 2) continue;
        const m = this.text(key, env);
        name = m.problems.length ? "*" : m.text.toLowerCase();
        if (name !== "*" && !VERBS.has(name)) continue;
      }
      if (name === "openapi" || name === "route") {
        const o = this.evaluate(args[0], env);
        if (o?.k !== "obj" || (name === "openapi" && view.r.fw !== "hono")) continue;
        const url = this.objectNode(o.node, "url") ?? this.objectNode(o.node, "path");
        if (!url || (!known && !objectProp(o.node, "handler"))) continue;
        const m = this.objectNode(o.node, "method");
        const methods = m ? this.elements(m).map((e) => this.text(e)).map((r) => (r.problems.length ? "*" : r.text)) : ["all"];
        this.addHits(out, view, methods, [url], undefined, byNameOnly);
      } else if (name === "on") {
        if (view.r.fw !== "hono" || args.length < 3) continue;
        const methods = this.elements(args[0], env).map((e) => this.text(e, env)).map((r) => (r.problems.length ? "*" : r.text));
        this.addHits(out, view, methods, this.elements(args[1], env), env);
      } else {
        if (args.length < 2) continue;
        let path = args[0];
        if (!known) {
          // origin unknown: `client.post(url, body)` looks the same, so the last argument has to be a handler
          if (!this.handlerLike(args[args.length - 1], env)) continue;
          if (!/^(\/|\$\{)/.test(this.text(path, env).text)) continue;
        } else if (view.r.fw === "koa" && args.length > 2 && !this.text(args[1], env).problems.length) path = args[1]; // named route
        const paths = this.elements(path, env);
        if (known && paths.some((p) => isFn(unwrap(p)))) continue; // Hono: app.get(handler)
        this.addHits(out, view, [name], paths, env, byNameOnly);
      }
    }
    return out;
  }

  /**
   * Can this argument be a route handler? Functions, handler options, wrappers around one, and imported or
   * handler-named values can; literals, objects, instances, parameters and locals that hold data cannot.
   */
  private handlerLike(n: Node, env?: Env, depth = 0): boolean {
    if (Node.isAwaitExpression(n) || depth > 5) return false;
    if (Node.isSpreadElement(n)) return this.handlerLike(n.getExpression(), env, depth + 1);
    const e = unwrap(n);
    if (isFn(e)) return true;
    const v = this.evaluate(e, env);
    if (v?.k === "fn") return true;
    if (v?.k === "obj") return !!this.objectNode(v.node, "handler");
    if (v?.k === "arr") {
      const list = this.elements(e, env);
      return list.length > 0 && list[list.length - 1] !== e && this.handlerLike(list[list.length - 1], env, depth + 1);
    }
    if (Node.isConditionalExpression(e)) return this.handlerLike(e.getWhenTrue(), env, depth + 1) || this.handlerLike(e.getWhenFalse(), env, depth + 1);
    if (Node.isCallExpression(e)) {
      const c = unwrap(e.getExpression());
      const name = Node.isPropertyAccessExpression(c) ? c.getName() : c.getText();
      return name === "bind" || HANDLER_NAME.test(name) || e.getArguments().some((a) => isFn(unwrap(a)) || (Node.isIdentifier(unwrap(a)) && HANDLER_NAME.test(a.getText())));
    }
    if (v && v.k !== "unk" && v.k !== "pkg" && !(v.k === "router" && v.r.flows)) return false;
    const names: string[] = [];
    let root = e;
    for (; Node.isPropertyAccessExpression(root); root = unwrap(root.getExpression())) names.push(root.getName());
    if (Node.isIdentifier(root)) names.push(root.getText());
    if (!names.length || !(Node.isIdentifier(root) || root.getKind() === SyntaxKind.ThisKeyword)) return false;
    if (/^(undefined|null|NaN)$/.test(names[0]) || DATA_NAME.test(names[0]) || /^[A-Z][A-Z0-9_]+$/.test(names[0])) return false;
    if (names.some((x) => HANDLER_NAME.test(x))) return true;
    const d = Node.isIdentifier(root) ? this.lookup(root, root.getText()) : root;
    if (!d) return true; // undeclared
    if (d.getFirstAncestorByKind(SyntaxKind.ImportDeclaration)) return true;
    const init = Node.isVariableDeclaration(d) ? d.getInitializer() : undefined;
    const from = init && unwrap(init);
    return !!from && Node.isCallExpression(from) && (from.getExpression().getText() === "require" || this.handlerLike(init, env, depth + 1));
  }

  /** `router.route("/x").get(h)...` where only the name of `router` is known. */
  private weakRoute(n: Node): Value | undefined {
    for (let e = unwrap(n); Node.isCallExpression(e); ) {
      const c = unwrap(e.getExpression());
      if (!Node.isPropertyAccessExpression(c)) return undefined;
      if (c.getName() === "route") {
        const a = e.getArguments();
        if (a.length !== 1 || !/^\//.test(this.text(a[0]).text)) return undefined;
        const view = this.serverView(this.evaluate(c.getExpression()), c.getExpression());
        return view && { k: "route", ...view, path: a[0] };
      }
      if (!VERBS.has(c.getName())) return undefined;
      e = unwrap(c.getExpression());
    }
    return undefined;
  }

  private addHits(out: RouteResult, view: View, methods: string[], paths: Node[], env?: Env, byNameOnly?: Node): void {
    for (const p of paths) {
      const text = p.getText();
      let own = this.text(p, env);
      if (Node.isRegularExpressionLiteral(unwrap(p)) || /^(\$\{[^}]*\})?$/.test(own.text) && own.problems.length) {
        out.problems.push(`server route path not resolvable: ${text.slice(0, 60)}`);
        continue;
      }
      if (own.text === "*") continue; // catch-all fallback, not an endpoint
      if (byNameOnly) own = { ...own, notes: [...own.notes, `server recognised only by the name \`${byNameOnly.getText().replace(/\s+/g, " ").slice(0, 40)}\``] };
      for (const pre of this.fullPaths(view)) {
        const path = pre.some((x) => x.text) ? joinPath([...pre, own]) : pre.length ? { ...concat([...pre, own]), text: own.text } : own;
        for (const m of methods) {
          const method = m === "all" || m === "*" ? "ANY" : m === "del" ? "DELETE" : normalizeMethod(m);
          out.hits.push({ method, path: m === "*" ? { ...path, problems: [...path.problems, "HTTP method not statically resolvable"] } : path, text });
        }
      }
    }
  }

  // ---------------------------------------------------------------- HTTP clients

  /** The value as an HTTP client (package root or instance); parameters are followed to a single passed client. */
  client(expr: Node): (Value & { k: "client" }) | undefined {
    let v = this.evaluate(expr);
    for (let i = 0; i < 5 && v?.k === "router" && v.r.flows && v.r.fw === "unknown"; i++) {
      const passed: Value[] = v.r.flows.filter((f) => !f.test).map((f) => f.v);
      if (!passed.length || passed.some((p) => p.k !== passed[0].k)) return undefined;
      if (passed[0].k === "client" && passed.some((p) => p.k === "client" && passed[0].k === "client" && p.base !== passed[0].base)) return { ...passed[0], base: undefined, unknownBase: "several client instances are passed in" };
      v = passed[0];
    }
    if (v?.k === "client") return this.withDefaults(v, expr);
    const lib = v?.k === "pkg" ? clientLib(v.mod, v.name) : undefined;
    if (lib) return this.withDefaults({ k: "client", lib }, expr);
    // `import axios from "@/lib/axios"` that cannot be followed
    if (unwrap(expr).getText() === "axios" && (!v || v.k === "unk" || v.k === "pkg")) return { k: "client", lib: "axios", unknownBase: "axios comes from an unresolved module; its base URL is unknown" };
    return undefined;
  }

  /** Apply `instance.defaults.baseURL = ...`, and `axios.defaults.baseURL = ...` of the same service. */
  private withDefaults(c: Value & { k: "client" }, at: Node): Value & { k: "client" } {
    if (c.lib !== "axios") return c;
    if (!this.baseUrls) {
      this.baseUrls = new Map();
      for (const sf of tsFiles(this.ctx)) {
        for (const b of rawOfKind(sf, SyntaxKind.BinaryExpression)) {
          if (!ts.isBinaryExpression(b) || b.operatorToken.kind !== SyntaxKind.EqualsToken || !ts.isPropertyAccessExpression(b.left) || b.left.name.text !== "baseURL") continue;
          const d = unwrapRaw(b.left.expression);
          if (!ts.isPropertyAccessExpression(d) || d.name.text !== "defaults") continue;
          const v = this.evaluate(wrapNode(sf, d.expression));
          const key = v?.k === "client" ? v.node : v?.k === "pkg" && clientLib(v.mod, v.name) === "axios" ? "axios" : undefined;
          if (!key) continue;
          const l = this.baseUrls.get(key);
          if (l) l.push(wrapNode(sf, b.right));
          else this.baseUrls.set(key, [wrapNode(sf, b.right)]);
        }
      }
    }
    const file = at.getSourceFile().getFilePath();
    const test = isTestFile(this.ctx.relPath(file));
    const visible = (n: Node) => test || !isTestFile(this.ctx.relPath(n.getSourceFile().getFilePath()));
    const own = c.node ? (this.baseUrls.get(c.node) ?? []).filter(visible) : [];
    const several = (l: Node[]) => new Set(l.map((n) => n.getText())).size > 1;
    if (own.length) return several(own) ? { ...c, base: undefined, unknownBase: "defaults.baseURL is assigned several values" } : { ...c, base: own[0], unknownBase: undefined };
    if (c.base || c.unknownBase) return c;
    const root = (this.baseUrls.get("axios") ?? []).filter((n) => visible(n) && this.ctx.serviceOf(n.getSourceFile().getFilePath()) === this.ctx.serviceOf(file));
    if (!root.length) return c;
    if (c.node || several(root)) return { ...c, unknownBase: "axios.defaults.baseURL may also apply" };
    return { ...c, base: root[0], unknownBase: "base URL taken from axios.defaults.baseURL" };
  }

  // ---------------------------------------------------------------- NestJS

  /** `NestFactory.create()` calls whose application this expression can hold; undefined for an unknown parameter. */
  nestApps(expr: Node): Node[] | undefined {
    const v = this.evaluate(expr);
    if (v?.k === "nest") return [v.node];
    if (v?.k !== "router" || !v.r.flows || v.r.fw !== "unknown") return [];
    const apps = this.passed(v.r).flatMap((x) => (x.k === "nest" ? [x.node] : []));
    return apps.length || v.r.flows.length ? [...new Set(apps)] : undefined;
  }
}

// ------------------------------------------------------------------ helpers

const propKey = (e: import("ts-morph").BindingElement): string => e.getPropertyNameNode()?.getText().replace(/^["']|["']$/g, "") ?? e.getName();
const weight = (rs: Resolved[]) => rs.reduce((n, r) => n + r.problems.length * 100 + r.notes.length, 0);

function objectProp(obj: Node, name: string): Node | undefined {
  if (!Node.isObjectLiteralExpression(obj)) return undefined;
  const p = obj.getProperties().find((x) => !Node.isSpreadAssignment(x) && x.getName().replace(/^["'`]|["'`]$/g, "") === name);
  if (Node.isPropertyAssignment(p)) return p.getInitializer();
  if (Node.isShorthandPropertyAssignment(p)) return p.getNameNode();
  return Node.isMethodDeclaration(p) || Node.isGetAccessorDeclaration(p) ? p : undefined;
}

const unresolvedPrefix = (n: Node): Resolved => ({ text: "", notes: [], problems: [`mount prefix is not statically resolvable: ${n.getText().replace(/\s+/g, " ").slice(0, 60)}`], evidence: [] });

function concat(rs: Resolved[], sep = ""): Resolved {
  return { text: rs.map((r) => r.text).join(sep), notes: rs.flatMap((r) => r.notes), problems: rs.flatMap((r) => r.problems), evidence: rs.flatMap((r) => r.evidence ?? []) };
}

/** Join path segments with single slashes. */
function joinPath(rs: Resolved[]): Resolved {
  const r = concat(rs);
  return { ...r, text: "/" + rs.map((x) => x.text.replace(/^\/+|\/+$/g, "")).filter(Boolean).join("/") };
}

/** Name of the object a (chained) router call starts from: `router`, `this.app` -> app, `app.get(p, h).post` -> app. */
function receiverName(n: Node): string {
  n = unwrap(n);
  while (Node.isCallExpression(n)) {
    const c = unwrap(n.getExpression());
    if (!Node.isPropertyAccessExpression(c) || !CHAINED.has(c.getName()) || (VERBS.has(c.getName()) && n.getArguments().length < 2)) return "";
    n = unwrap(c.getExpression());
  }
  return Node.isIdentifier(n) ? n.getText() : Node.isPropertyAccessExpression(n) ? n.getName() : "";
}

/** In a `route("/x")` chain, `.all(mw)` next to real verbs is a middleware, not an endpoint. */
function hasVerbSibling(call: Node): boolean {
  const verb = (c: Node | undefined) => Node.isPropertyAccessExpression(c) && VERBS.has(c.getName()) && c.getName() !== "all";
  for (let up = call.getParent(); Node.isPropertyAccessExpression(up); up = up.getParent()?.getParent()) if (verb(up)) return true;
  for (let n: Node = call; Node.isCallExpression(n); ) {
    const c = n.getExpression();
    if (verb(c)) return true;
    if (!Node.isPropertyAccessExpression(c)) break;
    n = c.getExpression();
  }
  return false;
}

/** Skip parentheses, casts and `await`, as `unwrap` does. */
export function unwrapRaw(n: ts.Expression): ts.Expression {
  while (ts.isParenthesizedExpression(n) || ts.isAsExpression(n) || ts.isNonNullExpression(n) || ts.isSatisfiesExpression(n) || ts.isTypeAssertionExpression(n) || ts.isAwaitExpression(n)) n = n.expression;
  return n;
}

const NAMED_KINDS = [
  SyntaxKind.FunctionDeclaration, SyntaxKind.ClassDeclaration, SyntaxKind.VariableDeclaration, SyntaxKind.Parameter, SyntaxKind.BindingElement,
  SyntaxKind.MethodDeclaration, SyntaxKind.GetAccessor, SyntaxKind.PropertyDeclaration, SyntaxKind.PropertyAssignment, SyntaxKind.ShorthandPropertyAssignment,
  SyntaxKind.ImportClause, SyntaxKind.ImportSpecifier, SyntaxKind.NamespaceImport, SyntaxKind.ImportEqualsDeclaration, SyntaxKind.ExportSpecifier, SyntaxKind.NamespaceExport,
];

/** Every name under which the project declares, assigns, imports or exports something. */
function declaredNames(files: SourceFile[]): Set<string> {
  const out = new Set(["default"]);
  for (const sf of files) {
    for (const kind of NAMED_KINDS) {
      for (const n of rawOfKind(sf, kind)) {
        const name = (n as ts.NamedDeclaration).name;
        if (name && (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isPrivateIdentifier(name))) out.add(name.text);
      }
    }
    for (const b of rawOfKind(sf, SyntaxKind.BinaryExpression)) if (ts.isBinaryExpression(b) && ts.isPropertyAccessExpression(b.left)) out.add(b.left.name.text);
  }
  return out;
}

/** Can this call reach a project function or be a mount? Most calls (`rows.map`, `JSON.parse`) cannot, judging by name. */
function mayCallProject(n: ts.Node, names: Set<string>): boolean {
  if ((!ts.isCallExpression(n) && !ts.isNewExpression(n)) || !n.arguments?.length) return false;
  const c = unwrapRaw(n.expression);
  if (ts.isIdentifier(c)) return names.has(c.text);
  return ts.isPropertyAccessExpression(c) ? names.has(c.name.text) || MOUNTS.has(c.name.text) : true;
}

const cache = new WeakMap<ExtractContext, Origins>();

/** Shared per scan: the router/client/tRPC extractors use one evaluation of the project. */
export function getOrigins(ctx: ExtractContext): Origins {
  let o = cache.get(ctx);
  if (!o) cache.set(ctx, (o = new Origins(ctx)));
  return o;
}
