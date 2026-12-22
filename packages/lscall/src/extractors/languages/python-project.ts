import { Parser, type Language } from "web-tree-sitter";
import { applyConfigHit, type Resolved } from "../ts-shared.js";
import type { ExtractContext } from "../types.js";
import type { ArgView, LanguageExtractInput } from "./index.js";
import { reaching } from "./python-flow.js";
import { ormInvoke, ormMember, ormMethod, rowOf } from "./python-orm-eval.js";
import { named, SitterFile, type CallInfo, type SitterHooks, type SyntaxNode } from "./sitter.js";

/**
 * Cross-file view of the Python files of a scan, for semantics that span modules (router mounts, Django
 * `include()`, DRF viewsets, imported clients and constants).
 *
 * `PyProject.of(ctx)` parses modules on demand (the registry's tree is adopted when it comes first) and keeps a
 * static symbol table per module. `evalAll(mod, expr)` follows names, attributes, imports (relative, aliased,
 * `__init__` re-exports, `import *`), factory functions, class attributes, loop variables over literal lists and
 * function parameters (from the call sites, else the annotation) to what the expression denotes. It never executes or
 * guesses: anything else yields []. Several results mean several possible values: all of them (a loop, several
 * returns), or one of them when `maybe` says that a branch decides (python-flow.ts).
 *
 * Strings: `alternatives(() => file.resolve(node))` gives one result per value the names in it may have.
 */

export type PyVal = PyShape & {
  /** Why this is only one of several possible values. */
  maybe?: string;
};
type PyShape =
  | { k: "module"; mod: PyModule }
  /** Symbol of a module outside the scan. `fq` = dotted name (`fastapi.APIRouter`), `module` / `name` as imported. */
  | { k: "ext"; fq: string; module: string; name: string }
  /** Result of calling an external symbol, or (no `call`) a parameter / field annotated with it. */
  | { k: "obj"; fq: string; module: string; name: string; mod: PyModule; call?: CallInfo; key?: string }
  | { k: "def"; mod: PyModule; node: SyntaxNode }
  | { k: "class"; mod: PyModule; node: SyntaxNode }
  /** Instance of a class of the scan. */
  | { k: "inst"; mod: PyModule; node: SyntaxNode; callMod?: PyModule; call?: CallInfo; key?: string }
  /** Any other expression (literals, lists, ...). */
  | { k: "expr"; mod: PyModule; node: SyntaxNode };

type Sym = { /** The statement, parameter or item that binds the name. */ by: SyntaxNode } & SymShape;
type SymShape =
  | { t: "import"; module: string; name: string; at: number }
  | { t: "init"; node: SyntaxNode; at: number }
  | { t: "typed"; type: SyntaxNode; at: number }
  | { t: "def"; node: SyntaxNode; at: number }
  | { t: "param"; fn: SyntaxNode; name: string; type?: SyntaxNode; dflt?: SyntaxNode; at: number }
  | { t: "item"; iter: SyntaxNode; index?: number; at: number };

const SCOPES = ["function_definition", "class_definition", "lambda", "list_comprehension", "set_comprehension", "dictionary_comprehension", "generator_expression"];
const COMPREHENSION = /comprehension|generator/;
const MAX_VALUES = 50;
const MAX_DEPTH = 24;
const MAX_STEPS = 500;
const posix = (p: string) => p.replace(/\\/g, "/");
const uniqVals = (vs: PyVal[]): PyVal[] => {
  const seen = new Set<string>();
  return vs.filter((v) => {
    const k = valKey(v);
    return seen.has(k) ? false : (seen.add(k), true);
  });
};
function valKey(v: PyVal): string {
  if (v.k === "module") return `module:${v.mod.abs}`;
  if (v.k === "ext") return `ext:${v.fq}`;
  if ((v.k === "obj" || v.k === "inst") && v.key) return `${v.k}:${v.key}`;
  if (v.k === "obj") return `obj:${v.fq}`;
  return `${v.k}:${v.mod.abs}#${v.node.startIndex}`;
}

/** Test code mounts routers and starts clients in artificial ways; its mounts only count when there are no others. */
export const isTestFile = (rel: string) => /(?:^|\/)(?:tests?|testing)\/|(?:^|\/)(?:test_[^/]*|[^/]*_test|conftest)\.py$/.test(rel);

/** A function, class, lambda or comprehension; `up` is the next one around it. */
interface Scope {
  node: SyntaxNode;
  type: string;
  start: number;
  end: number;
  up?: Scope;
}

export class PyModule {
  /** `file.root`, which makes a new node on every access. */
  readonly root: SyntaxNode;
  /** Statements that bind names, document order. */
  readonly binders: SyntaxNode[];
  /** Document order: found by position, because `.parent` searches the tree from the root on every step. */
  private readonly nested: Scope[] = [];
  /** Finished `evalAll` results by node id, for `quick` and full evaluation. */
  readonly values = { quick: new Map<number, PyVal[]>(), full: new Map<number, PyVal[]>() };
  /** `name += ...` statements. */
  readonly appends = new Map<string, SyntaxNode[]>();
  /** Nodes that are being evaluated. */
  readonly active = new Set<number>();
  private readonly scopes = new Map<number, Map<string, Sym[]>>();
  /** Modules of `from x import *`. */
  readonly stars: string[] = [];

  constructor(
    readonly abs: string,
    readonly file: SitterFile,
  ) {
    this.root = file.root;
    let open: Scope | undefined;
    for (const node of nodesOf(this.root, SCOPES)) {
      const start = node.startIndex;
      while (open && open.end <= start) open = open.up;
      open = { node, type: node.type, start, end: node.endIndex, ...(open ? { up: open } : {}) };
      this.nested.push(open);
    }
    let by: SyntaxNode = this.root;
    const add = (scope: SyntaxNode, name: string, shape: SymShape) => {
      const s: Sym = { ...shape, by };
      let m = this.scopes.get(scope.id);
      if (!m) this.scopes.set(scope.id, (m = new Map()));
      const l = m.get(name);
      if (l) l.push(s);
      else m.set(name, [s]);
    };
    const target = (t: SyntaxNode, make: (index?: number) => SymShape) => {
      if (t.type === "identifier") add(this.scopeOf(t), t.text, make());
      else if (t.type === "attribute") {
        const obj = t.childForFieldName("object");
        const attr = t.childForFieldName("attribute");
        const cls = obj && /^(?:self|cls)$/.test(obj.text) ? this.classOf(t) : undefined;
        if (cls && attr) add(cls, `self.${attr.text}`, make());
      } else if (t.type === "pattern_list" || t.type === "tuple_pattern") {
        named(t).forEach((c, i) => c.type === "identifier" && add(this.scopeOf(c), c.text, make(i)));
      }
    };
    this.binders = nodesOf(this.root, BINDERS);
    for (const n of this.binders) {
      by = n;
      this.bind(n, add, target);
    }
  }

