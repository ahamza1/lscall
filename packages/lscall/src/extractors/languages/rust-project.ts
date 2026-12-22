import { dirname, sep } from "node:path";
import type { Resolved } from "../ts-shared.js";
import type { ExtractContext } from "../types.js";
import { crateName, emptyResolved, macroArgs, macroName, parseRust } from "./rust-ast.js";
import { resolveVariable } from "./ruby-rust-values.js";
import { named, SitterFile, type SitterHooks, type SyntaxNode } from "./sitter.js";
import type { ArgView } from "./types.js";

/**
 * Scan-wide knowledge for the Rust extractor, one instance per ExtractContext: every `.rs` file parsed once, with
 * the crate and module it belongs to, so that a path (`users::router`, `crate::paths::USERS`, an alias, a
 * `pub use` re-export, `Self::routes`, another crate of the workspace) names one definition instead of every
 * function of that name. Definitions are keyed by absolute path (`<crate>::<module>::<name>`).
 *
 * Module paths come from file names (`src/users.rs`, `src/users/mod.rs`) and inline `mod x { }`; `#[path]` is not
 * read. `src/bin/x.rs`, `examples/` and `tests/` files are crates of their own.
 */

export interface RsFile {
  file: SitterFile;
  abs: string;
  service: string;
  /** Module path of the file, crate first. */
  mods: string[];
  /** Length of the crate root in `mods`. */
  rootLen: number;
  /** `use` paths as written, with the module they are written in. */
  uses: Map<string, { segs: string[]; cur: string[] }>;
  globs: { segs: string[]; cur: string[] }[];
  /** tests/, benches/ or examples/ file. */
  test: boolean;
}
export interface RsFn {
  name: string;
  /** Absolute path, `::` joined. */
  path: string;
  node: SyntaxNode;
  rs: RsFile;
  hasSelf: boolean;
  test: boolean;
}
/** A table declared by diesel's `table!` (path of the table module) or a sea-orm entity (path of the entity module). */
export interface RsTable {
  orm: "diesel" | "sea_orm";
  table: string;
}

const key = (p: string[]) => p.join("::");
const TEST_DIRS = new Set(["tests", "benches", "examples"]);

function push<K, V>(m: Map<K, V[]>, k: K, v: V) {
  const l = m.get(k);
  if (l) l.push(v);
  else m.set(k, [v]);
}

/** Attribute texts (`cfg(test)`, `get("/x")`) written before an item. */
export function attributesOf(item: SyntaxNode): SyntaxNode[] {
  const out: SyntaxNode[] = [];
  for (let s = item.previousNamedSibling; s && (s.type === "attribute_item" || s.type === "line_comment" || s.type === "block_comment"); s = s.previousNamedSibling) {
    const a = s.type === "attribute_item" ? named(s).find((c) => c.type === "attribute") : undefined;
    if (a) out.unshift(a);
  }
  return out;
}

const caches = new WeakMap<ExtractContext, RustProject>();

export class RustProject {
  readonly files = new Map<string, RsFile>();
  readonly fnsByName = new Map<string, RsFn[]>();
  private readonly fnsByPath = new Map<string, RsFn[]>();
  private readonly consts = new Map<string, { rs: RsFile; node: SyntaxNode }>();
  private readonly aliases = new Map<string, { rs: RsFile; node: SyntaxNode }>();
  private readonly tables = new Map<string, RsTable>();
  private readonly types = new Set<string>();
  /** Every module path of the scan -> the files defining it. */
  private readonly modules = new Map<string, RsFile[]>();
  private readonly crates = new Set<string>();
  /** Per service: trait short names implemented as `impl x_server::Short for T` (`?Short` when unqualified). */
  readonly grpcImpls = new Map<string, Set<string>>();
  readonly includeProto = new Map<string, string[]>();

  static of(ctx: ExtractContext): RustProject {
    let p = caches.get(ctx);
    if (!p) {
      p = new RustProject(ctx);
      caches.set(ctx, p);
      p.load();
    }
    return p;
  }

  private constructor(readonly ctx: ExtractContext) {}

