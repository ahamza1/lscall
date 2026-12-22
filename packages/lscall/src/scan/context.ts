import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync, type Stats } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import type { ExtractContext } from "../extractors/types.js";

const SKIP_DIRS = new Set(["node_modules", "dist", "build", ".git", ".lscall", "coverage", ".next", ".turbo", "target", ".venv", "site-packages", "__pycache__", ".tox", ".gradle", ".terraform"]);

/**
 * Regular files under `dir`, sorted walk. Symlinks are followed, except dangling ones and links back to a directory
 * being walked (`parents`, real paths). Unreadable entries and Python virtual environments are skipped.
 */
function walk(dir: string, out: string[], parents: ReadonlySet<string> = new Set()) {
  let names: string[];
  let real: string;
  try {
    names = readdirSync(dir).sort();
    real = realpathSync(dir);
  } catch {
    return;
  }
  if (parents.has(real) || names.includes("pyvenv.cfg")) return;
  const chain = new Set(parents).add(real);
  for (const name of names) {
    if (SKIP_DIRS.has(name)) continue;
    const p = join(dir, name);
    let st: Stats;
    try {
      st = statSync(p);
    } catch {
      continue; // dangling or self-referencing symlink, no permission
    }
    if (st.isDirectory()) walk(p, out, chain);
    else if (st.isFile()) out.push(p);
  }
}

/** Folder names that never name a service (a service root called `src` takes its parent's name). */
const GENERIC_DIRS = new Set(["src", "source", "app", "apps", "lib", "libs", "pkg", "cmd", "internal", "main", "code", "server", "services", "packages", "tests", "test"]);
/** Files that mark a service root without naming it. */
const ROOT_MARKERS = ["Dockerfile", "requirements.txt", "setup.py", "setup.cfg", "Pipfile", "build.gradle", "build.gradle.kts", "Cargo.toml", "Gemfile", "composer.json"];

export type ServiceNaming = "dir" | "manifest";

export interface ContextOptions {
  /**
   * How services are named. "dir" (default): after the service root directory, i.e. the nearest
   * folder holding a manifest or a ROOT_MARKERS file (generic names like `src` defer to the parent;
   * a root at the scan root uses its manifest name). "manifest": the manifest's declared name
   * (package.json name, go.mod module, pom artifactId, ...), the Phase 3 behaviour.
   */
  serviceNaming?: ServiceNaming;
}