  private bind(n: SyntaxNode, add: (scope: SyntaxNode, name: string, s: SymShape) => void, target: (t: SyntaxNode, make: (index?: number) => SymShape) => void): void {
    const at = n.startIndex;
    switch (n.type) {
      case "import_statement":
        for (const d of named(n)) {
          const module = (d.type === "aliased_import" ? d.childForFieldName("name") : d)?.text ?? "";
          const alias = d.type === "aliased_import" ? d.childForFieldName("alias")?.text : undefined;
          if (!module) continue;
          add(this.scopeOf(n), alias ?? module, { t: "import", module, name: "*", at });
          if (!alias && module.includes(".")) add(this.scopeOf(n), module.split(".")[0], { t: "import", module: module.split(".")[0], name: "*", at });
        }
        return;
      case "import_from_statement": {
        const module = n.childForFieldName("module_name")?.text ?? "";
        if (named(n).some((c) => c.type === "wildcard_import")) this.stars.push(module);
        for (const d of n.childrenForFieldName("name")) {
          if (!d) continue;
          const name = (d.type === "aliased_import" ? d.childForFieldName("name") : d)?.text ?? "";
          const local = (d.type === "aliased_import" ? d.childForFieldName("alias")?.text : undefined) ?? name;
          if (name) add(this.scopeOf(n), local, { t: "import", module, name, at });
        }
        return;
      }
      case "assignment": {
        const left = n.childForFieldName("left");
        let right = n.childForFieldName("right");
        const type = n.childForFieldName("type");
        while (right?.type === "assignment") right = right.childForFieldName("right"); // a = b = x
        if (left && right) target(left, (index) => (index === undefined ? { t: "init", node: right!, at } : { t: "init", node: tupleItem(right!, index), at }));
        if (left && type) target(left, () => ({ t: "typed", type, at }));
        return;
      }
      case "augmented_assignment": {
        const left = n.childForFieldName("left");
        if (left?.type === "identifier" && n.childForFieldName("operator")?.text === "+=") this.appends.set(left.text, [...(this.appends.get(left.text) ?? []), n]);
        return;
      }
      case "named_expression": {
        const left = n.childForFieldName("name");
        const right = n.childForFieldName("value");
        if (left && right) target(left, () => ({ t: "init", node: right, at }));
        return;
      }
      case "with_item": {
        const v = n.childForFieldName("value");
        if (v?.type !== "as_pattern") return;
        const alias = v.childForFieldName("alias");
        const value = v.namedChild(0);
        const t = alias?.namedChild(0) ?? alias;
        if (t && value) target(t, () => ({ t: "init", node: value, at }));
        return;
      }
      case "for_statement":
      case "for_in_clause": {
        const left = n.childForFieldName("left");
        const iter = n.childForFieldName("right");
        if (left && iter) target(left, (index) => ({ t: "item", iter, ...(index !== undefined ? { index } : {}), at }));
        return;
      }
      case "class_definition":
      case "function_definition": {
        const name = n.childForFieldName("name")?.text;
        if (name) add(this.scopeOf(n), name, { t: "def", node: n, at });
        if (n.type === "class_definition") return;
        for (const p of named(n.childForFieldName("parameters"))) {
          const id = p.type === "identifier" ? p : p.type === "typed_parameter" ? p.namedChild(0) : p.childForFieldName("name");
          if (id?.type !== "identifier") continue;
          const type = p.childForFieldName("type") ?? undefined;
          const dflt = p.childForFieldName("value") ?? undefined;
          add(n, id.text, { t: "param", fn: n, name: id.text, ...(type ? { type } : {}), ...(dflt ? { dflt } : {}), at });
        }
        return;
      }
    }
  }

  /** The innermost scope that is `n` or contains it; undefined at module level. */
  private scopeAt(n: SyntaxNode): Scope | undefined {
    const start = n.startIndex;
    let lo = 0;
    for (let hi = this.nested.length; lo < hi; ) {
      const mid = (lo + hi) >> 1;
      if (this.nested[mid].start <= start) lo = mid + 1;
      else hi = mid;
    }
    let s: Scope | undefined = this.nested[lo - 1];
    if (!s) return undefined;
    const end = n.endIndex;
    // a node with the range of a scope is that scope or a wrapper around it: scopes start with a token of their own
    while (s && (s.end < end || (s.start === start && s.end === end && s.node.id !== n.id))) s = s.up;
    return s;
  }
  /** The scopes around `n`, innermost first. */
  private around(n: SyntaxNode): Scope | undefined {
    const s = this.scopeAt(n);
    return s?.node.id === n.id ? s.up : s;
  }
  scopeOf(n: SyntaxNode): SyntaxNode {
    return this.around(n)?.node ?? this.root;
  }
  /** The nearest class around `n`. */
  classOf(n: SyntaxNode): SyntaxNode | undefined {
    let s = this.around(n);
    while (s && s.type !== "class_definition") s = s.up;
    return s?.node;
  }
  /** The nearest function, class or lambda around `n`, or the module. */
  bodyOf(n: SyntaxNode): SyntaxNode {
    let s = this.around(n);
    while (s && COMPREHENSION.test(s.type)) s = s.up;
    return s?.node ?? this.root;
  }
  /** Ids of the scopes from `n` itself outwards, the module last. */
  scopeIds(n: SyntaxNode): number[] {
    const out: number[] = [];
    for (let s = this.scopeAt(n); s; s = s.up) out.push(s.node.id);
    out.push(this.root.id);
    return out;
  }

  /** Symbols of `name` visible at `at` (class bodies are invisible to nested scopes), best candidate first. */
  lookup(name: string, at: SyntaxNode): Sym[] {
    return this.find(name, at)?.syms ?? [];
  }

  /**
   * The bindings of `name` that can reach `at`, one group per statement, last one first; undefined when the order of
   * execution is not known (then `lookup` gives them all).
   */
  live(name: string, at: SyntaxNode, hit = this.find(name, at)): Sym[][] | undefined {
    if (!hit) return undefined;
    if (hit.syms.length === 1) return hit.syms[0].t === "typed" ? undefined : [hit.syms];
    return this.groups(hit.scope, hit.syms, this.useIn(hit, at));
  }
  /** Where the flow of a name's scope arrives at a use of it; undefined: at the end. */
  private useIn(hit: { scope: SyntaxNode; direct: boolean }, at: SyntaxNode): SyntaxNode | undefined {
    // a nested function sees the module as it is after loading, and a function's names as they are where it is defined
    let use: SyntaxNode | undefined = at;
    if (!hit.direct) {
      use = undefined;
      if (hit.scope.id !== this.root.id) for (let s = this.scopeAt(at); s && s.node.id !== hit.scope.id; s = s.up) use = s.node;
    }
    return use;
  }
  /** The assignments and `+=` that can reach `at`, when a `+=` does. */
  extended(name: string, at: SyntaxNode): SyntaxNode[] | undefined {
    const appends = this.appends.get(name);
    const hit = appends && this.find(name, at);
    if (!hit) return undefined;
    const own = appends.filter((a) => this.scopeOf(a).id === hit.scope.id);
    if (!own.length) return undefined;
    const writes = new Map([...hit.syms.flatMap((s) => (s.t === "typed" ? [] : [s.by])), ...own].map((w) => [w.id, w]));
    const use = this.useIn(hit, at);
    const key = `${hit.scope.id}#${name}#+=#${use?.id ?? "end"}`;
    let ids = this.flows.get(key);
    if (!ids) this.flows.set(key, (ids = reaching(hit.scope, [...writes.values()], use)));
    const live = [...writes.values()].filter((w) => ids.has(w.id));
    return live.some((w) => w.type === "augmented_assignment") ? live : undefined;
  }
  /** The bindings a module-level name, or a field set in one method, has in the end. */
  final(name: string, scope: SyntaxNode = this.root): Sym[][] | undefined {
    const syms = this.own(name, scope);
    const fns = name.startsWith("self.") ? new Set(syms.map((s) => this.scopeOf(s.by).id)) : undefined;
    if (fns && fns.size !== 1) return undefined;
    return syms.length ? this.groups(fns ? this.scopeOf(syms[0].by) : scope, syms) : undefined;
  }

