import type { ClassDeclaration, ClassExpression, MethodDeclaration } from "ts-morph";
import type { ExtractContext } from "./types.js";
import { isTestFile, type Origins } from "./ts-routers.js";
import { declOf, passedTo } from "./ts-sdk.js";
import { Node, SyntaxKind, nodesOfKind, ts, tsFiles, unwrap, type Resolved } from "./ts-shared.js";

/**
 * NestJS HTTP routes: `@Controller()` + `@Get()`..., with the settings of the application that serves them.
 *
 * - Applications are `NestFactory.create(RootModule)` calls outside tests. A controller belongs to those whose module
 *   graph (`@Module` imports and controllers, dynamic modules, `forwardRef`) reaches it.
 * - `setGlobalPrefix(prefix, { exclude })`: exclusions match the path without prefix and version, and the method.
 * - `enableVersioning()` with URI versions (the default type) puts `v<version>` between the global prefix and the
 *   controller path: `@Version` wins over the controller's `version`, then `defaultVersion`. Other types and
 *   VERSION_NEUTRAL leave the path alone.
 * - `RouterModule.register([{ path, module, children }])` puts the module path between the version and the controller
 *   path, for the controllers registered in that very module; `exclude` sees it. A route table that is not a literal
 *   makes every controller of the application inferred.
 * - A setting made under a condition gives one route per outcome, inferred where the outcomes differ.
 * - Routes and `@Controller` are inherited from base classes; abstract classes serve nothing themselves.
 * - A controller that no application reaches takes the settings of the applications in its own service (inferred when
 *   there are any); without one its prefix is unknown, so it is inferred too.
 */
const METHODS: Record<string, string> = { Get: "GET", Post: "POST", Put: "PUT", Patch: "PATCH", Delete: "DELETE", Head: "HEAD", Options: "OPTIONS", All: "ANY" };
const SETUP = /^(create|setGlobalPrefix|enableVersioning)$/;
/** An application that serves a controller, and the module class that registers the controller there. */
interface Served {
  app: App;
  module?: Node;
  note?: string;
}
const MAX_NODES = 20000;

type Class = ClassDeclaration | ClassExpression;
export interface NestRoute {
  at: Node;
  method: string;
  path: Resolved;
  text: string;
}
interface Exclusion {
  path: RegExp;
  method?: string; // undefined: every method
}
interface Settings {
  prefix?: Resolved;
  exclude: Exclusion[];
  versions?: { prefix: Resolved; dflt?: Node };
  problems: string[];
}
interface App {
  service: string;
  /** Possible settings: more than one when a call depends on a condition. */
  settings: Settings[];
  /** Why there are several. */
  conditions: string[];
  /** RouterModule paths by module class. */
  modulePaths: Map<Node, Resolved>;
  /** Reasons that apply to every route of the application. */
  problems: string[];
}

const plain = (text: string): Resolved => ({ text, notes: [], problems: [], evidence: [] });
const short = (n: Node) => n.getText().replace(/\s+/g, " ").slice(0, 60);
const trim = (s: string) => s.replace(/^\/+|\/+$/g, "");

/** path-to-regexp subset of `exclude` paths: `:param`, `*splat`, `(.*)`, `{optional}`; undefined for anything else. */
function exclusionPattern(path: string): RegExp | undefined {
  let out = "";
  let depth = 0;
  const p = trim(path);
  for (const m of p.matchAll(/\(\.\*\)|\*\w*|:\w+|[{}]|[^(){}*:]+|./g)) {
    const t = m[0];
    if (t === "(.*)" || t === "*") out += ".*";
    else if (t[0] === "*") out += ".+";
    else if (t[0] === ":" && t.length > 1) out += "[^/]+";
    else if (t === "{") (out += "(?:"), depth++;
    else if (t === "}" && depth > 0) (out += ")?"), depth--;
    else if (/^[(){}:]$/.test(t)) return undefined;
    else out += t.replace(/[.+?^$|[\]\\]/g, "\\$&");
  }
  // few variable parts, so that matching stays cheap whatever the input
  return depth || p.length > 200 || p.split("*").length > 4 || p.split("/").some((x) => x.split(":").length > 3) ? undefined : new RegExp(`^${out}$`, "i");
}