export function createContext(paths: string[], cwd = process.cwd(), opts: ContextOptions = {}): ExtractContext {
  const roots = (paths.length ? paths : ["."]).map((p) => resolve(cwd, p));
  const set = new Set<string>();
  for (const r of roots) {
    const st = statSync(r);
    if (st.isDirectory()) {
      const acc: string[] = [];
      walk(r, acc);
      acc.forEach((f) => set.add(f));
    } else set.add(r);
  }
  const files = [...set].sort();
  const pkgNameCache = new Map<string, string | null>();

  const rootOf = (f: string) => roots.filter((r) => f === r || f.startsWith(r + sep)).sort((a, b) => b.length - a.length)[0] ?? roots[0];
  const relPath = (f: string) => relative(rootOf(f), f).split(sep).join("/") || basename(f);

  /**
   * Service name declared by a manifest in `dir`, in precedence order: package.json `name` (scope
   * stripped), pyproject.toml `[project]`/`[tool.poetry]` name, go.mod `module` (last path segment,
   * major-version suffix skipped), Cargo.toml `[package]` name, pom.xml top-level `<artifactId>`, settings.gradle(.kts)
   * `rootProject.name`, `*.csproj` basename (first in sorted order).
   */
  function manifestName(dir: string): string | null {
    const read = (f: string): string | null => {
      const p = join(dir, f);
      if (!existsSync(p)) return null;
      try {
        return readFileSync(p, "utf8");
      } catch {
        return null;
      }
    };
    const pj = read("package.json");
    if (pj !== null) {
      try {
        const n = JSON.parse(pj).name;
        if (typeof n === "string" && n) return n.replace(/^@[^/]+\//, "");
      } catch { /* ignore malformed package.json */ }
    }
    const py = read("pyproject.toml");
    if (py !== null) {
      const n = tomlSectionName(py, "project") ?? tomlSectionName(py, "tool.poetry");
      if (n) return n;
    }
    const gm = read("go.mod");
    if (gm !== null) {
      const m = /^\s*module\s+("?)([^\s"]+)\1/m.exec(gm);
      if (m) {
        const segs = m[2].split("/").filter(Boolean);
        let last = segs[segs.length - 1];
        if (/^v\d+$/.test(last) && segs.length > 1) last = segs[segs.length - 2];
        if (last) return last;
      }
    }
    const cargo = read("Cargo.toml");
    if (cargo !== null) {
      const n = tomlSectionName(cargo, "package");
      if (n) return n;
    }
    const pom = read("pom.xml");
    if (pom !== null) {
      const a = pomArtifactId(pom);
      if (a) return a;
    }
    for (const f of ["settings.gradle", "settings.gradle.kts"]) {
      const g = read(f);
      const m = g !== null ? /rootProject\.name\s*=\s*["']([^"']+)["']/.exec(g) : null;
      if (m) return m[1];
    }
    let csproj: string | undefined;
    try {
      csproj = readdirSync(dir).filter((n) => /\.csproj$/i.test(n)).sort()[0];
    } catch { /* unreadable dir */ }
    if (csproj) return csproj.replace(/\.csproj$/i, "");
    return null;
  }

  const rootCache = new Map<string, string | null>();
  /** Nearest directory (from `dir` up to `stop`) holding a manifest or a root marker file. */
  function serviceRoot(dir: string, stop: string): string | null {
    if (rootCache.has(dir)) return rootCache.get(dir)!;
    let names: string[] = [];
    try {
      names = readdirSync(dir);
    } catch { /* unreadable dir */ }
    const marked = ROOT_MARKERS.some((m) => names.includes(m)) || manifestName(dir) !== null;
    const res = marked ? dir : dir !== stop && dirname(dir) !== dir ? serviceRoot(dirname(dir), stop) : null;
    rootCache.set(dir, res);
    return res;
  }
  /** First non-generic folder name from `dir` up to (excluding) `stop`. */
  function dirName(dir: string, stop: string): string | null {
    for (let d = dir; d !== stop && (d + sep).startsWith(stop + sep); d = dirname(d)) {
      if (!GENERIC_DIRS.has(basename(d).toLowerCase())) return basename(d);
    }
    return null;
  }

  function pkgName(dir: string, stop: string): string | null {
    if (pkgNameCache.has(dir)) return pkgNameCache.get(dir)!;
    let res: string | null = manifestName(dir);
    if (!res && dir !== stop && dirname(dir) !== dir) res = pkgName(dirname(dir), stop);
    pkgNameCache.set(dir, res);
    return res;
  }

  return {
    roots,
    repo: basename(roots[0]),
    files,
    relPath,
    serviceOf(f) {
      const root = rootOf(f);
      if (opts.serviceNaming === "manifest") {
        const named = pkgName(dirname(f), root);
        if (named) return named;
        const first = relative(root, f).split(sep)[0];
        return first && first !== basename(f) ? first : basename(root);
      }
      const sr = serviceRoot(dirname(f), root);
      if (sr && sr !== root) return dirName(sr, root) ?? manifestName(sr) ?? basename(root);
      if (sr === root) return manifestName(root) ?? basename(root); // single-service repo: checkout dir name is arbitrary
      const segs = relative(root, dirname(f)).split(sep).filter(Boolean);
      return segs.find((x) => !GENERIC_DIRS.has(x.toLowerCase())) ?? basename(root);
    },
    readText: (f) => readFileSync(f, "utf8"),
  };
}

export function gitCommitInfo(cwd: string): { sha?: string; time?: string } {
  try {
    const out = execFileSync("git", ["log", "-1", "--format=%H %cI"], { cwd, stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
    const [sha, time] = out.split(" ");
    return { sha, time };
  } catch {
    return {};
  }
}

/** `name = "x"` inside the `[section]` table of a TOML document (simple line-based parse). */
function tomlSectionName(toml: string, section: string): string | undefined {
  let inSection = false;
  for (const raw of toml.split(/\r?\n/)) {
    const line = raw.replace(/\s+#.*$/, "").trim();
    const h = /^\[([^\]]+)\]$/.exec(line);
    if (h) {
      inSection = h[1].trim() === section;
      continue;
    }
    if (!inSection) continue;
    const m = /^name\s*=\s*(["'])(.*?)\1/.exec(line);
    if (m && m[2]) return m[2];
  }
  return undefined;
}

/** The project's own `<artifactId>` (direct child of `<project>`, not the parent's / a dependency's). */
function pomArtifactId(xml: string): string | undefined {
  const s = xml.replace(/<!--[\s\S]*?-->/g, "").replace(/<\?[\s\S]*?\?>/g, "");
  const re = /<(\/?)([A-Za-z_][\w.:-]*)([^>]*?)(\/?)>/g;
  let depth = 0;
  for (let m: RegExpExecArray | null; (m = re.exec(s)); ) {
    const [, close, name, , selfClose] = m;
    if (close) {
      depth--;
      continue;
    }
    if (selfClose) continue;
    depth++;
    if (depth === 2 && name === "artifactId") {
      const end = s.indexOf("</artifactId>", re.lastIndex);
      const v = end >= 0 ? s.slice(re.lastIndex, end).trim() : "";
      return v || undefined;
    }
  }
  return undefined;
}