  private groups(scope: SyntaxNode, syms: Sym[], use?: SyntaxNode): Sym[][] | undefined {
    const writes = new Map<number, Sym[]>();
    for (const s of syms) writes.set(s.by.id, [...(writes.get(s.by.id) ?? []), s]);
    for (const [id, l] of writes) if (l.every((s) => s.t === "typed")) writes.delete(id); // `x: T` assigns nothing
    if (!writes.size) return undefined;
    if (writes.size === 1) return [...writes.values()];
    const key = `${scope.id}#${syms[0].by.id}#${syms.length}#${use?.id ?? "end"}`;
    let ids = this.flows.get(key);
    if (!ids) this.flows.set(key, (ids = reaching(scope, [...writes.values()].map((l) => l[0].by), use)));
    const out = [...writes].filter(([id]) => ids.has(id)).map(([, l]) => l);
    return out.length ? out.sort((a, b) => b[0].by.startIndex - a[0].by.startIndex) : undefined;
  }
  private readonly flows = new Map<string, ReadonlySet<number>>();

  find(name: string, at: SyntaxNode): { scope: SyntaxNode; syms: Sym[]; direct: boolean } | undefined {
    let direct = true;
    for (let s = this.scopeAt(at); ; s = s.up) {
      const l = s?.type === "class_definition" && !direct ? undefined : this.scopes.get((s?.node ?? this.root).id)?.get(name);
      if (l) {
        // same scope: the last assignment before the use wins, then the others from last to first
        const before = direct ? l.filter((x) => x.at <= at.startIndex) : [];
        return { scope: s?.node ?? this.root, syms: [...before.reverse(), ...l.filter((x) => !before.includes(x)).reverse()], direct };
      }
      if (!s) return undefined;
      if (!COMPREHENSION.test(s.type)) direct = false;
    }
  }

  private callNodes?: SyntaxNode[];
  /** Every call, document order. */
  get calls(): SyntaxNode[] {
    return (this.callNodes ??= nodesOf(this.root, "call"));
  }
  private readonly infos = new Map<number, CallInfo | undefined>();
  /** `file.call`, decomposed once per node. */
  call(n: SyntaxNode): CallInfo | undefined {
    if (!this.infos.has(n.id)) this.infos.set(n.id, this.file.call(n));
    return this.infos.get(n.id);
  }

  private byCallee?: Map<string, SyntaxNode[]>;
  /** Calls whose callee ends in `name`, document order. */
  callsTo(name: string): SyntaxNode[] {
    if (!this.byCallee) {
      this.byCallee = new Map();
      for (const c of this.calls) {
        const f = c.childForFieldName("function");
        const last = f?.type === "attribute" ? f.childForFieldName("attribute")?.text : f?.type === "identifier" ? f.text : undefined;
        if (!last) continue;
        const l = this.byCallee.get(last);
        if (l) l.push(c);
        else this.byCallee.set(last, [c]);
      }
    }
    return this.byCallee.get(name) ?? [];
  }

  /** Symbols of the module's (or a class's) own scope. */
  own(name: string, scope: SyntaxNode = this.root): Sym[] {
    return [...(this.scopes.get(scope.id)?.get(name) ?? [])].reverse();
  }
}

function tupleItem(n: SyntaxNode, i: number): SyntaxNode {
  return (n.type === "tuple" || n.type === "expression_list" || n.type === "list") && named(n)[i] ? named(n)[i] : n;
}

/** Descendants (and the node itself) of the given types in document order; the native search is far cheaper than a walk. */
export function nodesOf(root: SyntaxNode, types: string | string[]): SyntaxNode[] {
  return root.descendantsOfType(types).filter((n): n is SyntaxNode => !!n);
}
const BINDERS = ["augmented_assignment", "import_statement", "import_from_statement", "assignment", "named_expression", "with_item", "for_statement", "for_in_clause", "class_definition", "function_definition"];

export function enclosing(n: SyntaxNode, type: string): SyntaxNode | undefined {
  for (let p = n.parent; p; p = p.parent) if (p.type === type) return p;
  return undefined;
}

/** Decorator expressions of a function / class definition. */
export function decoratorsOf(def: SyntaxNode): SyntaxNode[] {
  if (def.parent?.type !== "decorated_definition") return [];
  return named(def.parent)
    .filter((d) => d.type === "decorator")
    .map((d) => d.namedChild(0))
    .filter((d): d is SyntaxNode => !!d);
}

/** Marks a function whose results are being computed. */
const PENDING: PyVal[] = [];
const projects = new WeakMap<ExtractContext, PyProject>();
const moduleOfFile = new WeakMap<SitterFile, { project: PyProject; mod: PyModule }>();

export class PyProject {
  private readonly texts = new Map<string, string>();
  private readonly paths = new Map<string, string>(); // posix path -> abs
  /** Last two segments of a module path -> files. */
  private readonly suffixes = new Map<string, string[]>();
  private readonly resolved = new Map<string, string | undefined>();
  private readonly modules = new Map<string, PyModule | null>();
  /** Results of `returned` and `argumentsFor`. */
  private readonly passed = new Map<string, PyVal[]>();
  /** Name -> files that call something of that name. */
  private callers?: Map<string, string[]>;
  private language?: Language;
  private parser?: Parser;
  /** Evaluations cut short by a cycle or the depth limit so far: a result that contains one is not final. */
  private cuts = 0;
  /** Evaluations since the outermost one started, and what those that were cut short gave. */
  private steps = 0;
  private nesting = 0;
  private readonly partial = new Map<string, PyVal[]>();

  private constructor(readonly ctx: ExtractContext) {
    for (const abs of ctx.files) {
      if (!abs.endsWith(".py")) continue;
      try {
        this.texts.set(abs, ctx.readText(abs));
      } catch {
        continue;
      }
      this.paths.set(posix(abs), abs);
      const tail = posix(abs).replace(/(?:\/__init__)?\.py$/, "").split("/").slice(-2).join("/");
      this.suffixes.set(tail, [...(this.suffixes.get(tail) ?? []), abs]);
    }
  }

  static of(ctx: ExtractContext): PyProject {
    let p = projects.get(ctx);
    if (!p) projects.set(ctx, (p = new PyProject(ctx)));
    return p;
  }

  text(abs: string): string | undefined {
    return this.texts.get(abs);
  }

  /** The module of the file being extracted. Its `file` replaces the input's: nodes of two trees must not be mixed. */
  adopt(input: Pick<LanguageExtractInput, "abs" | "file" | "tree">): PyModule {
    this.language ??= input.tree.language;
    const known = this.modules.get(input.abs);
    if (known) {
      if (known.file !== input.file) input.tree.delete(); // already parsed for another module: free the second tree
      return known;
    }
    return this.register(input.abs, input.file);
  }

  private register(abs: string, file: SitterFile): PyModule {
    const mod = new PyModule(abs, file);
    this.modules.set(abs, mod);
    moduleOfFile.set(file, { project: this, mod });
    return mod;
  }

  module(abs: string): PyModule | undefined {
    const known = this.modules.get(abs);
    if (known !== undefined) return known ?? undefined;
    const source = this.texts.get(abs);
    if (source === undefined || !this.language) return undefined;
    if (!this.parser) {
      this.parser = new Parser();
      this.parser.setLanguage(this.language);
    }
    const tree = this.parser.parse(source);
    if (!tree) {
      this.modules.set(abs, null);
      return undefined;
    }
    return this.register(abs, new SitterFile(this.ctx, abs, this.ctx.relPath(abs), source, "py", tree, pyHooks));
  }