export function nestRouting(ctx: ExtractContext, origins: Origins): (cls: Class) => NestRoute[] {
  let state: { apps: App[]; reached: Map<Node, Served[]> } | undefined;

  /** A prefix-like value: an unresolvable one keeps its known part and leaves a problem. */
  const known = (n: Node, what: string): Resolved => {
    const r = origins.text(n);
    if (!r.problems.length) return r;
    return { ...r, text: r.text.replace(/^\$\{[^}]*\}/, ""), problems: [`${what} is not statically resolvable: ${short(n)}`] };
  };

  const setPrefix = (app: Settings, args: Node[]): void => {
    const p = known(args[0], "the global prefix");
    // the order of calls in different functions is not known
    if (app.prefix && app.prefix.text !== p.text) p.problems = [...p.problems, "setGlobalPrefix() is called with several values"];
    app.prefix = p;
    app.exclude = [];
    const unknown = (n: Node) => app.problems.push(`global prefix exclusions are not statically known: ${short(n)}`);
    for (const s of origins.settings(args[1], "exclude")) {
      if (s.unknown) unknown(args[1]);
      if (!s.node) continue;
      if (origins.evaluate(s.node)?.k !== "arr") {
        unknown(s.node);
        continue;
      }
      for (const e of origins.elements(s.node)) {
        const isObject = origins.evaluate(e)?.k === "obj";
        const pathNode = isObject ? origins.option(e, "path") : e;
        const path = pathNode && origins.text(pathNode);
        const pattern = path && !path.problems.length ? exclusionPattern(path.text) : undefined;
        const m = isObject ? origins.option(e, "method") : undefined;
        const method = m && /^RequestMethod\.([A-Z]+)$/.exec(m.getText())?.[1];
        if (!pattern || (m && !method)) unknown(e);
        else app.exclude.push({ path: pattern, method: method === "ALL" ? undefined : method });
      }
    }
  };

  const setVersioning = (app: Settings, args: Node[]): void => {
    const one = (name: string) => {
      const s = origins.settings(args[0], name);
      return s.length === 1 ? s[0] : { unknown: true, node: undefined };
    };
    const type = one("type");
    const kind = type.node && /\bVersioningType\.(\w+)$/.exec(type.node.getText())?.[1];
    if (type.unknown || (type.node && !kind)) app.problems.push(`versioning options are not statically known: ${short(args[0])}`);
    else if (!kind || kind === "URI") {
      const prefix = one("prefix").node;
      app.versions = { prefix: !prefix ? plain("v") : prefix.getText() === "false" ? plain("") : known(prefix, "the version prefix"), dflt: one("defaultVersion").node };
    }
  };

  /** Innermost condition around a call that does not also cover the creation of the application. */
  const conditionOf = (call: Node, created: Node | undefined): { at: Node; side: Node } | undefined => {
    const around = new Set(created?.getAncestors());
    let side = call;
    for (let a = call.getParent(); a && !around.has(a); side = a, a = a.getParent()) {
      if (Node.isFunctionLikeDeclaration(a) || Node.isFunctionExpression(a) || Node.isArrowFunction(a)) return undefined;
      const tested = (Node.isIfStatement(a) || Node.isSwitchStatement(a)) ? a.getExpression() : Node.isConditionalExpression(a) ? a.getCondition() : Node.isBinaryExpression(a) && /^(&&|\|\||\?\?)$/.test(a.getOperatorToken().getText()) ? a.getLeft() : undefined;
      if ((tested && tested !== side) || Node.isCatchClause(a)) return { at: a, side };
    }
    return undefined;
  };

  /** The same for a helper that receives the application: `if (x) setup(app)`. */
  const helperCondition = (recv: Node, created: Node): { at: Node; side: Node } | undefined => {
    const n = unwrap(recv);
    const param = Node.isIdentifier(n) ? declOf(ctx, n) : undefined;
    const args = param ? passedTo(ctx, param).filter((a) => origins.nestApps(a)?.includes(created)) : [];
    const found = args.map((a) => conditionOf(a, created));
    return found.length && found.every((c) => c) ? found[0] : undefined;
  };

  const collect = () => {
    const apps = new Map<Node, App>();
    const roots: { app: App; module: Node }[] = [];
    const setups: { name: string; call: Node; recv: Node; args: Node[]; service: string }[] = [];
    for (const sf of tsFiles(ctx)) {
      if (isTestFile(ctx.relPath(sf.getFilePath())) || !/NestFactory|setGlobalPrefix|enableVersioning/.test(sf.getFullText())) continue;
      const service = ctx.serviceOf(sf.getFilePath());
      for (const call of nodesOfKind(sf, SyntaxKind.CallExpression, (n) => ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && SETUP.test(n.expression.name.text))) {
        const callee = call.getExpression();
        if (!Node.isPropertyAccessExpression(callee)) continue;
        const args = call.getArguments();
        if (callee.getName() !== "create") setups.push({ name: callee.getName(), call, recv: callee.getExpression(), args, service });
        else if (args[0] && origins.evaluate(call)?.k === "nest") {
          const app: App = { service, settings: [{ exclude: [], problems: [] }], conditions: [], modulePaths: new Map(), problems: [] };
          apps.set(call, app);
          roots.push({ app, module: args[0] });
        }
      }
    }
    /** Per application: the settings before an `if` whose first branch was already applied. */
    const branches = new Map<App, { at: Node; name: string; side: Node | undefined; before: Settings[] }>();
    for (const s of setups) {
      const targets = origins.nestApps(s.recv);
      // a parameter nobody is seen to pass an application to: assume the service's own
      const hit: [Node, App | undefined][] = targets ? targets.map((n) => [n, apps.get(n)]) : [...apps].filter(([, a]) => a.service === s.service);
      for (const [created, app] of hit) {
        if (!app) continue;
        if (!targets) app.problems.push(`${s.name}() is called on a parameter of unknown origin`);
        const apply = (from: Settings[]) =>
          from.map((x): Settings => {
            const next = { ...x, exclude: [...x.exclude], problems: [...x.problems] };
            if (s.name === "enableVersioning") setVersioning(next, s.args);
            else if (s.args[0]) setPrefix(next, s.args);
            return next;
          });
        const c = conditionOf(s.call, created) ?? helperCondition(s.recv, created);
        if (!c) {
          app.settings = apply(app.settings);
          branches.delete(app);
          continue;
        }
        app.conditions.push(`${s.name}() is called under a condition`);
        const other = branches.get(app);
        const side = Node.isIfStatement(c.at) ? c.side : undefined;
        // the other side of the same if/else: the settings without either call cannot occur
        if (other && side && other.at === c.at && other.name === s.name && other.side !== side) app.settings = [...app.settings.filter((x) => !other.before.includes(x)), ...apply(other.before)];
        else {
          branches.set(app, { at: c.at, name: s.name, side, before: app.settings });
          app.settings = [...app.settings, ...apply(app.settings)];
        }
        if (app.settings.length > 16) app.settings = app.settings.slice(-16);
      }
    }
    const reached = new Map<Node, Served[]>();
    for (const { app, module } of roots) walkModules(app, module, reached);
    return { apps: [...apps.values()], reached };
  };

  /** Is every element of this array expression visible (spreads of known arrays included)? */
  const isLiteralList = (n: Node, depth = 0): boolean => {
    const v = origins.alternatives(n).length === 1 ? origins.evaluate(n) : undefined;
    if (v?.k !== "arr" || !Node.isArrayLiteralExpression(v.node) || depth > 5) return false;
    return v.node.getElements().every((e) => !Node.isSpreadElement(e) || isLiteralList(e.getExpression(), depth + 1));
  };

  const classOf = (n: Node | undefined): Node | undefined => {
    const v = n && origins.evaluate(n);
    return v?.k === "class" || v?.k === "inst" ? v.node : undefined; // `module: this` in a static method
  };

  /** Route table of `RouterModule.register()`: children follow their parent's path, a class child takes it as it is. */
  const setModulePaths = (app: App, table: Node, parent?: Resolved, depth = 0): void => {
    const unknown = (n: Node): void => void app.problems.push(`RouterModule routes are not statically known: ${short(n)}`);
    if (depth > 20 || !isLiteralList(table)) return unknown(table);
    const add = (module: Node, path: Resolved) => {
      const prev = app.modulePaths.get(module);
      app.modulePaths.set(module, prev && prev.text !== path.text ? { ...path, problems: [...path.problems, "the module is registered under several RouterModule paths"] } : path);
    };
    for (const e of origins.elements(table)) {
      const cls = classOf(e);
      if (cls) {
        if (parent) add(cls, parent);
        continue;
      }
      const one = (name: string) => {
        const s = origins.settings(e, name);
        return s.length === 1 ? s[0] : { unknown: true, node: undefined };
      };
      const [path, module, children] = [one("path"), one("module"), one("children")];
      if (path.unknown || module.unknown || children.unknown) {
        unknown(e);
        continue;
      }
      let full: Resolved | undefined; // an entry without a path does not hand its parent's path down
      if (path.node) {
        const own = known(path.node, "the module path");
        full = { text: [parent?.text ?? "", own.text].map(trim).filter(Boolean).join("/"), notes: [...(parent?.notes ?? []), ...own.notes], problems: [...(parent?.problems ?? []), ...own.problems], evidence: [...(parent?.evidence ?? []), ...(own.evidence ?? [])] };
      }
      if (module.node && full) {
        const c = classOf(module.node);
        if (c) add(c, full);
        else unknown(module.node);
      }
      if (children.node) setModulePaths(app, children.node, full, depth + 1);
    }
  };

  /** Follow the module graph from a root module expression: controllers with the module that registers them. */
  const walkModules = (app: App, root: Node, reached: Map<Node, Served[]>): void => {
    const seen = new Map<Node, Set<Node | undefined>>();
    const visit = (n: Node, owner: Node | undefined): boolean => {
      const owners = seen.get(n);
      if (owners?.has(owner)) return false;
      if (owners) owners.add(owner);
      else seen.set(n, new Set([owner]));
      return true;
    };
    /** `owner` is set for expressions listed under a module's `controllers`. */
    const queue: { n: Node; owner?: Node }[] = [{ n: root }];
    const options = (o: Node, module: Node | undefined) => {
      for (const name of ["module", "imports", "controllers"]) for (const s of origins.settings(o, name)) if (s.node) queue.push({ n: s.node, owner: name === "controllers" ? module : undefined });
    };
    for (let steps = 0; queue.length && steps < MAX_NODES; steps++) {
      const { n: raw, owner } = queue.pop()!;
      const n = unwrap(raw);
      const next = (...nodes: Node[]) => queue.push(...nodes.map((x) => ({ n: x, owner })));
      if (!visit(n, owner)) continue;
      const v = origins.evaluate(n);
      if (v?.k === "class") {
        if (n !== v.node && !visit(v.node, owner)) continue;
        if (owner ? controllerDecorator(v.node) : v.node.getDecorator("Controller")) {
          const l = reached.get(v.node);
          if (l) l.push({ app, module: owner });
          else reached.set(v.node, [{ app, module: owner }]);
        }
        const module = v.node.getDecorator("Module")?.getArguments()[0];
        if (module) options(module, v.node);
      } else if (v?.k === "arr") next(...origins.elements(n));
      else if (v?.k === "obj") options(n, classOf(origins.option(n, "module")));
      const sides = origins.alternatives(n);
      if (sides.length > 1 || sides[0] !== n) next(...sides);
      if (Node.isCallExpression(n)) {
        // X.forRoot(...), forwardRef(() => X), ConditionalModule.registerWhen(X, ...)
        const c = n.getExpression();
        const recv = Node.isPropertyAccessExpression(c) ? c.getExpression() : undefined;
        const from = recv && origins.evaluate(recv);
        if (from?.k === "pkg" && from.mod === "@nestjs/core" && from.name === "RouterModule") {
          // only sets paths: the modules in the table are imported elsewhere
          if (n.getArguments()[0]) setModulePaths(app, n.getArguments()[0]);
          continue;
        }
        if (recv) next(recv);
        next(...n.getArguments());
      } else if (Node.isArrowFunction(n) && !Node.isBlock(n.getBody())) next(n.getBody());
      else if (v?.k === "unk" && v.init) next(v.init);
    }
  };

  /** The class and the classes it extends, as far as they are project code. */
  const lineage = (cls: Class): Class[] => {
    const out: Class[] = [];
    for (let c: Class | undefined = cls; c && !out.includes(c) && out.length < 20; ) {
      out.push(c);
      const e: Node | undefined = c.getExtends()?.getExpression();
      const v: ReturnType<Origins["evaluate"]> = e && origins.evaluate(e);
      c = v?.k === "class" ? v.node : undefined;
    }
    return out;
  };
  /** `@Controller` metadata is inherited: the nearest one counts. */
  const controllerDecorator = (cls: Class) => lineage(cls).map((c) => c.getDecorator("Controller")).find((d) => d);

  /** Applications that serve a controller, with what is uncertain about that. */
  const appsFor = (cls: Class): Served[] => {
    state ??= collect();
    const direct = state.reached.get(cls);
    if (direct) return direct;
    const service = ctx.serviceOf(cls.getSourceFile().getFilePath());
    const own = state.apps.filter((a) => a.service === service);
    if (own.length) return own.map((app) => ({ app, note: app.settings.some((x) => x.prefix || x.versions) || app.modulePaths.size ? "assumed to be served by the NestJS application of this service, whose modules do not visibly include the controller" : undefined }));
    return [{ app: { service, settings: [{ exclude: [], problems: [] }], conditions: [], modulePaths: new Map(), problems: ["no NestJS application that serves this controller is visible, so a global prefix or version may be missing"] } }];
  };

  const texts = (n: Node | undefined): Resolved[] => (n ? origins.elements(n).map((e) => origins.text(e)) : [plain("")]);

  /** Paths of one handler under one outcome of the application's settings. */
  const paths = (app: Settings, version: Node | undefined, modulePath: Resolved | undefined, bases: Resolved[], sub: Node | undefined, method: string): Resolved[] => {
    const versionNode = app.versions && (version ?? app.versions.dflt);
    const versions = (versionNode ? origins.elements(versionNode) : [undefined]).map((v): Resolved[] => {
      if (!v || /\bVERSION_NEUTRAL$/.test(v.getText())) return [];
      const r = known(v, "the route version");
      return [{ ...r, text: r.text && app.versions!.prefix.text + r.text, problems: [...app.versions!.prefix.problems, ...r.problems] }];
    });
    return bases.flatMap((base) =>
      texts(sub).flatMap((own) => {
        const tail = [...(modulePath ? [modulePath] : []), base, own];
        const bare = tail.map((r) => trim(r.text)).filter(Boolean).join("/");
        const excluded = app.exclude.some((x) => (!x.method || x.method === method) && x.path.test(bare));
        return versions.map((v): Resolved => {
          const parts = [...(app.prefix && !excluded ? [app.prefix] : []), ...v, ...tail];
          return {
            text: "/" + parts.map((r) => trim(r.text)).filter(Boolean).join("/"),
            notes: parts.flatMap((r) => r.notes),
            problems: [...parts.flatMap((r) => r.problems), ...app.problems],
            evidence: parts.flatMap((r) => r.evidence ?? []),
          };
        });
      }),
    );
  };

  return (cls) => {
    // an abstract class is never instantiated; its routes belong to the classes that extend it
    if (cls.isAbstract() || (!cls.getDecorator("Controller") && !cls.getExtends())) return [];
    const ctrl = controllerDecorator(cls);
    if (!ctrl) return [];
    if (!cls.getDecorator("Controller") && !(state ??= collect()).reached.has(cls)) return [];
    const arg = ctrl.getArguments()[0];
    const isObject = !!arg && origins.evaluate(arg)?.k === "obj";
    const bases = texts(isObject ? origins.option(arg, "path") : arg);
    const ctrlVersion = isObject ? origins.option(arg, "version") : undefined;
    const apps = appsFor(cls);
    const out: NestRoute[] = [];
    const methods = new Map<string, MethodDeclaration>();
    for (const c of lineage(cls)) for (const m of c.getInstanceMethods()) if (!methods.has(m.getName())) methods.set(m.getName(), m);
    for (const m of methods.values()) {
      const version = m.getDecorator("Version")?.getArguments()[0] ?? ctrlVersion;
      for (const d of m.getDecorators()) {
        const method = METHODS[d.getName()];
        if (!method) continue;
        const a = d.getArguments()[0];
        const byPath = new Map<string, Resolved>();
        for (const { app, module, note } of apps) {
          const modulePath = module && app.modulePaths.get(module);
          const found = app.settings.map((x) => new Map(paths(x, version, modulePath, bases, a, method).map((p) => [p.text, p])));
          for (const variant of found) {
            for (const p of variant.values()) {
              const always = found.every((o) => o.has(p.text));
              const path: Resolved = { ...p, notes: [...p.notes, ...(note ? [note] : [])], problems: [...p.problems, ...app.problems, ...(always ? [] : app.conditions)] };
              const prev = byPath.get(path.text);
              if (!prev || path.problems.length + path.notes.length < prev.problems.length + prev.notes.length) byPath.set(path.text, path);
            }
          }
        }
        for (const path of byPath.values()) out.push({ at: d, method, path, text: `@${d.getName()}(${a?.getText() ?? ""})` });
      }
    }
    return out;
  };
}
