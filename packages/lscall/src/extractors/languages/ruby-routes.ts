import { basename, join as joinFs, sep } from "node:path";
import type { Resolved } from "../ts-shared.js";
import type { ExtractContext } from "../types.js";
import { pluralize, singularize, camelize } from "./ruby-inflect.js";
import { concat, lexicalScope, lit, RubyProject } from "./ruby-project.js";
import { forEachValue, origins } from "./ruby-rust-values.js";
import { toHttpTarget } from "./semantic.js";
import { named, type SitterFile, type SyntaxNode, type SyntaxTree } from "./sitter.js";
import type { RouteFact } from "./types.js";

/**
 * HTTP routes of Ruby web frameworks, computed once per scan because the prefix of a route is usually written in
 * another file. Each fact is reported by the file the route is written in.
 *
 *   Rails    `routes.draw|append|prepend do`: verbs (also several paths, `"p" => "c#a"`), match(via:), root, resources /
 *            resource (only:, except:, path:, param:, path_names:, shallow:, concerns:), namespace, scope, member,
 *            collection, concern(s), `draw(:x)` -> config/routes/x.rb, methods defined in the file, `[..].each`.
 *            `(:locale)` gives one route with and one without the segment; `(.:format)` is dropped.
 *   Devise   `devise_for :users` (path:, path_names:, only:, skip:, controllers:, module:, class_name:, sign_out_via:) gives
 *            the default routes of the modules on the `devise` line of the model (heartcombo/devise lib/devise/rails/routes.rb),
 *            inferred: the versions of the gems and the settings of Devise decide too. A model that is not in the scan or
 *            has no `devise` line is unresolved.
 *   mounts   `mount X => "/p"` / `mount X, at:` of engines (`X::Engine.routes.draw`), Sinatra and Grape apps; config.ru and
 *            Rack::Builder `map` / `run` / `use`, Rack::URLMap, Rack::Cascade.
 *   Sinatra  verbs with a block in classic files, in subclasses of Sinatra::Base (also through own base classes, whose
 *            routes every subclass serves), `Sinatra.new do` and `self.registered(app)` extensions; `namespace`.
 *   Grape    mount path / prefix / version / namespace / path. A mounted API uses its own prefix or version, else the
 *            one of the API mounting it. `version` and `prefix` apply to what follows them; an API inherits those of the
 *            API it subclasses. Only `using: :path` (the default) puts the version in the path.
 *   Hanami   `get "/x", to:` with namespace / scope / slice(at:).
 *
 * A prefix, path or app that depends on a branch gives one route per possible value, inferred.
 *
 * An app or engine nobody mounts keeps its own paths, marked inferred with the reason; so does a path with a part that
 * is not known.
 */

const VERBS = new Set(["get", "post", "put", "patch", "delete", "head", "options"]);
const ROUTE_OPTS = new Set(["to", "as", "via", "on", "constraints", "defaults", "controller", "action", "format", "path", "module", "only", "except", "param", "shallow", "concerns", "anchor", "shallow_path", "shallow_prefix", "path_names"]);
const CLASSIC = "Sinatra::Application";
const RAILS = "Rails.application";

type Kind = "sinatra" | "grape" | "engine" | "extension";
type Vars = Map<string, string>;
interface Method {
  name: string;
  /** Why the method is a guess. */
  note?: string;
}
interface Def {
  file: SitterFile;
  name: string;
  service: string;
  sup?: string;
  /** Class body (or block). */
  body: SyntaxNode | null;
  node: SyntaxNode;
}
interface Pending {
  file: SitterFile;
  at: SyntaxNode;
  owner?: string;
  method: string;
  path: Resolved;
  framework: string;
  text: string;
  handler?: string;
}
const noted = (r: Resolved, text: string | undefined): Resolved => (text ? { ...r, notes: [...r.notes, text] } : r);
/** Position inside a Rails routes block. */
interface RCtx {
  file: SitterFile;
  owner: string;
  prefix: Resolved;
  /** Prefix from scopes and namespaces only: where shallow member routes start. */
  outer: Resolved;
  shallow?: boolean;
  member?: Resolved;
  collection?: Resolved;
  /** Controller modules from `namespace` / `scope module:` (`["api", "v1"]`). */
  modules: string[];
  /** Controller path of the enclosing resources block (`users`), for member/collection/nested verbs. */
  controller?: string;
  only?: SyntaxNode;
  except?: SyntaxNode;
  concerns: Map<string, { file: SitterFile; body: SyntaxNode | undefined }>;
  vars: Vars;
  depth: number;
}
interface GState {
  owner: string;
  base: Resolved;
  prefix?: Resolved;
  versions?: Resolved[];
  ns: Resolved;
  vars: Vars;
  depth: number;
}

const note = (text: string): Resolved => ({ ...lit(""), notes: [text] });
const UNKNOWN_METHOD = "HTTP method not statically resolvable";
const methodOf = (n: SyntaxNode) => n.childForFieldName("method")?.text ?? "";
const blockBody = (n: SyntaxNode): SyntaxNode | undefined => n.childForFieldName("block")?.childForFieldName("body") ?? undefined;
const isBlock = (n: SyntaxNode) => n.type === "do_block" || n.type === "block";

const caches = new WeakMap<ExtractContext, RubyRoutes>();

export class RubyRoutes {
  private readonly out = new Map<string, RouteFact[]>();
  private readonly pending: Pending[] = [];
  /** `<service> <Full::Name>` -> definitions (a class may be reopened). */
  private readonly defs = new Map<string, Def[]>();
  private readonly byBody = new Map<string, string>();
  private readonly mounts = new Map<string, { prefix: Resolved; parent?: string }[]>();
  /** Grape APIs mounted by another Grape API. */
  private readonly nested = new Set<string>();
  private readonly drawn = new Set<string>();
  private readonly builders = new Set<string>();
  private readonly files: SitterFile[] = [];
  /** Routes that are known to exist without their paths. */
  private readonly lost: { file: SitterFile; fact: RouteFact }[] = [];

  static of(ctx: ExtractContext, tree: SyntaxTree): RubyRoutes {
    let r = caches.get(ctx);
    if (!r) caches.set(ctx, (r = new RubyRoutes(RubyProject.of(ctx, tree))));
    return r;
  }

  routesOf(abs: string): RouteFact[] {
    return this.out.get(abs) ?? [];
  }

  private constructor(private readonly project: RubyProject) {
    for (const abs of this.candidates()) {
      const f = project.file(abs);
      if (!f) continue;
      this.files.push(f);
      this.collect(f);
    }
    for (const f of this.files) this.sinatraMounts(f);
    for (const f of this.files) this.rails(f);
    for (const f of this.files) this.undrawn(f);
    for (const f of this.files) if (basename(f.abs) === "config.ru") this.rackup(f, f.root, lit(""), undefined);
    for (const f of this.files) this.looseBuilders(f);
    for (const f of this.files) this.sinatra(f);
    for (const k of this.defs.keys()) {
      if (this.kindOf(k) !== "grape" || (this.nested.has(k) && !this.mounts.has(k))) continue;
      this.grape(k, { owner: k, base: lit(""), ns: lit(""), vars: new Map(), depth: 0 });
    }
    this.flush();
  }