  /** Modules whose source matches, in ctx.files order. */
  modulesMatching(re: RegExp): PyModule[] {
    return [...this.texts].filter(([, t]) => re.test(t)).flatMap(([abs]) => this.module(abs) ?? []);
  }

  private readonly mentioned = new Map<string, boolean>();
  /** True when some Python file of the scan imports the package (cheap gate for the semantic passes). */
  imports(pkg: string): boolean {
    let r = this.mentioned.get(pkg);
    if (r === undefined) {
      const re = new RegExp(String.raw`^\s*(?:from|import)\s[^\n]*\b${pkg}\b`, "m");
      this.mentioned.set(pkg, (r = [...this.texts.values()].some((t) => re.test(t))));
    }
    return r;
  }

  // ---------------------------------------------------------------- module resolution

  /**
   * File of a dotted module as seen from `from`. Relative imports follow the package; absolute ones are looked up from
   * the importing file's folder upwards (folders that are packages themselves are not import roots, so they come
   * last), then by a unique path suffix for modules of two or more segments. A file never resolves to itself.
   */
  resolveModule(from: string, module: string): string | undefined {
    const key = `${from}|${module}`;
    if (!this.resolved.has(key)) this.resolved.set(key, this.findModule(from, module));
    return this.resolved.get(key);
  }

  private findModule(from: string, module: string): string | undefined {
    const at = (dir: string, segs: string[]): string | undefined => {
      const base = [dir, ...segs].join("/");
      const hit = (segs.length ? this.paths.get(`${base}.py`) : undefined) ?? this.paths.get(`${base}/__init__.py`);
      return hit === from ? undefined : hit;
    };
    const dirs = posix(from).split("/").slice(0, -1);
    if (module.startsWith(".")) {
      const dots = /^\.+/.exec(module)![0].length;
      return at(dirs.slice(0, dirs.length - (dots - 1)).join("/"), module.slice(dots).split(".").filter(Boolean));
    }
    const segs = module.split(".").filter(Boolean);
    if (!segs.length) return undefined;
    const roots = this.ctx.roots.map((r) => posix(r));
    const packages: string[] = [];
    for (let i = dirs.length; i > 0; i--) {
      const dir = dirs.slice(0, i).join("/");
      if (this.paths.has(`${dir}/__init__.py`)) packages.push(dir);
      else {
        const hit = at(dir, segs) ?? at(`${dir}/src`, segs);
        if (hit) return hit;
      }
      if (roots.includes(dir)) break;
    }
    for (const dir of packages) {
      const hit = at(dir, segs);
      if (hit) return hit;
    }
    if (segs.length < 2) return undefined;
    const hits = (this.suffixes.get(segs.slice(-2).join("/")) ?? []).filter((abs) => abs !== from && posix(abs).replace(/(?:\/__init__)?\.py$/, "").endsWith(`/${segs.join("/")}`));
    return hits.length === 1 ? hits[0] : undefined;
  }

  // ---------------------------------------------------------------- evaluation

  private callSites = true;
  /**
   * evalAll without looking up what callers pass for parameters. For bindings, which are computed for every
   * assignment and import of the scan; the framework passes ask about few expressions and can afford the search.
   * Of the values a branch decides between, only the last one is given.
   */
  evalQuick(mod: PyModule, node: SyntaxNode): PyVal[] {
    return this.quick(() => this.evalAll(mod, node));
  }
  quick<T>(fn: () => T): T {
    const before = this.callSites;
    this.callSites = false;
    try {
      return fn();
    } finally {
      this.callSites = before;
    }
  }

  /** First value of an expression (see evalAll). */
  eval(mod: PyModule, node: SyntaxNode): PyVal | undefined {
    return this.evalAll(mod, node)[0];
  }

  evalAll(mod: PyModule, node: SyntaxNode, depth = 0): PyVal[] {
    const { id } = node;
    const memo = this.callSites ? mod.values.full : mod.values.quick;
    const known = memo.get(id);
    if (known) return known;
    if (depth > MAX_DEPTH || mod.active.has(id)) return this.cut(); // too deep, or an import or assignment cycle
    // names that import and call each other in circles have exponentially many paths: from here on each node counts once
    const key = `${mod.abs}#${id}#${this.callSites}`;
    const part = this.steps++ > MAX_STEPS ? this.partial.get(key) : undefined;
    if (part) return this.cut(part);
    mod.active.add(id);
    this.nesting++;
    const { cuts } = this;
    try {
      const r = uniqVals(this.evalNode(mod, node, depth)).slice(0, MAX_VALUES);
      if (cuts === this.cuts || this.nesting === 1) memo.set(id, r);
      else this.partial.set(key, r);
      return r;
    } finally {
      mod.active.delete(id);
      if (--this.nesting === 0) {
        this.steps = 0;
        this.partial.clear();
      }
    }
  }

  private cut(found: PyVal[] = []): PyVal[] {
    this.cuts++;
    return found;
  }

  private evalNode(mod: PyModule, node: SyntaxNode, depth: number): PyVal[] {
    let n = mod.file.unwrap(node);
    if (n.type === "list_splat") n = mod.file.unwrap(n.namedChild(0) ?? n);
    switch (n.type) {
      case "identifier":
        return this.evalName(mod, n.text, n, depth);
      case "attribute": {
        const obj = n.childForFieldName("object");
        const attr = n.childForFieldName("attribute")?.text ?? "";
        if (!obj) return [];
        if (/^[\w.]+$/.test(n.text)) {
          const dotted = mod.lookup(n.text, n); // `import a.b.c` binds the dotted name
          if (dotted.length) return this.evalSyms(mod, n.text, dotted, undefined, depth);
        }
        if (/^(?:self|cls)$/.test(obj.text)) {
          const cls = mod.classOf(n);
          return cls ? this.member({ k: "inst", mod, node: cls }, attr, depth) : [];
        }
        return this.evalAll(mod, obj, depth + 1).flatMap((o) => this.member(o, attr, depth));
      }
      case "call": {
        const fn = n.childForFieldName("function");
        const call = mod.call(n);
        if (!fn || !call) return [];
        const key = `${mod.abs}#${n.startIndex}`;
        const invoke = (f: PyVal): PyVal[] => (f.maybe ? maybe(called(f), f.maybe) : called(f));
        const called = (f: PyVal): PyVal[] => {
          if (f.k === "ext") return [{ k: "obj", fq: f.fq, module: f.module, name: f.name, mod, call, key }];
          if (f.k === "class") return [{ k: "inst", mod: f.mod, node: f.node, callMod: mod, call, key }];
          if (f.k === "obj") return ormInvoke(f, mod);
          return f.k === "def" ? this.returned(f.mod, f.node, depth + 1) : [];
        };
        const obj = fn.type === "attribute" ? fn.childForFieldName("object") : null;
        if (!obj || /^(?:self|cls)$/.test(obj.text) || mod.lookup(fn.text, fn).length) return this.evalAll(mod, fn, depth + 1).flatMap(invoke);
        // the object is evaluated once: a second time per link would be exponential in long chains
        const method = fn.childForFieldName("attribute")?.text ?? "";
        return this.evalAll(mod, obj, depth + 1).flatMap((o) => {
          const found = this.member(o, method, depth);
          return found.length ? found.flatMap(invoke) : ormMethod(this, mod, o, method, call, key, depth);
        });
      }
      case "conditional_expression":
        {
          const arms = [n.namedChild(0), n.namedChild(2)].flatMap((c) => (c ? this.evalAll(mod, c, depth + 1) : []));
          return uniqVals(arms).length > 1 ? maybe(arms, `one of ${arms.length} values, a condition decides`) : arms;
        }
      case "boolean_operator":
        return [n.childForFieldName("left"), n.childForFieldName("right")].flatMap((c) => (c ? this.evalAll(mod, c, depth + 1) : []));
      case "none":
        return [];
      default:
        return [{ k: "expr", mod, node: n }];
    }
  }