  private load() {
    const manifests = new Map<string, string>();
    for (const f of this.ctx.files) if (f.endsWith(`${sep}Cargo.toml`)) {
      const m = /^\s*\[package\][^[]*?^\s*name\s*=\s*"([^"]+)"/ms.exec(this.read(f));
      if (m) manifests.set(dirname(f), crateName(m[1]));
    }
    for (const abs of this.ctx.files) {
      if (!abs.endsWith(".rs")) continue;
      const src = this.read(abs);
      const tree = src ? parseRust(src) : null;
      if (!tree) continue;
      const file = new SitterFile(this.ctx, abs, this.ctx.relPath(abs), src, "rs", tree, hooks);
      const rs: RsFile = { file, abs, service: this.ctx.serviceOf(abs), ...modulePath(abs, manifests), uses: new Map(), globs: [] };
      this.files.set(abs, rs);
      this.crates.add(rs.mods[0]);
      for (let i = 1; i <= rs.mods.length; i++) push(this.modules, key(rs.mods.slice(0, i)), rs);
      this.index(rs);
    }
    for (const l of this.includeProto.values()) l.sort();
  }

  private read(f: string): string {
    try {
      return this.ctx.readText(f);
    } catch {
      return "";
    }
  }

  private index(rs: RsFile) {
    const f = rs.file;
    f.walk((n) => {
      switch (n.type) {
        case "use_declaration": {
          const arg = n.childForFieldName("argument");
          if (arg) this.useTree(rs, arg, [], this.moduleOf(rs, n));
          return false;
        }
        case "mod_item": {
          const nm = n.childForFieldName("name")?.text;
          if (nm && n.childForFieldName("body")) push(this.modules, key([...this.moduleOf(rs, n), nm]), rs);
          return;
        }
        case "function_item": {
          const name = n.childForFieldName("name")?.text;
          if (!name) return;
          const ty = implType(n);
          const path = key([...this.moduleOf(rs, n), ...(ty ? [ty] : []), name]);
          const hasSelf = named(n.childForFieldName("parameters"))[0]?.type === "self_parameter";
          const fn: RsFn = { name, path, node: n, rs, hasSelf, test: this.isTest(rs, n) };
          push(this.fnsByName, name, fn);
          push(this.fnsByPath, path, fn);
          return;
        }
        case "const_item":
        case "static_item": {
          const name = n.childForFieldName("name")?.text;
          const v = n.childForFieldName("value");
          const ty = implType(n);
          const k = key([...this.moduleOf(rs, n), ...(ty ? [ty] : []), name ?? ""]);
          if (name && v && !this.consts.has(k)) this.consts.set(k, { rs, node: v });
          return;
        }
        case "struct_item":
        case "enum_item": {
          const name = n.childForFieldName("name")?.text;
          const mod = this.moduleOf(rs, n);
          if (name) this.types.add(key([...mod, name]));
          const so = attributesOf(n).find((a) => named(a)[0]?.text === "sea_orm" && /\btable_name\s*=/.test(a.text));
          if (so) {
            const t = /\btable_name\s*=\s*"([^"]+)"/.exec(so.text)?.[1];
            const schema = /\bschema_name\s*=\s*"([^"]+)"/.exec(so.text)?.[1];
            if (t) {
              this.tables.set(key(mod), { orm: "sea_orm", table: schema ? `${schema}.${t}` : t });
              // written by DeriveEntityModel, so no item declares them
              for (const d of ["Entity", "ActiveModel"]) this.types.add(key([...mod, d]));
            }
          }
          return;
        }
        case "type_item": {
          const name = n.childForFieldName("name")?.text;
          const type = n.childForFieldName("type");
          if (name && type) this.aliases.set(key([...this.moduleOf(rs, n), name]), { rs, node: type });
          if (name) this.types.add(key([...this.moduleOf(rs, n), name]));
          return;
        }
        case "macro_invocation": {
          const nm = macroName(n)?.text.split("::").pop();
          if (nm === "table") this.dieselTable(rs, n);
          else if (nm === "include_proto") {
            const lit = named(named(n).filter((c) => c.type === "token_tree").pop()).find((c) => c.type === "string_literal");
            const pkg = lit ? f.stringLiteral(lit) : undefined;
            const list = this.includeProto.get(rs.service);
            if (pkg && !list?.includes(pkg)) push(this.includeProto, rs.service, pkg);
          }
          return;
        }
        case "impl_item": {
          const tr = n.childForFieldName("trait");
          const segs = tr ? tr.text.replace(/<[\s\S]*$/, "").split("::") : [];
          if (segs[segs.length - 1] === "EntityName") this.entityName(rs, n);
          let set = this.grpcImpls.get(rs.service);
          if (!set) this.grpcImpls.set(rs.service, (set = new Set()));
          if (segs.length >= 2 && /_server$/.test(segs[segs.length - 2])) set.add(segs[segs.length - 1]);
          else if (segs.length === 1) set.add(`?${segs[0]}`); // resolved against imports per file
        }
      }
    });
  }

  /** `impl EntityName for Entity { fn table_name(&self) -> &'static str { "cake" } }`: sea-orm's expanded entity format. */
  private entityName(rs: RsFile, n: SyntaxNode) {
    const literal = (fn: string) => {
      const body = named(n.childForFieldName("body")).find((c) => c.type === "function_item" && c.childForFieldName("name")?.text === fn)?.childForFieldName("body");
      return /^\{\s*(?:Some\(\s*)?"([^"]+)"(?:\.into\(\))?\s*\)?\s*\}$/.exec(body?.text ?? "")?.[1];
    };
    const t = literal("table_name");
    const schema = literal("schema_name");
    const mod = this.moduleOf(rs, n);
    if (!t || n.childForFieldName("type")?.text !== "Entity") return;
    this.tables.set(key(mod), { orm: "sea_orm", table: schema ? `${schema}.${t}` : t });
    for (const d of ["Entity", "ActiveModel"]) this.types.add(key([...mod, d]));
  }

  /** `diesel::table! { schema.users (id) { #[sql_name = "x"] .. } }`: the macro declares module `users`. */
  private dieselTable(rs: RsFile, n: SyntaxNode) {
    const body = named(n).filter((c) => c.type === "token_tree").pop()?.text.slice(1, -1).replace(/\/\/.*$/gm, "") ?? "";
    const head = /^((?:\s*(?:use\s[^;]*;|#\[[^\]]*\]))*)\s*(?:(\w+)\s*\.\s*)?(\w+)\s*(?:\([^)]*\)\s*)?\{/.exec(body);
    if (!head) return;
    const name = /#\[\s*sql_name\s*=\s*"([^"]+)"/.exec(head[1])?.[1] ?? head[3];
    const mod = [...this.moduleOf(rs, n), head[3]];
    this.tables.set(key(mod), { orm: "diesel", table: head[2] ? `${head[2]}.${name}` : name });
    push(this.modules, key(mod), rs);
  }

  private useTree(rs: RsFile, n: SyntaxNode, prefix: string[], cur: string[]) {
    const segsOf = (x: SyntaxNode | null | undefined) => (x ? x.text.split("::").map((s) => s.trim()).filter(Boolean) : []);
    const add = (segs: string[], local: string | undefined) => {
      if (local && segs.length && !rs.uses.has(local)) rs.uses.set(local, { segs, cur });
    };
    switch (n.type) {
      case "self":
        return add(prefix, prefix[prefix.length - 1]);
      case "use_as_clause":
        return add([...prefix, ...segsOf(n.childForFieldName("path"))].filter((s, i) => i === 0 || s !== "self"), n.childForFieldName("alias")?.text);
      case "scoped_use_list":
      case "use_list": {
        const p = n.type === "use_list" ? prefix : [...prefix, ...segsOf(n.childForFieldName("path"))];
        for (const c of named(n.type === "use_list" ? n : n.childForFieldName("list"))) this.useTree(rs, c, p, cur);
        return;
      }
      case "use_wildcard":
        rs.globs.push({ segs: [...prefix, ...segsOf(named(n)[0])], cur });
        return;
      default: {
        const segs = [...prefix, ...segsOf(n)];
        add(segs, segs[segs.length - 1]);
      }
    }
  }

  // ---------------------------------------------------------------- paths

  /** Module path a node is written in. */
  moduleOf(rs: RsFile, n: SyntaxNode): string[] {
    const inner: string[] = [];
    for (let p = n.parent; p; p = p.parent) if (p.type === "mod_item") inner.unshift(p.childForFieldName("name")?.text ?? "");
    return inner.length ? [...rs.mods, ...inner] : rs.mods;
  }

  /** Inside `#[cfg(test)]`, a `#[test]` function, or a tests/ benches/ examples/ file. */
  isTest(rs: RsFile, n: SyntaxNode): boolean {
    if (rs.test) return true;
    for (let p: SyntaxNode | null = n; p; p = p.parent) {
      if ((p.type === "mod_item" || p.type === "function_item") && attributesOf(p).some((a) => /^(?:cfg\s*\(\s*test\s*\)|(?:\w+::)*test\b)/.test(a.text))) return true;
    }
    return false;
  }

  /** Absolute path of a path written at `node`; paths into crates outside the scan start with that crate's name. */
  resolve(rs: RsFile, node: SyntaxNode, segs: string[]): string[] {
    const cur = this.moduleOf(rs, node);
    if (segs[0] === "Self") {
      const ty = implType(node);
      return this.canonical([...cur, ...(ty ? [ty] : []), ...segs.slice(1)]);
    }
    return this.canonical(this.absolute(rs, cur, segs, 0));
  }

  /** `globs` is off for the path of a glob itself: `use lapin::*` does not come from another glob. */
  private absolute(rs: RsFile, cur: string[], segs: string[], depth: number, globs = true): string[] {
    const [s0, ...rest] = segs;
    if (s0 === "crate") return [...rs.mods.slice(0, rs.rootLen), ...rest];
    if (s0 === "self") return [...cur, ...rest];
    if (s0 === "super") return this.absolute(rs, cur.slice(0, Math.max(rs.rootLen, cur.length - 1)), rest[0] === "super" ? rest : ["self", ...rest], depth, globs);
    if (this.defined([...cur, s0])) return [...cur, ...segs];
    const use = rs.uses.get(s0);
    if (use && depth < 6 && !(use.segs.length === 1 && use.segs[0] === s0)) return [...this.absolute(rs, use.cur, use.segs, depth + 1, globs), ...rest];
    if (globs && depth < 6) {
      for (const g of rs.globs) {
        const base = this.canonical(this.absolute(rs, g.cur, g.segs, depth + 1, false), depth + 1);
        if (this.reaches([...base, s0], depth + 1)) return [...base, ...segs];
      }
    }
    if (this.crates.has(s0) || rest.length) return segs;
    return [...cur, ...segs];
  }

  private defined(p: string[]): boolean {
    const k = key(p);
    return this.modules.has(k) || this.fnsByPath.has(k) || this.types.has(k) || this.consts.has(k);
  }

  private reaches(p: string[], depth: number): boolean {
    return this.defined(this.canonical(p, depth));
  }

  /** Follow `pub use` re-exports until the path names a definition. */
  private canonical(p: string[], depth = 0): string[] {
    if (depth > 6 || this.defined(p)) return p;
    for (let i = p.length - 1; i >= 1; i--) {
      const mod = p.slice(0, i);
      const files = this.modules.get(key(mod));
      if (!files) continue;
      for (const rs of files) {
        if (rs.mods.length > mod.length) continue;
        const use = rs.uses.get(p[i]);
        if (use && key(use.cur) === key(mod)) {
          const t = [...this.absolute(rs, use.cur, use.segs, depth + 1), ...p.slice(i + 1)];
          if (key(t) !== key(p)) return this.canonical(t, depth + 1);
        }
        for (const g of rs.globs) {
          if (key(g.cur) !== key(mod)) continue;
          const t = this.canonical([...this.absolute(rs, g.cur, g.segs, depth + 1, false), ...p.slice(i)], depth + 1);
          if (this.defined(t)) return t;
        }
      }
      // `Type::CONST` / `Type::method` of a type that is itself defined here
      break;
    }
    return p;
  }

  /** Functions a path names. A path that cannot be followed still counts when one function has that name and qualifier. */
  functions(rs: RsFile, node: SyntaxNode, segs: string[]): RsFn[] {
    const abs = this.resolve(rs, node, segs);
    const hit = this.fnsByPath.get(key(abs));
    if (hit) return hit;
    if (segs.length < 2) return [];
    const q = segs[segs.length - 2];
    const near = (this.fnsByName.get(segs[segs.length - 1]) ?? []).filter((f) => f.rs.mods[0] === rs.mods[0] && f.path.split("::").slice(-2)[0] === q);
    return near.length === 1 ? near : [];
  }

  table(path: string[]): RsTable | undefined {
    return this.tables.get(key(path));
  }

  hasTables(orm: RsTable["orm"]): boolean {
    for (const t of this.tables.values()) if (t.orm === orm) return true;
    return false;
  }

  /** Right side of `type X = ..`. */
  alias(rs: RsFile, node: SyntaxNode, segs: string[]): { rs: RsFile; node: SyntaxNode } | undefined {
    return this.aliases.size ? this.aliases.get(key(this.resolve(rs, node, segs))) : undefined;
  }

  /** Value of a constant named by a path (another module's, or an associated one). */
  constant(rs: RsFile, node: SyntaxNode, segs: string[]): { rs: RsFile; node: SyntaxNode } | undefined {
    return this.consts.get(key(this.resolve(rs, node, segs)));
  }
}

/** Type name of the `impl` block around a node. */
export function implType(n: SyntaxNode): string | undefined {
  for (let p = n.parent; p; p = p.parent) {
    if (p.type === "impl_item") return p.childForFieldName("type")?.text.replace(/<[\s\S]*$/, "").split("::").pop();
    if (p.type === "mod_item") return undefined;
  }
  return undefined;
}

function modulePath(abs: string, manifests: Map<string, string>): Pick<RsFile, "mods" | "rootLen" | "test"> {
  let dir = dirname(abs);
  while (!manifests.has(dir) && dirname(dir) !== dir) dir = dirname(dir);
  const known = manifests.get(dir);
  const parts = abs.split(sep);
  const at = known !== undefined ? dir.split(sep).length : Math.max(parts.lastIndexOf("src"), 1);
  const crate = known ?? crateName(parts[at - 1] || "crate");
  const rest = parts.slice(at);
  const stem = rest[rest.length - 1].replace(/\.rs$/, "");
  const inSrc = rest[0] === "src";
  const own = !inSrc || rest[1] === "bin"; // a crate of its own
  const inner = rest.slice(inSrc ? 1 : 0, -1);
  if (own) return { mods: [crate, `#${[...inner, stem].join("/")}`], rootLen: 2, test: TEST_DIRS.has(rest[0]) };
  const root = !inner.length && (stem === "main" || stem === "lib");
  return { mods: [crate, ...inner, ...(root || stem === "mod" ? [] : [stem])], rootLen: 1, test: false };
}

// ------------------------------------------------------------------ synthetic arguments

/** ArgView over a computed value; `note` makes it inferred, `problem` unresolvable. */
export class ValueView implements ArgView {
  constructor(
    readonly text: string,
    private readonly note?: string,
    private readonly problem?: string,
  ) {}
  get bareText(): string {
    return this.text;
  }
  isStringLike(): boolean {
    return true;
  }
  resolveString(): Resolved {
    return { text: this.problem ? "${param}" : this.text, notes: this.note ? [this.note] : [], problems: this.problem ? [this.problem] : [], evidence: [] };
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

// ------------------------------------------------------------------ resolution hooks

const IDENTITY = new Set(["unwrap", "expect", "to_string", "to_owned", "clone", "into", "as_str", "as_ref", "borrow", "unwrap_or_default", "as_deref", "trim", "to_lowercase"]);
const FALLBACK = new Set(["unwrap_or", "unwrap_or_else", "or", "or_else"]);

function mergeInto(out: Resolved, r: Resolved) {
  out.text += r.text;
  out.notes.push(...r.notes);
  out.problems.push(...r.problems);
  out.evidence!.push(...(r.evidence ?? []));
}

export const hooks: SitterHooks = {
  resolve(f, node, depth) {
    const n = f.unwrap(node);
    if (depth > 6) return undefined;
    const known = resolveVariable(f, n, depth);
    if (known) return known;
    // a local of another function is not this one, neither is a field of that name
    if ((n.type === "identifier" || n.type === "field_expression") && /(?:^|\.)[a-z_]\w*$/.test(n.text)) return unknownName(n.type === "identifier" ? n.text : "param", n.text);
    if (n.type === "identifier" || n.type === "scoped_identifier") return crossModuleConst(f, n, depth);
    if (n.type === "macro_invocation") {
      const name = macroName(n)?.text.split("::").pop() ?? "";
      const { args, kwargs } = macroArgs(f, n);
      if (name === "format" || name === "format_args") {
        const fmt = args[0] ? f.stringLiteral(args[0]) : undefined;
        if (fmt === undefined) return undefined;
        return rustFormat(f, n, fmt, args.slice(1), kwargs, depth);
      }
      if (name === "concat") {
        const out = emptyResolved();
        for (const a of args) mergeInto(out, f.resolve(a, depth + 1));
        return out;
      }
      return undefined;
    }
    if (n.type === "closure_expression") {
      const body = n.childForFieldName("body");
      return body ? f.resolve(body, depth + 1) : undefined;
    }
    if (n.type === "block" && named(n).length === 1) return f.resolve(named(n)[0], depth + 1);
    if (n.type !== "call_expression") return undefined;
    const fn = n.childForFieldName("function");
    const args = named(n.childForFieldName("arguments"));
    if (fn?.type === "field_expression") {
      const m = fn.childForFieldName("field")?.text ?? "";
      const recv = fn.childForFieldName("value");
      if (!recv) return undefined;
      if (IDENTITY.has(m)) return f.resolve(recv, depth + 1);
      if (FALLBACK.has(m) && args[0]) {
        const r = f.resolve(recv, depth + 1);
        if (r.problems.length === 0) return r;
        const d = f.resolve(args[0], depth + 1);
        if (d.problems.length === 0) {
          d.notes.push("fallback default used");
          return d;
        }
        return r;
      }
      return undefined;
    }
    if (fn && /^(?:String::from|String::from_str|ShortString::from|str::to_string|Url::parse|Uri::from_static|Cow::from)$/.test(fn.text) && args.length === 1) return f.resolve(args[0], depth + 1);
    return undefined;
  },
};

const unknownName = (slot: string, name: string): Resolved => ({ text: "${" + slot + "}", notes: [], problems: [`${name.slice(0, 60)} is not a resolvable const`], evidence: [] });

/** `paths::USERS`, `Self::TOPIC`, or a constant brought in with `use`; same-file names keep the generic rules. */
function crossModuleConst(f: SitterFile, n: SyntaxNode, depth: number): Resolved | undefined {
  const segs = n.text.split("::").map((s) => s.trim());
  if (depth > 6 || !/^[A-Z][A-Z0-9_]*$/.test(segs[segs.length - 1])) return undefined;
  if (segs.length === 1 && f.constNode(segs[0])) return undefined;
  const project = RustProject.of(f.ctx);
  const rs = project.files.get(f.abs);
  const c = rs && project.constant(rs, n, segs);
  if (!c) return undefined;
  const r = c.rs.file.resolve(c.node, depth + 1);
  return { ...r, notes: [`const ${n.text.slice(0, 60)}`, ...r.notes] };
}

/** Rust `format!` semantics: `{}` / `{0}` / `{name}` (named arg or captured identifier) with any `:spec`; `{{`/`}}` escapes. */
function rustFormat(f: SitterFile, at: SyntaxNode, fmt: string, args: SyntaxNode[], kwargs: [string, SyntaxNode][], depth: number): Resolved {
  const out = emptyResolved();
  const s = fmt.replace(/\{\{/g, "\u0001").replace(/\}\}/g, "\u0002");
  let auto = 0;
  let last = 0;
  const re = /\{([^{}:]*)(?::[^{}]*)?\}/g;
  for (let m: RegExpExecArray | null; (m = re.exec(s)); ) {
    out.text += s.slice(last, m.index).replace(/\u0001/g, "{").replace(/\u0002/g, "}");
    last = m.index + m[0].length;
    const key = m[1].trim();
    let a: SyntaxNode | undefined;
    if (key === "") a = args[auto++];
    else if (/^\d+$/.test(key)) a = args[Number(key)];
    else a = kwargs.find(([k]) => k === key)?.[1];
    if (a) {
      mergeInto(out, f.resolve(a, depth + 1));
      continue;
    }
    if (key && /^[A-Za-z_]\w*$/.test(key)) {
      // inline captured identifier (Rust 2021): a variable, else a same-file constant
      const known = resolveVariable(f, at, depth, key);
      if (known) {
        mergeInto(out, known);
        continue;
      }
      const init = /^[A-Z]/.test(key) ? f.constNode(key) : undefined;
      if (init) {
        const r = f.resolve(init, depth + 1);
        r.notes.unshift(`const ${key}`);
        mergeInto(out, r);
        continue;
      }
      out.text += "${" + key + "}";
      out.problems.push(`identifier ${key} is not a resolvable const`);
      continue;
    }
    out.text += "${param}";
    out.problems.push("missing format argument");
  }
  out.text += s.slice(last).replace(/\u0001/g, "{").replace(/\u0002/g, "}");
  return out;
}