  // ---------------------------------------------------------------- discovery

  /** Files that can declare or mount routes; the others are not parsed a second time. */
  private candidates(): string[] {
    const web = new Set(["Sinatra::Base", CLASSIC, "Grape::API", "Grape::API::Instance"]);
    const classes: { abs: string; name: string; sup?: string }[] = [];
    const hit = new Set<string>();
    for (const abs of this.project.files) {
      const t = this.project.text(abs);
      if (basename(abs) === "config.ru" || /\broutes\.(?:draw|append|prepend)\b|\bSinatra\b|["']sinatra|\bGrape::API\b|\bHanami::(?:Routes|Router|API)\b|\bRack::(?:Builder|URLMap|Cascade)\b/.test(t) || this.drawTarget(abs)) hit.add(abs);
      for (const m of t.matchAll(/^[ \t]*class[ \t]+([A-Z][\w:]*)(?:[ \t]*<[ \t]*(?:::)?([A-Z][\w:]*))?/gm)) classes.push({ abs, name: m[1].split("::").pop()!, sup: m[2] });
    }
    const last = (s: string) => s.split("::").pop()!;
    const known = new Set<string>();
    for (let grew = true; grew; ) {
      grew = false;
      for (const c of classes) {
        if (known.has(c.name) || !c.sup || !(web.has(c.sup) || known.has(last(c.sup)))) continue;
        known.add(c.name);
        grew = true;
      }
    }
    for (const c of classes) if (known.has(c.name)) hit.add(c.abs);
    return this.project.files.filter((f) => hit.has(f));
  }

  /** `config/routes/admin.rb` next to a `config/routes.rb` -> "admin". */
  private drawTarget(abs: string): string | undefined {
    const at = abs.lastIndexOf(`${sep}config${sep}routes${sep}`);
    if (at < 0 || !abs.endsWith(".rb") || !this.project.ctx.files.includes(`${abs.slice(0, at)}${sep}config${sep}routes.rb`)) return undefined;
    return abs.slice(at + `${sep}config${sep}routes${sep}`.length, -3).split(sep).join("/");
  }

  private serviceOf(f: SitterFile): string {
    return this.project.ctx.serviceOf(f.abs);
  }

  private collect(f: SitterFile): void {
    const service = this.serviceOf(f);
    const add = (name: string, node: SyntaxNode, body: SyntaxNode | null, sup?: string) => {
      const k = `${service} ${name}`;
      const d: Def = { file: f, name, service, node, body, ...(sup ? { sup } : {}) };
      const l = this.defs.get(k);
      if (l) l.push(d);
      else this.defs.set(k, [d]);
      this.byBody.set(`${f.abs}:${node.id}`, k);
    };
    f.walk((n) => {
      if (n.type === "class" || n.type === "module") {
        const own = (n.childForFieldName("name")?.text ?? "").replace(/^::/, "");
        const sup = named(n.childForFieldName("superclass"))[0]?.text.replace(/^::/, "");
        if (own) add([...lexicalScope(n), own].join("::"), n, n.childForFieldName("body"), sup);
      } else if (n.type === "assignment") {
        const l = n.childForFieldName("left");
        const r = n.childForFieldName("right");
        if (l?.type === "constant" && r?.type === "call" && methodOf(r) === "new" && r.childForFieldName("receiver")?.text === "Sinatra") add([...lexicalScope(n), l.text].join("::"), r, blockBody(r) ?? null, "Sinatra::Base");
      }
    });
  }

  /** Key of the definition a constant names at `at`, in the same service, else in the only other service having it. */
  private find(f: SitterFile, at: SyntaxNode, name: string): string | undefined {
    const n = name.replace(/^::/, "");
    const scope = name.startsWith("::") ? [] : lexicalScope(at);
    const service = this.serviceOf(f);
    for (let i = scope.length; i >= 0; i--) {
      const full = [...scope.slice(0, i), n].join("::");
      if (this.defs.has(`${service} ${full}`)) return `${service} ${full}`;
      const other = [...this.defs.keys()].filter((k) => k.slice(k.indexOf(" ") + 1) === full);
      if (other.length === 1) return other[0];
    }
    return undefined;
  }

  private readonly kinds = new Map<string, Kind | undefined>();
  private kindOf(key: string): Kind | undefined {
    if (this.kinds.has(key)) return this.kinds.get(key);
    this.kinds.set(key, undefined); // cycles
    let kind: Kind | undefined;
    for (const d of this.defs.get(key) ?? []) {
      if (d.node.type === "module") {
        if (named(d.body).some((s) => s.type === "singleton_method" && s.childForFieldName("name")?.text === "registered")) kind ??= "extension";
      } else if (d.sup) {
        if (/^Sinatra::(?:Base|Application)$/.test(d.sup)) kind ??= "sinatra";
        else if (/^Grape::API(?:::Instance)?$/.test(d.sup)) kind ??= "grape";
        else if (/^(?:Rails::)?Engine$/.test(d.sup)) kind ??= "engine";
        else {
          const s = this.find(d.file, d.node, d.sup);
          if (s && s !== key) kind ??= this.kindOf(s);
        }
      }
    }
    this.kinds.set(key, kind);
    return kind;
  }

  /** Key of the innermost class, module or Sinatra.new block around a node. */
  private ownerOf(f: SitterFile, n: SyntaxNode): string | undefined {
    for (let p = n.parent; p; p = p.parent) {
      const k = this.byBody.get(`${f.abs}:${p.id}`);
      if (k) return k;
    }
    return undefined;
  }

  // ---------------------------------------------------------------- values

  private value(f: SitterFile, node: SyntaxNode, vars: Vars): Resolved {
    const u = f.unwrap(node);
    const bare = u.type === "identifier" ? vars.get(u.text) : undefined;
    if (bare !== undefined) return lit(bare);
    const r = f.resolve(node);
    let text = r.text;
    for (const [k, v] of vars) text = text.split("${" + k + "}").join(v);
    return { ...r, text, problems: text !== r.text && !text.includes("${") ? [] : r.problems };
  }

  /** Elements of a literal array / `%w[]` / `%i[]`, a constant holding one, or the single value. */
  private list(f: SitterFile, node: SyntaxNode, depth = 0): SyntaxNode[] {
    const u = f.unwrap(node);
    if (u.type === "array" || u.type === "symbol_array" || u.type === "string_array") return named(u);
    if ((u.type === "constant" || u.type === "identifier") && depth < 4) {
      const from = u.type === "identifier" ? origins(f, u) : [];
      const init = from.length === 1 && from[0].node.id !== u.id ? from[0].node : f.constNode(u.text);
      if (init) return this.list(f, init, depth + 1);
    }
    return [u];
  }
  private word(f: SitterFile, n: SyntaxNode, vars: Vars = new Map()): Resolved {
    return n.type === "bare_symbol" || n.type === "bare_string" ? lit(n.text) : this.value(f, n, vars);
  }
  /** Known strings of a list; `unknown` is set when a part of it is not known. */
  private words(f: SitterFile, node: SyntaxNode | undefined): { values: string[]; unknown?: string } {
    if (!node) return { values: [] };
    const all = this.list(f, node).map((e) => this.word(f, e));
    return { values: all.filter((r) => !r.problems.length).map((r) => r.text), ...(all.some((r) => r.problems.length) ? { unknown: node.text.slice(0, 60) } : {}) };
  }

  /** Methods a route names; ANY with a note for the ones that are not known. */
  private methods(f: SitterFile, node: SyntaxNode | undefined, any: RegExp): Method[] {
    const w = this.words(f, node);
    if (w.values.some((v) => any.test(v))) return [{ name: "ANY" }];
    const out: Method[] = w.values.map((v) => ({ name: v.toUpperCase() }));
    if (w.unknown) out.push({ name: "ANY", note: `${UNKNOWN_METHOD}: ${w.unknown}` });
    return out.length ? out : [{ name: "ANY" }];
  }

  private pairs(n: SyntaxNode): [SyntaxNode, SyntaxNode][] {
    const out: [SyntaxNode, SyntaxNode][] = [];
    for (const a of named(n.childForFieldName("arguments"))) {
      for (const p of a.type === "hash" ? named(a) : [a]) {
        const k = p.type === "pair" ? p.childForFieldName("key") : null;
        const v = p.type === "pair" ? p.childForFieldName("value") : null;
        if (k && v) out.push([k, v]);
      }
    }
    return out;
  }

  /** `list.each do |x| .. end`: the variable and its values (undefined when the list is not known). */
  private loop(f: SitterFile, n: SyntaxNode): { name: string; values: string[] } | undefined {
    const recv = n.childForFieldName("receiver");
    const block = n.childForFieldName("block");
    if (!recv || !block || methodOf(n) !== "each") return undefined;
    const p = named(block.childForFieldName("parameters"));
    if (p.length !== 1 || p[0].type !== "identifier") return undefined;
    const w = this.words(f, recv);
    return { name: p[0].text, values: w.unknown ? [] : w.values.slice(0, 30) };
  }

  // ---------------------------------------------------------------- mounts

  private mount(key: string, prefix: Resolved, parent: string | undefined): void {
    const l = this.mounts.get(key) ?? [];
    l.push({ prefix, ...(parent ? { parent } : {}) });
    this.mounts.set(key, l);
  }

  /** Mount whatever app an expression names: `X`, `X.new`, Rack::URLMap, Rack::Cascade, Rack::Builder, a local holding one. */
  private mountValue(f: SitterFile, node: SyntaxNode, prefix: Resolved, parent: string | undefined, depth = 0): void {
    const u = f.unwrap(node);
    if (depth > 6) return;
    if (u.type === "identifier") {
      for (const o of origins(f, u)) if (o.node.id !== u.id) this.mountValue(f, o.node, o.note ? { ...prefix, notes: [...prefix.notes, o.note] } : prefix, parent, depth + 1);
      return;
    }
    const either = origins(f, u);
    if (either[0]?.node.id !== u.id) {
      for (const o of either) this.mountValue(f, o.node, o.note ? { ...prefix, notes: [...prefix.notes, o.note] } : prefix, parent, depth + 1);
      return;
    }
    if (u.type === "constant" || u.type === "scope_resolution") {
      const name = u.text.replace(/^::/, "");
      if (name === CLASSIC) return this.mount(`${this.serviceOf(f)} ${CLASSIC}`, prefix, parent);
      const key = this.find(f, u, u.text);
      if (key && this.kindOf(key)) this.mount(key, prefix, parent);
      else if (/(?:^|::)Engine$/.test(name)) this.mount(`* ${name}`, prefix, parent);
      return;
    }
    if (u.type !== "call") return;
    if (u.text === RAILS) return this.mount(`${this.serviceOf(f)} ${RAILS}`, prefix, parent);
    const recv = u.childForFieldName("receiver");
    if (!recv) return;
    if (recv.text === "Rack::URLMap") {
      for (const [k, v] of this.pairs(u)) this.mountValue(f, v, concat(prefix, f.resolve(k)), parent, depth + 1);
    } else if (recv.text === "Rack::Cascade") {
      for (const a of f.call(u)?.args ?? []) for (const e of this.list(f, a)) this.mountValue(f, e, prefix, parent, depth + 1);
    } else if (recv.text === "Rack::Builder") {
      this.builders.add(`${f.abs}:${u.startIndex}`);
      this.rackup(f, blockBody(u), prefix, parent, depth + 1);
    } else this.mountValue(f, recv, prefix, parent, depth + 1); // X.new, X.app, X.freeze
  }

  private rackup(f: SitterFile, body: SyntaxNode | undefined, prefix: Resolved, parent: string | undefined, depth = 0): void {
    for (const st of named(body)) {
      if (st.type !== "call") {
        if (/^(?:if|unless|then|else|elsif|if_modifier|unless_modifier|begin)$/.test(st.type)) this.rackup(f, st, prefix, parent, depth);
        continue;
      }
      if (st.childForFieldName("receiver")) continue;
      const a = f.call(st)?.args[0];
      const m = methodOf(st);
      if (m === "map" && a) forEachValue(f, [a], () => this.rackup(f, blockBody(st), concat(prefix, f.resolve(a)), parent, depth));
      else if ((m === "run" || m === "use") && a) this.mountValue(f, a, prefix, parent, depth);
    }
  }

  private looseBuilders(f: SitterFile): void {
    if (!/\bRack::Builder\b/.test(f.source)) return;
    for (const n of f.nodesOfType("call")) {
      if (n.childForFieldName("receiver")?.text !== "Rack::Builder" || !blockBody(n) || this.builders.has(`${f.abs}:${n.startIndex}`)) continue;
      this.rackup(f, blockBody(n), note("the place that runs this Rack::Builder is not known"), undefined);
    }
  }

  /** Prefixes an app is served under. */
  private prefixes(key: string, seen: Set<string> = new Set()): Resolved[] {
    if (seen.has(key)) return [];
    seen.add(key);
    const name = key.slice(key.indexOf(" ") + 1);
    const out: Resolved[] = [];
    for (const m of [...(this.mounts.get(key) ?? []), ...(this.mounts.get(`* ${name}`) ?? [])]) {
      if (!m.parent) out.push(m.prefix);
      else for (const p of this.prefixes(m.parent, new Set(seen))) out.push(concat(p, m.prefix));
    }
    if (this.kindOf(key) === "sinatra") {
      // every subclass serves the routes of its base class
      for (const [k, defs] of this.defs) if (k !== key && defs.some((d) => d.sup && this.find(d.file, d.node, d.sup) === key)) out.push(...this.prefixes(k, seen).filter((p) => !p.notes.some((x) => /is not mounted in the scan/.test(x))));
    }
    if (out.length) return out;
    if (name === CLASSIC || name === RAILS) return [lit("")];
    return [note(`${name} is not mounted in the scan, its prefix is not known`)];
  }

  // ---------------------------------------------------------------- output

  private flush(): void {
    const cache = new Map<string, Resolved[]>();
    const found = new Map<string, { file: SitterFile; fact: RouteFact }>();
    for (const p of this.pending) {
      let pre = p.owner ? cache.get(p.owner) : [lit("")];
      if (!pre) cache.set(p.owner!, (pre = this.prefixes(p.owner!)));
      for (const base of pre) {
        const full = concat(base, p.path);
        const variants = p.framework === "rails" ? railsPaths(full.text) : p.framework === "sinatra" ? sinatraPaths(full.text) : [full.text];
        for (const text of variants) {
          const t = toHttpTarget({ ...full, text: text || "/" }, p.text, true);
          const demoted = t.confidence === "exact" && full.problems.length > 0;
          const loc = p.file.loc(p.at);
          const fact: RouteFact = {
            method: p.method,
            path: t.path,
            confidence: demoted ? "inferred" : t.confidence,
            reason: (demoted ? [...new Set(full.problems)] : t.reasons).join("; ") || (t.confidence === "inferred" ? [...new Set([...full.notes, ...full.problems])].join("; ") : "") || undefined,
            evidence: full.evidence?.length ? full.evidence : undefined,
            loc,
            framework: p.framework,
            ...(p.handler ? { handler: p.handler } : {}),
          };
          const k = `${p.file.abs}|${loc.line}:${loc.column}|${p.method} ${t.path}`;
          const prev = found.get(k);
          if (!prev || (prev.fact.confidence !== "exact" && fact.confidence === "exact")) found.set(k, { file: p.file, fact });
        }
      }
    }
    for (const { file, fact } of [...found.values(), ...this.lost]) {
      const l = this.out.get(file.abs);
      if (l) l.push(fact);
      else this.out.set(file.abs, [fact]);
    }
  }

  // ---------------------------------------------------------------- Rails

  private rails(f: SitterFile): void {
    if (!/\broutes\.(?:draw|append|prepend)\b/.test(f.source) || /\bKarafka/.test(f.source)) return;
    for (const n of f.nodesOfType("call")) {
      if (!/^(?:draw|append|prepend)$/.test(methodOf(n)) || !blockBody(n)) continue;
      const recv = n.childForFieldName("receiver");
      if (recv?.type !== "call" || methodOf(recv) !== "routes") continue;
      const app = recv.childForFieldName("receiver");
      let owner = `${this.serviceOf(f)} ${RAILS}`;
      if (app && /(?:^|::)Engine$/.test(app.text)) {
        const scope = lexicalScope(n);
        owner = this.find(f, n, app.text) ?? `${this.serviceOf(f)} ${app.text === "Engine" ? [...scope, "Engine"].join("::") : app.text.replace(/^::/, "")}`;
      }
      this.railsBody(blockBody(n), { file: f, owner, prefix: lit(""), outer: lit(""), modules: [], concerns: new Map(), vars: new Map(), depth: 0 });
    }
  }

  /** Files under config/routes/ that no `draw` names. */
  private undrawn(f: SitterFile): void {
    const name = this.drawTarget(f.abs);
    if (!name || this.drawn.has(f.abs) || /\broutes\.(?:draw|append|prepend)\b/.test(f.source)) return;
    const pre = note(`no draw(:${name}) found for this file, its prefix is not known`);
    this.railsBody(f.root, { file: f, owner: `${this.serviceOf(f)} ${RAILS}`, prefix: pre, outer: pre, modules: [], concerns: new Map(), vars: new Map(), depth: 0 });
  }

  private railsBody(body: SyntaxNode | null | undefined, rc: RCtx): void {
    if (rc.depth > 24) return;
    for (const st of named(body)) {
      if (st.type === "identifier") this.railsHelper(st.text, rc);
      else if (st.type !== "call") {
        // if/unless/begin bodies
        if (!/^(?:method|class|module|singleton_method)$/.test(st.type)) this.railsBody(st, rc);
      } else if (!st.childForFieldName("receiver")) forEachValue(rc.file, named(st.childForFieldName("arguments")), () => this.railsRoute(st, rc));
      else {
        const l = this.loop(rc.file, st);
        if (!l) continue;
        const inner = blockBody(st);
        if (l.values.length) for (const v of l.values) this.railsBody(inner, { ...rc, vars: new Map(rc.vars).set(l.name, v) });
        else this.railsBody(inner, rc);
      }
    }
  }

  /** A method defined in the routes file and called from it. */
  private railsHelper(name: string, rc: RCtx): boolean {
    const defs = rc.file.nodesOfType("method").filter((m) => m.childForFieldName("name")?.text === name);
    if (defs.length !== 1) return false;
    this.railsBody(defs[0].childForFieldName("body"), { ...rc, depth: rc.depth + 4 });
    return true;
  }

  private railsRoute(n: SyntaxNode, rc: RCtx): void {
    const f = rc.file;
    const c = f.call(n);
    if (!c) return;
    const m = methodOf(n);
    const opts = new Map(c.kwargs);
    const body = blockBody(n);
    const str = (x: SyntaxNode | undefined) => {
      const r = x ? this.value(f, x, rc.vars) : undefined;
      return r && !r.problems.length ? r.text : undefined;
    };
    const args = c.args.filter((a) => f.unwrap(a).type !== "hash");
    const push = (method: string, path: Resolved, text: string, handler?: string) => this.pending.push({ file: f, at: n, owner: rc.owner, method, path, framework: "rails", text, ...(handler ? { handler } : {}) });

    if (VERBS.has(m) || m === "match") {
      let tgt = target(str(opts.get("to")));
      let methods: Method[] = [{ name: m.toUpperCase() }];
      if (m === "match") methods = this.methods(f, opts.get("via"), /^all$/i);
      const on = str(opts.get("on"));
      const base = on === "member" && rc.member ? rc.member : on === "collection" && rc.collection ? rc.collection : rc.prefix;
      const own = opts.get("path");
      const paths: { path: Resolved; text: string; action?: string }[] = args.map((a) => ({ path: concat(base, this.value(f, own ?? a, rc.vars)), text: a.text, ...(f.unwrap(a).type === "simple_symbol" ? { action: a.text.slice(1) } : {}) }));
      if (!paths.length) {
        const hashStyle = this.pairs(n).find(([k]) => k.type !== "hash_key_symbol" || !ROUTE_OPTS.has(k.text));
        if (hashStyle) {
          paths.push({ path: concat(base, hashStyle[0].type === "hash_key_symbol" ? lit(hashStyle[0].text) : this.value(f, hashStyle[0], rc.vars)), text: n.text.slice(0, 80) });
          tgt ??= target(str(hashStyle[1]));
        } else paths.push({ path: rc.prefix, text: n.text.slice(0, 80) });
      }
      // handler: explicit `c#a`, else controller:/action: options, else the enclosing resource + symbol path
      for (const p of paths) for (const mm of methods) push(mm.name, noted(p.path, mm.note), p.text, tgt ? handlerOf(rc.modules, tgt[0], tgt[1]) : handlerOf(rc.modules, str(opts.get("controller")) ?? rc.controller, str(opts.get("action")) ?? p.action));
      return;
    }
    if (m === "root") {
      const tgt = target(str(args[0])) ?? target(str(opts.get("to")));
      push("GET", rc.prefix, n.text.slice(0, 80), tgt ? handlerOf(rc.modules, tgt[0], tgt[1]) : undefined);
      return;
    }
    if (m === "resources" || m === "resource") return this.resources(n, rc, m === "resources", args, opts);
    if (m === "concerns") {
      for (const a of args) this.concern(a, rc);
      return;
    }
    if (m === "concern") {
      const name = str(args[0]);
      if (name && body) rc.concerns.set(name, { file: f, body });
      return;
    }
    if (m === "mount") {
      const at = opts.get("at");
      if (args[0] && at) return this.mountValue(f, args[0], concat(rc.prefix, this.value(f, at, rc.vars)), rc.owner);
      for (const [k, v] of this.pairs(n)) if (k.type !== "hash_key_symbol") this.mountValue(f, k, concat(rc.prefix, this.value(f, v, rc.vars)), rc.owner);
      return;
    }
    if (m === "draw") {
      const name = str(args[0]);
      const root = f.abs.lastIndexOf(`${sep}config${sep}`);
      if (!name || root < 0) return;
      const abs = joinFs(f.abs.slice(0, root), "config", "routes", `${name}.rb`);
      const file = this.project.ctx.files.includes(abs) ? this.project.file(abs) : undefined;
      if (!file) return;
      this.drawn.add(abs);
      this.railsBody(file.root, { ...rc, file, depth: rc.depth + 1 });
      return;
    }
    if (m === "devise_for") return this.devise(n, rc, args, opts);
    if (!body) {
      if (!args.length) this.railsHelper(m, rc);
      return;
    }
    if (m === "direct" || m === "resolve") return;
    const inside = { ...rc, depth: rc.depth + 1 };
    if ((m === "member" && rc.member) || (m === "collection" && rc.collection)) return this.railsBody(body, { ...inside, prefix: (m === "member" ? rc.member : rc.collection)!, member: undefined, collection: undefined });
    if (m === "namespace" || m === "scope") {
      const parts = m === "namespace" ? [opts.get("path") ?? args[0]] : args.length ? args : [opts.get("path")];
      const add = (r: Resolved) => parts.reduce((acc, p) => (p ? concat(acc, this.value(f, p, rc.vars)) : acc), r);
      const mod = str(opts.get("module")) ?? (m === "namespace" ? str(args[0]) : undefined);
      const shallowPath = opts.get("shallow_path");
      return this.railsBody(body, {
        ...inside,
        prefix: add(rc.prefix),
        outer: shallowPath ? this.value(f, shallowPath, rc.vars) : add(rc.outer),
        modules: mod ? [...rc.modules, ...mod.split("/")] : rc.modules,
        controller: str(opts.get("controller")) ?? (m === "namespace" ? undefined : rc.controller),
        only: opts.get("only") ?? rc.only,
        except: opts.get("except") ?? rc.except,
        shallow: shallowOf(opts, rc),
        ...(m === "namespace" ? { member: undefined, collection: undefined } : {}),
      });
    }
    if (m === "controller" && args[0]) return this.railsBody(body, { ...inside, controller: str(args[0]) ?? rc.controller });
    // constraints / defaults / authenticate / shallow / ... : same prefix
    this.railsBody(body, m === "shallow" ? { ...inside, shallow: true } : inside);
  }

  /** Text of the initializers of the service, without comments. */
  private setting(f: SitterFile, re: RegExp): string[] {
    const service = this.serviceOf(f);
    return this.project.files
      .filter((abs) => /[\\/]config[\\/]initializers[\\/]/.test(abs) && this.project.ctx.serviceOf(abs) === service)
      .flatMap((abs) => [...this.project.text(abs).replace(/^[ \t]*#.*$/gm, "").matchAll(re)].map((x) => x[1]));
  }

  /** Arguments of the `devise :a, :b` lines of a model; undefined when there is no such model or line. */
  private deviseModel(f: SitterFile, name: string): { modules: string[]; opts: Map<string, SyntaxNode>; file: SitterFile; unknown: boolean } | undefined {
    const short = name.split("::").pop()!;
    const re = new RegExp(String.raw`^[ \t]*class[ \t]+(?:\w+::)*${short}\b`, "m");
    const all = this.project.files.filter((abs) => /^[ \t]*devise[ (]/m.test(this.project.text(abs)) && re.test(this.project.text(abs)));
    const own = all.filter((abs) => this.project.ctx.serviceOf(abs) === this.serviceOf(f));
    for (const abs of own.length ? own : all.length === 1 ? all : []) {
      const file = this.project.file(abs);
      const lines = (file?.nodesOfType("call") ?? []).filter((c) => {
        if (methodOf(c) !== "devise" || c.childForFieldName("receiver")) return false;
        const scope = lexicalScope(c).join("::");
        return scope === name || scope.endsWith(`::${name}`);
      });
      if (!file || !lines.length) continue;
      const args = lines.flatMap((c) => (file.call(c)?.args ?? []).filter((a) => file.unwrap(a).type !== "hash"));
      const known = args.map((a) => (file.unwrap(a).type === "simple_symbol" ? file.unwrap(a).text.slice(1) : undefined));
      return { modules: known.filter((x): x is string => !!x), opts: new Map(lines.flatMap((c) => file.call(c)?.kwargs ?? [])), file, unknown: known.includes(undefined) };
    }
    return undefined;
  }

  private devise(n: SyntaxNode, rc: RCtx, args: SyntaxNode[], opts: Map<string, SyntaxNode>): void {
    const f = rc.file;
    const lose = (reason: string) => this.lost.push({ file: f, fact: { method: "*", path: null, confidence: "dynamic", reason, loc: f.loc(n), framework: "rails" } });
    const value = (k: string) => (opts.has(k) ? this.value(f, opts.get(k)!, rc.vars) : undefined);
    const known = (r: Resolved | undefined) => (r && !r.problems.length ? r.text : undefined);
    const only = opts.has("only") ? this.words(f, opts.get("only")) : undefined;
    const skip = this.words(f, opts.get("skip"));
    if (!only && skip.values.length === 1 && skip.values[0] === "all") return;
    const names = opts.has("path_names") ? f.objectEntries(opts.get("path_names")!)?.entries : undefined;
    const controllers = opts.has("controllers") ? f.objectEntries(opts.get("controllers")!)?.entries : undefined;
    for (const a of args) {
      const name = known(this.value(f, a, rc.vars));
      const cls = known(value("class_name")) ?? (name && !opts.has("class_name") ? name.split("/").map((s, i, l) => camelize(i === l.length - 1 ? singularize(s) : s)).join("::") : undefined);
      if (!name || !cls) {
        lose(`devise_for: model not statically resolvable: ${n.text.slice(0, 80)}`);
        continue;
      }
      const model = this.deviseModel(f, cls.replace(/^::/, ""));
      if (!model || model.unknown) lose(`devise_for ${a.text}: ${model ? `some Devise modules of ${cls} are not known` : `no \`devise\` line of model ${cls} in the scan`}, so its routes are not known`);
      if (!model) continue;
      const why = [`default routes of the Devise modules of ${cls}`, ...(only?.unknown || skip.unknown ? [`routes not known: ${only?.unknown ?? skip.unknown}`] : [])];
      const base = [concat(rc.prefix, value("path") ?? lit(name))].map((r) => ({ ...r, notes: [...r.notes, ...why] }))[0];
      const wants = (module: string, routes: string) => {
        if (!model.modules.includes(module)) return false;
        const same = (v: string) => singularize(v) === singularize(routes);
        return only ? !!only.unknown || only.values.some(same) : !skip.values.some(same);
      };
      const word = (k: string, dflt = k) => (names?.has(k) ? this.value(f, names.get(k)!, rc.vars) : lit(dflt));
      const add = (routes: string, verb: string, action: string, ...path: Resolved[]) => {
        const own = controllers?.has(routes) ? known(this.value(f, controllers.get(routes)!, rc.vars)) : `${known(value("module")) ?? (rc.modules.join("/") || "devise")}/${routes}`;
        const handler = handlerOf([], own, action);
        this.pending.push({ file: f, at: n, owner: rc.owner, method: verb, path: path.reduce(concat, base), framework: "rails", text: n.text.split("\n")[0].slice(0, 80), ...(handler ? { handler } : {}) });
      };
      if (wants("database_authenticatable", "sessions")) {
        add("sessions", "GET", "new", word("sign_in"));
        add("sessions", "POST", "create", word("sign_in"));
        const set = this.setting(f, /\.sign_out_via\s*=\s*([^\n]+)/g).flatMap((t) => [...t.matchAll(/:(\w+)/g)].map((x) => x[1].toUpperCase()));
        for (const m of opts.has("sign_out_via") ? this.methods(f, opts.get("sign_out_via"), /^all$/i) : (set.length ? set : ["DELETE"]).map((x): Method => ({ name: x }))) add("sessions", m.name, "destroy", noted(word("sign_out"), m.note));
      }
      if (wants("recoverable", "passwords")) {
        const p = word("password");
        add("passwords", "GET", "new", p, lit("new"));
        add("passwords", "GET", "edit", p, lit("edit"));
        for (const verb of ["PATCH", "PUT"]) add("passwords", verb, "update", p);
        add("passwords", "POST", "create", p);
      }
      if (wants("registerable", "registrations")) {
        const p = word("registration", "");
        add("registrations", "GET", "cancel", p, word("cancel"));
        add("registrations", "GET", "new", p, word("sign_up"));
        add("registrations", "GET", "edit", p, word("edit"));
        for (const verb of ["PATCH", "PUT"]) add("registrations", verb, "update", p);
        add("registrations", "DELETE", "destroy", p);
        add("registrations", "POST", "create", p);
      }
      const byMail = (model.opts.has("unlock_strategy") ? [model.opts.get("unlock_strategy")!.text] : this.setting(f, /\.unlock_strategy\s*=\s*([^\n]+)/g)).every((t) => !/:(?:time|none)\b/.test(t));
      for (const [module, routes, key] of [["confirmable", "confirmations", "confirmation"], ...(byMail ? [["lockable", "unlocks", "unlock"]] : [])]) {
        if (!wants(module, routes)) continue;
        add(routes, "GET", "new", word(key), lit("new"));
        add(routes, "GET", "show", word(key));
        add(routes, "POST", "create", word(key));
      }
      if (wants("omniauthable", "omniauth_callbacks")) {
        const own = model.opts.get("omniauth_providers");
        const listed = own ? this.words(model.file, own) : { values: this.setting(f, /\.omniauth[ (]+:(\w+)/g), unknown: undefined };
        if (listed.unknown || (!own && !listed.values.length)) lose(`devise_for ${a.text}: the OmniAuth providers of ${cls} are not known`);
        for (const provider of new Set(listed.values)) {
          add("omniauth_callbacks", "POST", "passthru", lit("auth"), lit(provider));
          for (const verb of ["GET", "POST"]) add("omniauth_callbacks", verb, provider, lit("auth"), lit(provider), lit("callback"));
        }
      }
    }
  }

  private concern(names: SyntaxNode, rc: RCtx): void {
    for (const name of this.words(rc.file, names).values) {
      const c = rc.concerns.get(name);
      if (c) this.railsBody(c.body, { ...rc, file: c.file, depth: rc.depth + 1 });
    }
  }

  private resources(n: SyntaxNode, rc: RCtx, plural: boolean, args: SyntaxNode[], opts: Map<string, SyntaxNode>): void {
    const f = rc.file;
    const onlyNode = opts.get("only") ?? (opts.has("except") ? undefined : rc.only);
    const exceptNode = opts.get("except") ?? (opts.has("only") ? undefined : rc.except);
    const only = this.words(f, onlyNode);
    const except = this.words(f, exceptNode);
    const unknown = only.unknown ?? except.unknown;
    const want = (a: string) => (!onlyNode || !!only.unknown || only.values.includes(a)) && !except.values.includes(a);
    const text = (k: string) => {
      const o = opts.get(k);
      const r = o ? this.value(f, o, rc.vars) : undefined;
      return r && !r.problems.length ? r.text : undefined;
    };
    const param = text("param") ?? "id";
    const names = opts.has("path_names") ? f.objectEntries(opts.get("path_names")!)?.entries : undefined;
    const word = (a: string) => (names?.has(a) ? this.value(f, names.get(a)!, rc.vars) : lit(a));
    const shallow = shallowOf(opts, rc);
    const pathOpt = opts.get("path");
    for (const a of args) {
      const r = this.value(f, a, rc.vars);
      const name = r.problems.length ? undefined : r.text;
      const seg = pathOpt ? this.value(f, pathOpt, rc.vars) : r;
      // singular `resource :profile` is served by the plural ProfilesController (Rails convention)
      const controller = text("controller") ?? (name && (plural ? name : pluralize(name)));
      const base = concat(rc.prefix, seg);
      const own = shallow ? concat(rc.outer, seg) : base;
      const member = plural ? concat(own, lit(`:${param}`)) : base;
      const nested = plural ? concat(own, lit(`:${name ? singularize(name.split("/").pop()!) : "parent"}_${param}`)) : base;
      const acts: [string, string, Resolved][] = [
        ...(plural ? [["index", "GET", base] as [string, string, Resolved]] : []),
        ["create", "POST", base],
        ["new", "GET", concat(base, word("new"))],
        ["edit", "GET", concat(member, word("edit"))],
        ["show", "GET", member],
        ["update", "PATCH", member],
        ["update", "PUT", member],
        ["destroy", "DELETE", member],
      ];
      for (const [act, verb, p] of acts) {
        if (!want(act)) continue;
        const handler = handlerOf(rc.modules, controller, act);
        const path = unknown ? { ...p, notes: [...p.notes, `actions not known: ${unknown}`] } : p;
        this.pending.push({ file: f, at: n, owner: rc.owner, method: verb, path, framework: "rails", text: n.text.split("\n")[0].slice(0, 80), ...(handler ? { handler } : {}) });
      }
      const inner: RCtx = { ...rc, prefix: nested, member, collection: base, controller, shallow, only: undefined, except: undefined, depth: rc.depth + 1 };
      if (opts.has("concerns")) this.concern(opts.get("concerns")!, inner);
      this.railsBody(blockBody(n), inner);
    }
  }

  // ---------------------------------------------------------------- Sinatra, Hanami

  /** `register Ext`, `use OtherApp`, `X.run!`. */
  private sinatraMounts(f: SitterFile): void {
    if (basename(f.abs) === "config.ru") return;
    for (const n of f.nodesOfType(["call", "identifier"])) {
      const m = n.type === "call" ? methodOf(n) : n.text;
      if (m !== "register" && m !== "use" && m !== "run!") continue;
      if (n.type === "identifier" && n.parent?.type === "call") continue;
      const recv = n.type === "call" ? n.childForFieldName("receiver") : null;
      const owner = this.ownerOf(f, n);
      if (m === "run!") {
        const key = recv ? this.find(f, n, recv.text) : owner;
        if (key && this.kindOf(key) === "sinatra") this.mount(key, lit(""), undefined);
        continue;
      }
      if (recv) continue;
      const parent = owner ?? (/\bSinatra\b|["']sinatra["']/.test(f.source) ? `${this.serviceOf(f)} ${CLASSIC}` : undefined);
      if (!parent || (owner && this.kindOf(owner) !== "sinatra")) continue;
      for (const a of f.call(n)?.args ?? []) {
        const key = a.type === "constant" || a.type === "scope_resolution" ? this.find(f, a, a.text) : undefined;
        const kind = key && this.kindOf(key);
        if (kind === "extension" || kind === "sinatra") this.mount(key!, lit(""), parent);
      }
    }
  }

  private sinatra(f: SitterFile): void {
    if (basename(f.abs) === "config.ru") return;
    const mentions = /\bSinatra\b|["']sinatra/.test(f.source);
    const hanami = /\bHanami::(?:Routes|Router|API)\b/.test(f.source);
    for (const n of f.nodesOfType("call")) {
      const m = methodOf(n);
      if (!VERBS.has(m)) continue;
      const c = f.call(n);
      if (!c?.args[0]) continue;
      const recv = n.childForFieldName("receiver");
      const isHanami = hanami && !recv && c.kwargs.some(([k]) => k === "to");
      if (!isHanami && !n.childForFieldName("block")) continue;
      // enclosing blocks: namespaces and loops; a method body is no route declaration, except `self.registered(app)`
      const spaces: SyntaxNode[] = [];
      const loops: { name: string; values: string[] }[] = [];
      let registered = false;
      let blocked = false;
      for (let p = n.parent; p && p.type !== "class" && p.type !== "module"; p = p.parent) {
        if (p.type === "method") blocked = true;
        if (p.type === "singleton_method") {
          registered = p.childForFieldName("name")?.text === "registered" && named(p.childForFieldName("parameters"))[0]?.text === recv?.text;
          blocked ||= !registered;
        }
        const call = isBlock(p) && p.parent?.type === "call" ? p.parent : undefined;
        if (!call) continue;
        if (/^(?:draw|append|prepend)$/.test(methodOf(call)) && !isHanami) blocked = true;
        const l = this.loop(f, call);
        if (l) loops.unshift(l);
        else if (!call.childForFieldName("receiver") || registered || call.childForFieldName("receiver")?.text === recv?.text) {
          const a = methodOf(call) === "slice" ? f.call(call)?.kwargs.find(([k]) => k === "at")?.[1] : /^(?:namespace|scope)$/.test(methodOf(call)) ? f.call(call)?.args[0] : undefined;
          if (a) spaces.unshift(a);
        }
      }
      if (blocked || (recv && !registered)) continue;
      let owner: string | undefined;
      let start = lit("");
      if (!isHanami) {
        const at = this.ownerOf(f, n);
        const kind = at && this.kindOf(at);
        if (kind === "grape") continue;
        if (kind === "sinatra" || (kind === "extension" && registered)) owner = at;
        else if (!mentions) continue;
        else if (at && this.defs.get(at)!.some((d) => d.node.type === "class")) start = note(`${at.slice(at.indexOf(" ") + 1)} is not known to be a Sinatra app`);
        else owner = `${this.serviceOf(f)} ${CLASSIC}`;
      }
      let envs: Vars[] = [new Map()];
      for (const l of loops) if (l.values.length) envs = envs.flatMap((e) => l.values.map((v) => new Map(e).set(l.name, v))).slice(0, 60);
      for (const vars of envs) forEachValue(f, [...spaces, c.args[0]], () => {
        const pre = spaces.reduce((acc, a) => concat(acc, this.value(f, a, vars)), start);
        this.pending.push({ file: f, at: n, ...(owner ? { owner } : {}), method: m.toUpperCase(), path: concat(pre, this.value(f, c.args[0], vars)), framework: isHanami ? "hanami" : "sinatra", text: c.args[0].text });
      });
    }
  }

  // ---------------------------------------------------------------- Grape

  private grape(key: string, st: GState): void {
    if (st.depth > 10) return;
    const own: GState = { ...st, ...this.grapeSettings(key, st.vars), depth: st.depth + 1 };
    for (const d of this.defs.get(key) ?? []) this.grapeBody(d.file, d.body, own);
  }

  /** `prefix` and `version` an API inherits from the APIs it subclasses. */
  private grapeSettings(key: string, vars: Vars, depth = 0): Pick<GState, "prefix" | "versions"> {
    const out: Pick<GState, "prefix" | "versions"> = {};
    for (const d of this.defs.get(key) ?? []) {
      const base = d.sup && depth < 10 ? this.find(d.file, d.node, d.sup) : undefined;
      if (!base || base === key || this.kindOf(base) !== "grape") continue;
      Object.assign(out, this.grapeSettings(base, vars, depth + 1));
      for (const b of this.defs.get(base)!) for (const s of named(b.body)) if (s.type === "call") this.grapeSetting(b.file, s, out, vars);
    }
    return out;
  }

  private grapeSetting(f: SitterFile, s: SyntaxNode, st: Pick<GState, "prefix" | "versions">, vars: Vars): void {
    const a = s.childForFieldName("receiver") ? undefined : f.call(s)?.args[0];
    if (!a) return;
    if (methodOf(s) === "prefix") st.prefix = this.value(f, a, vars);
    else if (methodOf(s) === "version" && !blockBody(s)) st.versions = this.versions(f, s, vars);
  }

  private versions(f: SitterFile, n: SyntaxNode, vars: Vars): Resolved[] {
    const c = f.call(n)!;
    const using = c.kwargs.find(([k]) => k === "using")?.[1];
    if (using && using.text !== ":path") return [];
    return c.args.flatMap((a) => this.list(f, a)).map((a) => this.word(f, a, vars));
  }

  private grapeBody(f: SitterFile, body: SyntaxNode | null | undefined, st: GState): void {
    if (st.depth > 30) return;
    for (const s of named(body)) {
      if (s.type !== "call") {
        if (/^(?:if|unless|then|else|elsif|if_modifier|unless_modifier|begin)$/.test(s.type)) this.grapeBody(f, s, st);
        continue;
      }
      this.grapeSetting(f, s, st, st.vars); // applies to the statements after it
      forEachValue(f, named(s.childForFieldName("arguments")), () => this.grapeStatement(f, s, st));
    }
  }

  private grapeStatement(f: SitterFile, s: SyntaxNode, st: GState): void {
    const inner = { ...st, depth: st.depth + 1 };
    if (s.childForFieldName("receiver")) {
      const l = this.loop(f, s);
      if (l?.values.length) for (const v of l.values) this.grapeBody(f, blockBody(s), { ...inner, vars: new Map(st.vars).set(l.name, v) });
      else if (l) this.grapeBody(f, blockBody(s), inner);
      return;
    }
    const m = methodOf(s);
    const c = f.call(s)!;
    const args = c.args.filter((a) => f.unwrap(a).type !== "hash");
    if (/^(?:namespace|resources?|group|segment)$/.test(m)) this.grapeBody(f, blockBody(s), { ...inner, ns: args[0] ? concat(st.ns, this.value(f, args[0], st.vars)) : st.ns });
    else if (m === "route_param" && args[0]) this.grapeBody(f, blockBody(s), { ...inner, ns: concat(st.ns, concat(lit(""), { ...this.value(f, args[0], st.vars), text: `:${this.value(f, args[0], st.vars).text}` })) });
    else if (m === "version" && blockBody(s)) this.grapeBody(f, blockBody(s), { ...inner, versions: this.versions(f, s, st.vars) });
    else if (m === "scope" || m === "with") this.grapeBody(f, blockBody(s), inner); // no path of its own
    else if (m === "mount") {
      const targets: [SyntaxNode, SyntaxNode | undefined][] = [...args.map((a): [SyntaxNode, undefined] => [a, undefined]), ...this.pairs(s).filter(([k]) => k.type !== "hash_key_symbol")];
      for (const [t, at] of targets) {
        const u = f.unwrap(t);
        const key = u.type === "constant" || u.type === "scope_resolution" ? this.find(f, u, u.text) : undefined;
        if (!key && u.type !== "identifier") continue;
        const base = at ? concat(st.base, this.value(f, at, st.vars)) : st.base;
        if (!key) for (const p of this.grapePaths({ ...st, base }, lit(""))) this.mountValue(f, u, p, st.owner);
        else if (this.kindOf(key) === "grape") {
          this.nested.add(key);
          this.grape(key, { ...inner, base });
        } else if (this.kindOf(key) === "sinatra") for (const p of this.grapePaths({ ...st, base }, lit(""))) this.mount(key, p, st.owner);
      }
    } else if (VERBS.has(m) || m === "route") {
      const methods: Method[] = m === "route" ? this.methods(f, args[0], /^(?:any|\*)$/i) : [{ name: m.toUpperCase() }];
      const paths = args.slice(m === "route" ? 1 : 0).flatMap((a) => this.list(f, a)).map((a) => this.word(f, a, st.vars));
      for (const p of paths.length ? paths : [lit("")]) for (const full of this.grapePaths(st, p)) for (const mm of methods) this.pending.push({ file: f, at: s, owner: st.owner, method: mm.name, path: noted(full, mm.note), framework: "grape", text: s.text.split("\n")[0].slice(0, 80) });
    }
  }

  private grapePaths(st: GState, path: Resolved): Resolved[] {
    const head = st.prefix ? concat(st.base, st.prefix) : st.base;
    return (st.versions?.length ? st.versions : [lit("")]).map((v) => concat(concat(concat(head, v), st.ns), path));
  }
}

/** `shallow: true|false`, else what the enclosing block says. */
const shallowOf = (opts: Map<string, SyntaxNode>, rc: RCtx) => (/^(?:true|false)$/.test(opts.get("shallow")?.text ?? "") ? opts.get("shallow")!.text === "true" : rc.shallow);

/** `"users#index"` -> ["users", "index"]. */
function target(s: string | undefined): [string, string] | undefined {
  const m = s ? /^([\w/]+)#(\w+)$/.exec(s) : null;
  return m ? [m[1], m[2]] : undefined;
}

/** Rails handler name: (`api`, `v1`) + `users` + `index` -> `Api::V1::UsersController#index`. */
function handlerOf(modules: string[], controller: string | undefined, action: string | undefined): string | undefined {
  if (!controller || !action || !/^[\w/]+$/.test(controller) || !/^\w+$/.test(action)) return undefined;
  return [...modules, ...controller.split("/")].map(camelize).join("::") + "Controller#" + action;
}

/** Optional groups give one path with and one without; `(.:format)` is dropped; `*rest` is a parameter. */
function railsPaths(text: string): string[] {
  let todo = [text.replace(/\(\.:?\w+\)/g, "").replace(/(^|\/)\*(\w+)/g, "$1:$2")];
  for (let i = 0; i < 3; i++) todo = todo.flatMap((t) => (/\([^()]*\)/.test(t) ? [t.replace(/\(([^()]*)\)/, "$1"), t.replace(/\([^()]*\)/, "")] : [t]));
  return [...new Set(todo.map((t) => t.replace(/[()]/g, "")))];
}

/** `/x/?` and `/x.?:format?` are `/x`; `/:id?` is served with and without the parameter. */
function sinatraPaths(text: string): string[] {
  const t = text.replace(/\.\?:\w+\?$/, "").replace(/\/\?$/, "");
  const opt = /\/:\w+\?$/.exec(t);
  return opt ? [t.slice(0, -1), t.slice(0, opt.index)] : [t];
}