  private evalName(mod: PyModule, name: string, at: SyntaxNode, depth: number): PyVal[] {
    const hit = mod.find(name, at);
    return hit ? this.evalSyms(mod, name, hit.syms, mod.live(name, at, hit), depth) : this.fromStars(mod, name, depth);
  }

  private fromStars(mod: PyModule, name: string, depth: number): PyVal[] {
    for (const s of mod.stars) {
      const abs = this.resolveModule(mod.abs, s);
      const m = abs ? this.module(abs) : undefined;
      const v = m ? this.export(m, name, depth + 1) : [];
      if (v.length) return v;
    }
    return [];
  }

  /**
   * The value of each binding that can arrive (`live`); without a usable one, the first of all bindings that denotes
   * something more specific than a plain expression, else the first plain one.
   */
  private evalSyms(mod: PyModule, name: string, syms: Sym[], live: Sym[][] | undefined, depth: number): PyVal[] {
    const specific = (vs: PyVal[]) => vs.some((x) => x.k !== "expr" && !(x.k === "obj" && !x.call));
    const best = (list: Sym[]): PyVal[] => {
      let plain: PyVal[] = [];
      for (const s of list) {
        const v = this.evalSym(mod, s, depth);
        if (specific(v)) return v;
        if (!plain.length) plain = v;
      }
      return plain;
    };
    if (!live) return best(syms);
    if (!this.callSites) {
      // evalQuick: a binding stands for one client, the last one a branch can give
      const v = best(live.flat());
      return specific(v) ? v : best(syms);
    }
    let found = live.map((l) => ({ v: best(l), shim: l[0].t === "import" })).filter((g) => g.v.length > 0);
    if (found.some((g) => specific(g.v))) found = found.filter((g) => specific(g.v));
    if (!found.length || (!specific(found[0].v) && syms.length > live.flat().length)) {
      const v = best(syms);
      if (!found.length || specific(v)) return v;
    }
    // `try: from a import X / except ImportError: from b import X` are the same thing under two names
    const chosen = uniqVals(found.flatMap((g) => g.v)).length > 1 && found.filter((g) => !g.shim).length > 1;
    return found.flatMap((g) => (chosen ? maybe(g.v, `one of ${found.length} values of ${name}, a branch decides`) : g.v));
  }

  private evalSym(mod: PyModule, s: Sym, depth: number): PyVal[] {
    switch (s.t) {
      case "import":
        return this.evalImport(mod.abs, s.module, s.name, depth + 1);
      case "init":
        return this.evalAll(mod, s.node, depth + 1);
      case "typed":
        return this.evalType(mod, s.type, depth + 1);
      case "def":
        return [{ k: s.node.type === "class_definition" ? "class" : "def", mod, node: s.node }];
      case "item": {
        const items = this.listItems(mod, s.iter, depth + 1);
        if (!items) return s.index === undefined ? this.evalAll(mod, s.iter, depth + 1).flatMap((v) => rowOf(this, v, depth)) : [];
        return items.flatMap((e) => {
          if (s.index === undefined) return this.evalAll(e.mod, e.node, depth + 1);
          const t = e.mod.file.unwrap(e.node);
          const item = t.type === "tuple" || t.type === "list" ? named(t)[s.index] : undefined;
          return item ? this.evalAll(e.mod, item, depth + 1) : [];
        });
      }
      case "param": {
        const passed = this.argumentsFor(mod, s.fn, s.name, depth + 1);
        if (passed.length) return passed;
        const typed = s.type ? this.evalType(mod, s.type, depth + 1) : [];
        if (typed.length || !s.dflt) return typed;
        return this.evalAll(mod, s.dflt, depth + 1);
      }
    }
  }

  evalImport(from: string, module: string, name: string, depth = 0): PyVal[] {
    if (depth > MAX_DEPTH) return this.cut();
    const load = (m: string) => {
      const abs = this.resolveModule(from, m);
      return abs ? this.module(abs) : undefined;
    };
    const mod = load(module);
    if (name === "*") return mod ? [{ k: "module", mod }] : module.startsWith(".") ? [] : [{ k: "ext", fq: module, module, name: "*" }];
    const v = mod ? this.export(mod, name, depth + 1) : [];
    if (v.length) return v;
    const sub = load(module.endsWith(".") ? module + name : `${module}.${name}`);
    if (sub) return [{ k: "module", mod: sub }];
    return module.startsWith(".") ? [] : [{ k: "ext", fq: `${module}.${name}`, module, name }];
  }

  /** A module-level name of another module. */
  private export(mod: PyModule, name: string, depth: number): PyVal[] {
    const syms = mod.own(name);
    return syms.length ? this.evalSyms(mod, name, syms, mod.final(name), depth) : this.fromStars(mod, name, depth);
  }

  private member(o: PyVal, attr: string, depth: number): PyVal[] {
    switch (o.k) {
      case "module": {
        const v = this.export(o.mod, attr, depth + 1);
        if (v.length || !/__init__\.py$/.test(o.mod.abs)) return v;
        const abs = this.resolveModule(o.mod.abs, `.${attr}`);
        const sub = abs ? this.module(abs) : undefined;
        return sub ? [{ k: "module", mod: sub }] : [];
      }
      case "ext":
        return [{ k: "ext", fq: `${o.fq}.${attr}`, module: o.module, name: o.name === "*" ? attr : o.name }];
      case "class":
      case "inst": {
        for (const c of this.mro(o)) {
          const syms = [...(o.k === "inst" ? c.mod.own(`self.${attr}`, c.node) : []), ...c.mod.own(attr, c.node)];
          if (syms.length) return this.evalSyms(c.mod, attr, syms, c.mod.own(attr, c.node).length ? undefined : c.mod.final(`self.${attr}`, c.node), depth + 1);
        }
        return [];
      }
      case "expr":
        return attr === "value" ? [o] : []; // Enum member
      case "obj":
        return ormMember(o, attr);
      default:
        return [];
    }
  }

  /** The class and its base classes that are part of the scan, nearest first. */
  mro(c: { mod: PyModule; node: SyntaxNode }): { mod: PyModule; node: SyntaxNode }[] {
    const out = [c];
    for (let i = 0; i < out.length && out.length < 40; i++) {
      for (const b of this.bases(out[i])) if (b.k === "class" && !out.some((x) => x.mod === b.mod && x.node.id === b.node.id)) out.push(b);
    }
    return out;
  }

  bases(c: { mod: PyModule; node: SyntaxNode }): PyVal[] {
    return named(c.node.childForFieldName("superclasses"))
      .filter((b) => b.type !== "keyword_argument")
      .flatMap((b) => this.evalAll(c.mod, b.type === "subscript" ? (b.childForFieldName("value") ?? b) : b));
  }

  /** Dotted names an object is an instance of: its constructor, or the external bases of its class. */
  typeNames(v: PyVal): string[] {
    if (v.k === "obj") return [v.fq];
    if (v.k !== "inst") return [];
    return this.mro(v).flatMap((c) => this.bases(c).flatMap((b) => (b.k === "ext" ? [b.fq] : [])));
  }

  /** Instances described by an annotation (`X`, `Optional[X]`, `X | None`, `Annotated[X, ...]`, "X"). */
  evalType(mod: PyModule, type: SyntaxNode, depth = 0): PyVal[] {
    const instance = (n: SyntaxNode): PyVal[] =>
      this.evalAll(mod, n, depth + 1).flatMap((v): PyVal[] => {
        if (v.k === "ext") return /^(?:[A-Z]|(?:connection|cursor)$)/.test(v.fq.split(".").pop()!) ? [{ k: "obj", fq: v.fq, module: v.module, name: v.name, mod }] : [];
        if (v.k === "expr") return v.node.id !== n.id && /^(?:subscript|binary_operator)$/.test(v.node.type) ? this.evalType(v.mod, v.node, depth + 1) : []; // Db = Annotated[Session, ...]
        return v.k === "class" ? [{ k: "inst", mod: v.mod, node: v.node }] : [];
      });
    const n = type.type === "type" ? type.namedChild(0) : type;
    if (depth > MAX_DEPTH) return this.cut();
    if (!n) return [];
    if (n.type === "identifier" || n.type === "attribute") return instance(n);
    if (n.type === "string") {
      const name = mod.file.stringLiteral(n)?.trim() ?? "";
      if (!/^\w+$/.test(name)) return [];
      return this.evalName(mod, name, n, depth + 1).flatMap((v): PyVal[] =>
        v.k === "ext" ? [{ k: "obj", fq: v.fq, module: v.module, name: v.name, mod }] : v.k === "class" ? [{ k: "inst", mod: v.mod, node: v.node }] : [],
      );
    }
    if (n.type === "binary_operator") return named(n).flatMap((c) => this.evalType(mod, c, depth + 1)); // X | None
    if (n.type === "generic_type" || n.type === "subscript") {
      const base = n.childForFieldName("value") ?? n.namedChild(0);
      const params = n.type === "subscript" ? n.childrenForFieldName("subscript").filter((x): x is SyntaxNode => !!x) : named(n.namedChild(1));
      if (base && /(?:^|\.)(?:Optional|Annotated|Union)$/.test(base.text)) return params.slice(0, base.text.endsWith("Annotated") ? 1 : undefined).flatMap((p) => this.evalType(mod, p, depth + 1));
      return base && !/(?:^|\.)(?:list|dict|set|tuple|List|Dict|Set|Tuple|Callable|Type|type|Iterable|Iterator|Sequence|Mapping|AsyncIterator|AsyncGenerator|Generator)$/.test(base.text) ? instance(base) : [];
    }
    return [];
  }

  /** What a function returns (or yields): its return expressions, else its annotation. */
  private returned(mod: PyModule, fn: SyntaxNode, depth: number): PyVal[] {
    const key = `${mod.abs}#${fn.startIndex}${this.callSites ? "" : "#quick"}`;
    let r = this.passed.get(key);
    if (r === PENDING) return this.cut();
    if (!r) {
      this.passed.set(key, PENDING); // recursion adds nothing
      r = uniqVals(returnsOf(mod, fn).flatMap((e) => this.evalAll(mod, e, depth + 1)));
      const type = r.length ? null : fn.childForFieldName("return_type");
      if (type) r = this.evalType(mod, type, depth + 1);
      this.passed.set(key, r);
    }
    return r;
  }

  /** What the call sites of `fn` pass for a parameter. */
  private argumentsFor(mod: PyModule, fn: SyntaxNode, param: string, depth: number): PyVal[] {
    if (!this.callSites || param === "self" || param === "cls") return [];
    const key = `${mod.abs}#${fn.startIndex}#${param}`;
    let r = this.passed.get(key);
    if (r === PENDING) return this.cut();
    if (!r) {
      this.passed.set(key, PENDING); // recursion: a call site inside the function itself adds nothing
      this.passed.set(key, (r = uniqVals(this.findArguments(mod, fn, param, depth)).slice(0, MAX_VALUES)));
    }
    return r;
  }

  private filesCalling(name: string): string[] {
    if (!this.callers) {
      this.callers = new Map();
      for (const [abs, text] of this.texts) {
        const names = new Set<string>();
        for (const m of text.matchAll(/(\b(?:def|class)\s+)?\b(\w+)\s*\(/g)) if (!m[1]) names.add(m[2]);
        for (const n of names) {
          const l = this.callers.get(n);
          if (l) l.push(abs);
          else this.callers.set(n, [abs]);
        }
      }
    }
    return this.callers.get(name) ?? [];
  }

  private findArguments(mod: PyModule, fn: SyntaxNode, param: string, depth: number): PyVal[] {
    if (depth > MAX_DEPTH) return this.cut();
    const fnName = fn.childForFieldName("name")?.text;
    if (!fnName) return [];
    const cls = mod.classOf(fn);
    const method = !!cls && mod.scopeOf(fn).id === cls.id;
    const init = method && fnName === "__init__";
    const callee = init ? (cls!.childForFieldName("name")?.text ?? "") : fnName;
    const params = named(fn.childForFieldName("parameters")).map((p) => (p.type === "identifier" ? p : p.type === "typed_parameter" ? p.namedChild(0) : p.childForFieldName("name"))?.text ?? "*");
    const isStatic = method && decoratorsOf(fn).some((d) => d.text === "staticmethod");
    const star = params.indexOf("*");
    const pos = params.indexOf(param);
    const index = star >= 0 && star < pos ? -1 : pos - (method && !isStatic ? 1 : 0);
    const files = this.filesCalling(callee);
    if (files.length > 200) return [];
    const target = init ? cls! : fn;
    const out: PyVal[] = [];
    for (const abs of files) {
      const m = this.module(abs);
      if (!m) continue;
      for (const c of m.callsTo(callee)) {
        const f = c.childForFieldName("function")!;
        const info = m.call(c);
        const arg = info?.kwargs.find(([k]) => k === param)?.[1] ?? (index >= 0 ? info?.args[index] : undefined);
        if (!arg) continue;
        const same = this.evalAll(m, f, depth + 1).some((v) => (v.k === "def" || v.k === "class") && v.mod === mod && v.node.id === target.id);
        if (same) out.push(...this.evalAll(m, arg, depth + 1));
      }
      if (out.length > MAX_VALUES) break;
    }
    return out;
  }

  /** Elements of a list-like expression (literals, `+`, `*splat`, names of lists in any module); undefined when unknown. */
  listItems(mod: PyModule, node: SyntaxNode, depth = 0): { mod: PyModule; node: SyntaxNode }[] | undefined {
    if (depth > MAX_DEPTH) {
      this.cuts++;
      return undefined;
    }
    const n = mod.file.unwrap(node);
    if (n.type === "list" || n.type === "tuple" || n.type === "set" || n.type === "expression_list") {
      const out: { mod: PyModule; node: SyntaxNode }[] = [];
      for (const e of named(n)) {
        if (e.type !== "list_splat") out.push({ mod, node: e });
        else {
          const inner = e.namedChild(0) ? this.listItems(mod, e.namedChild(0)!, depth + 1) : undefined;
          if (!inner) return undefined;
          out.push(...inner);
        }
      }
      return out;
    }
    if (n.type === "binary_operator" && n.childForFieldName("operator")?.text === "+") {
      const l = this.listItems(mod, n.childForFieldName("left")!, depth + 1);
      const r = this.listItems(mod, n.childForFieldName("right")!, depth + 1);
      return l && r ? [...l, ...r] : undefined;
    }
    if (n.type !== "identifier" && n.type !== "attribute" && n.type !== "call") return undefined;
    const vs = this.evalAll(mod, n, depth + 1);
    const v = vs[0];
    if (!v || (vs.length > 1 && !vs.every((x) => x.maybe))) return undefined;
    const lists = vs.map((x) => (x.k === "expr" && !(x.mod === mod && x.node.id === n.id) ? this.listItems(x.mod, x.node, depth + 1) : undefined));
    return lists.some((l) => !l) ? undefined : lists.flatMap((l) => l!);
  }

  // ---------------------------------------------------------------- strings with several values

  /** The value taken for each branch-dependent name while `alternatives` runs. */
  private picks?: ReadonlyMap<string, number>;
  private asked = new Map<string, { n: number; nodes: SyntaxNode[] }>();

  /** Run `fn` with the values of one `alternatives` result. */
  under<T>(picks: ReadonlyMap<string, number> | undefined, fn: () => T): T {
    const [before, asked] = [this.picks, this.asked];
    [this.picks, this.asked] = [picks, new Map()];
    try {
      return fn();
    } finally {
      [this.picks, this.asked] = [before, asked];
    }
  }

  /**
   * `fn` once per combination of the values that the names it resolves can have. `at` is the expression that gives the
   * value which differs from the first result. More than 16 combinations are left unresolved.
   */
  alternatives<T>(fn: () => T): { value: T; picks: ReadonlyMap<string, number>; at?: SyntaxNode }[] {
    const out: { value: T; picks: ReadonlyMap<string, number>; at?: SyntaxNode }[] = [];
    const todo: { picks: ReadonlyMap<string, number>; at?: SyntaxNode }[] = [{ picks: new Map() }];
    for (let t = todo.shift(); t; t = todo.shift()) {
      const { picks } = t;
      if (out.length >= 16) return [{ value: this.under(undefined, fn), picks: new Map() }];
      const { value, asked } = this.under(picks, () => ({ value: fn(), asked: this.asked }));
      const taken = new Map(picks);
      for (const [key, c] of asked) {
        if (picks.has(key)) continue;
        for (let i = 1; i < c.n; i++) todo.push({ picks: new Map([...taken, [key, i]]), at: c.nodes[i] });
        taken.set(key, 0);
      }
      out.push({ value, picks: taken, ...(t.at ? { at: t.at } : {}) });
    }
    return out;
  }

  /** One of `values` under the current picks; undefined outside `alternatives` when there are several. */
  private pick(key: string, what: string, values: { file: SitterFile; node: SyntaxNode }[], depth: number, note: string[] = []): Resolved | undefined {
    const known = values.filter((v) => v.node.type !== "none");
    const list = (known.length ? known : values).filter((v, i, a) => a.findIndex((x) => x.node.text === v.node.text) === i);
    if (list.length === 1) return withNotes(list[0].file.resolve(list[0].node, depth + 1), note);
    if (!this.picks) return undefined;
    if (!this.asked.has(key)) this.asked.set(key, { n: list.length, nodes: list.map((v) => v.node) });
    const v = list[this.picks.get(key) ?? 0] ?? list[0];
    return withNotes(v.file.resolve(v.node, depth + 1), [`one of ${list.length} values of ${what}`]);
  }

  /** Outermost parts of an argument whose string value may depend on a branch (a cheap over-approximation). */
  varying(mod: PyModule, node: SyntaxNode, depth = 0): SyntaxNode[] {
    const out: SyntaxNode[] = [];
    for (const n of nodesOf(node, ["conditional_expression", "identifier", "attribute"])) {
      if (out.some((o) => n.startIndex >= o.startIndex && n.endIndex <= o.endIndex)) continue;
      if (this.mayVary(mod, n, depth)) out.push(n);
    }
    return out;
  }
  private mayVary(mod: PyModule, n: SyntaxNode, depth: number): boolean {
    if (n.type === "conditional_expression") return true;
    let syms: Sym[];
    if (n.type === "identifier") {
      if (mod.appends.has(n.text)) return true;
      syms = mod.lookup(n.text, n);
    } else {
      const cls = /^self\.\w+$/.test(n.text) ? mod.classOf(n) : undefined;
      if (!cls) {
        const root = /^\w+\.\w+$/.test(n.text) ? mod.lookup(n.childForFieldName("object")!.text, n)[0] : undefined;
        const v = root?.t === "import" ? this.evalImport(mod.abs, root.module, root.name)[0] : undefined;
        return v?.k === "module" && v.mod.own(n.childForFieldName("attribute")!.text).length > 1;
      }
      syms = mod.own(n.text, cls);
    }
    const [s] = syms;
    if (!s || syms.length > 1) return syms.length > 1;
    if (s.t === "init") return depth < 3 && s.node.type !== "call" && this.varying(mod, s.node, depth + 1).length > 0;
    if (s.t !== "import" || s.name === "*") return false;
    const abs = this.resolveModule(mod.abs, s.module);
    const other = abs ? this.module(abs) : undefined;
    const target = other?.own(s.name) ?? [];
    return target.length > 1 || (target[0]?.t === "init" && target[0].node.type === "conditional_expression");
  }

  /** Where the values of a name come from: the items of the literal list a loop runs over, or its assignments in several branches. */
  origins(mod: PyModule, node: SyntaxNode): { node: SyntaxNode; maybe?: string }[] {
    const n = mod.file.unwrap(node);
    if (n.type === "conditional_expression") return [n.namedChild(0), n.namedChild(2)].flatMap((a) => (a ? [{ node: a, maybe: "one of 2 values, a condition decides" }] : []));
    const live = n.type === "identifier" ? mod.live(n.text, n) : undefined;
    const first = live?.[0]?.[0];
    if (live?.length === 1 && first?.t === "item" && first.index === undefined) {
      const items = this.listItems(mod, first.iter);
      if (items?.length && items.every((i) => i.mod === mod)) return items.map((i) => ({ node: i.node }));
    }
    const inits = live?.map((l) => l.find((s) => s.t === "init")) ?? [];
    if (inits.length < 2 || inits.some((s) => !s)) return [{ node: n }];
    return inits.reverse().map((s) => ({ node: (s as Extract<Sym, { t: "init" }>).node, maybe: `one of ${inits.length} values of ${n.text}, a branch decides` }));
  }

  /** Value of a name after `name += right`, with the `+=` that always run before it. */
  private appended(mod: PyModule, last: SyntaxNode, depth: number): Resolved {
    const { file } = mod;
    const parts: SyntaxNode[] = [];
    let left = last.childForFieldName("left")!;
    for (let s = last; parts.length < 200; ) {
      parts.unshift(s.childForFieldName("right")!);
      left = s.childForFieldName("left")!;
      const before = mod.extended(left.text, left);
      if (before?.length !== 1) break;
      s = before[0];
    }
    return [left, ...parts].map((n) => file.resolve(n, depth + 1)).reduce((a, b) => ({
      text: a.text + b.text,
      notes: [...a.notes, ...b.notes],
      problems: [...a.problems, ...b.problems],
      evidence: [...(a.evidence ?? []), ...(b.evidence ?? [])],
    }));
  }
  /** Names whose `+=` are being left out. */
  private readonly plain = new Set<string>();
  /**
   * A name that `+=` made longer. A part that only some branches add (`if x: sql += " AND ..."`) is left out, unless
   * the SQL text still lacks its table without it.
   */
  private lengthened(mod: PyModule, node: SyntaxNode, depth: number): Resolved | undefined {
    const key = `${mod.abs}#${node.id}`;
    const live = this.plain.has(key) ? undefined : mod.extended(node.text, node);
    if (!live) return undefined;
    if (live.length === 1) return this.appended(mod, live[0], depth);
    this.plain.add(key);
    try {
      const r = mod.file.resolve(node, depth);
      if (!/\b(?:from|into|update|join|table)\s*$/i.test(r.text)) return r;
      const syms = mod.lookup(node.text, node);
      const values = live.map((w) => {
        const s = syms.find((x) => x.by.id === w.id && x.t === "init");
        return { file: mod.file, node: s?.t === "init" ? s.node : w };
      });
      return this.pick(key, node.text, values, depth) ?? r;
    } finally {
      this.plain.delete(key);
    }
  }

  /** `a if c else b`, and names assigned or extended more than once in this module. */
  resolveChoice(mod: PyModule, node: SyntaxNode, depth: number): Resolved | undefined {
    if (depth > 6) return undefined;
    const { file } = mod;
    const longer = node.type === "augmented_assignment" ? this.appended(mod, node, depth) : node.type === "identifier" ? this.lengthened(mod, node, depth) : undefined;
    if (longer) return longer;
    const text = node.text.replace(/\s+/g, " ").slice(0, 60);
    if (node.type === "conditional_expression") {
      const arms = [node.namedChild(0), node.namedChild(2)].flatMap((a) => (a ? [{ file, node: file.unwrap(a) }] : []));
      return this.pick(`${mod.abs}#${node.id}`, text, arms, depth);
    }
    let live: Sym[][] | undefined;
    if (node.type === "identifier") {
      if (file.constNode(node.text) && mod.lookup(node.text, node).length < 2) return undefined;
      live = mod.live(node.text, node);
    } else if (/^self\.\w+$/.test(node.text)) {
      const cls = mod.classOf(node);
      const name = node.text.slice(5);
      live = cls && !file.constNode(name) && !mod.own(name, cls).length ? mod.final(node.text, cls) : undefined;
    }
    const groups = live?.map((l) => l.find((s) => s.t === "init") ?? l[0]).reverse();
    if (!groups?.length || !groups.some((s) => s.t === "init") || groups.some((s) => s.t === "import" || s.t === "def")) return undefined;
    if (groups.length === 1 && file.constNode(node.text)) return undefined;
    // a parameter or loop variable stays unknown: its own node is not resolvable
    const values = groups.map((s) => ({ file, node: s.t === "init" ? file.unwrap(s.node) : s.by }));
    if (values.some((v) => v.node.id === node.id)) return undefined;
    return this.pick(`${mod.abs}#${groups.map((s) => s.by.id).join(",")}#${node.text}`, text, values, depth, [`const ${text}`]);
  }

  /** Imported constants and settings attributes (`PREFIX`, `config.PREFIX`, `settings.API_PREFIX`) as strings. */
  resolveConst(mod: PyModule, node: SyntaxNode, depth: number): Resolved | undefined {
    if (node.type === "attribute") {
      const obj = node.childForFieldName("object");
      const attr = node.childForFieldName("attribute")?.text ?? "";
      const o = obj && !/^(?:self|cls|os|os\.environ)$/.test(obj.text) ? this.eval(mod, obj) : undefined;
      if ((o?.k === "inst" || o?.k === "class") && this.typeNames({ k: "inst", mod: o.mod, node: o.node }).some((t) => /(?:^|\.)BaseSettings$/.test(t))) {
        // pydantic settings: the environment wins over the class default
        const out: Resolved = { text: "", notes: [], problems: [], evidence: [] };
        for (const name of [attr, attr.toUpperCase()]) if (applyConfigHit(this.ctx, out, name, o.mod.abs, (f) => `env ${name} from ${f}`)) return out;
      }
    } else if (mod.lookup(node.text, node)[0]?.t !== "import" && !(mod.stars.length && !mod.lookup(node.text, node).length)) return undefined;
    const vs = this.evalAll(mod, node);
    const v = vs[0];
    if (vs.length > 1 && vs.every((x) => x.maybe && x.k === "expr" && x.mod !== mod)) {
      const list = vs.flatMap((x) => (x.k === "expr" ? [{ file: x.mod.file, node: x.node }] : [])).reverse();
      return this.pick(`${list.map((x) => `${x.file.abs}#${x.node.id}`).join(",")}`, `${node.text.slice(0, 60)} from ${list[0].file.rel}`, list, depth);
    }
    if (vs.length !== 1 || v.k !== "expr" || v.mod === mod) return undefined;
    const r = v.mod.file.resolve(v.node, depth + 1);
    return r.problems.length ? undefined : { ...r, notes: [`const ${node.text.slice(0, 60)} from ${v.mod.file.rel}`, ...r.notes] };
  }
}

const maybe = (vs: PyVal[], why: string): PyVal[] => vs.map((v) => ({ ...v, maybe: v.maybe ?? why }));
const withNotes = (r: Resolved, notes: string[]): Resolved => ({ ...r, notes: [...notes, ...r.notes] });

function returnsOf(mod: PyModule, fn: SyntaxNode): SyntaxNode[] {
  const body = fn.childForFieldName("body");
  if (!body) return [];
  return nodesOf(body, ["return_statement", "yield"])
    .filter((r) => mod.scopeOf(r).id === fn.id)
    .map((r) => r.namedChild(0))
    .filter((r): r is SyntaxNode => !!r);
}

/** Resolution hook of the Python extractor: branch-dependent names, constants of other modules (tried before the generic rules). */
export const pyHooks: SitterHooks = {
  resolve(file, expr, depth) {
    const node = file.unwrap(expr);
    if (node.type !== "identifier" && node.type !== "attribute" && node.type !== "conditional_expression" && node.type !== "augmented_assignment") return undefined;
    const m = moduleOfFile.get(file);
    return m && (m.project.resolveChoice(m.mod, node, depth) ?? (node.type !== "identifier" && node.type !== "attribute" ? undefined : m.project.resolveConst(m.mod, node, depth)));
  },
};

/** An argument as it is under one result of `alternatives`. */
export class PickedView implements ArgView {
  constructor(
    private readonly project: PyProject,
    private readonly picks: ReadonlyMap<string, number>,
    private readonly inner: ArgView,
  ) {}
  private wrap<T>(v: ArgView | T): ArgView | T {
    return v && typeof v === "object" ? new PickedView(this.project, this.picks, v as ArgView) : v;
  }
  get text(): string {
    return this.inner.text;
  }
  get bareText(): string {
    return this.inner.bareText;
  }
  isStringLike(): boolean {
    return this.inner.isStringLike();
  }
  resolveString(ctx: ExtractContext): Resolved {
    return this.project.under(this.picks, () => this.inner.resolveString(ctx));
  }
  envName(): string | undefined {
    return this.inner.envName();
  }
  prop(name: string): ArgView | undefined | "spread" | "opaque" {
    return this.wrap(this.inner.prop(name));
  }
  asNew(): { name: string; args: ArgView[] } | undefined {
    const n = this.inner.asNew();
    return n && { name: n.name, args: n.args.map((a) => this.wrap(a) as ArgView) };
  }
  keyword(name: string): ArgView | undefined {
    return this.wrap(this.inner.keyword(name));
  }
}

/** A constant string as an ArgView (synthetic facts: Django table names, MCP tools, LLM providers). */
export class LiteralView implements ArgView {
  constructor(
    readonly text: string,
    readonly notes: string[] = [],
    /** Non-empty: the value is not known (`text` is shown in the reason). */
    readonly problems: string[] = [],
  ) {}
  get bareText(): string {
    return this.text;
  }
  isStringLike(): boolean {
    return true;
  }
  resolveString(): Resolved {
    return { text: this.problems.length ? "${param}" : this.text, notes: [...this.notes], problems: [...this.problems], evidence: [] };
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
