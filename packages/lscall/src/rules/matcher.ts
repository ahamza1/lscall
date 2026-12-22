import { canonicalSqlName, canonicalizeId, edgeId } from "../core/canonical.js";
import type { CallEdge, CallNode, Confidence, SourceLocation } from "../core/types.js";
import { CONFIDENCE_RANK } from "../core/types.js";
import type { ArgView, LangBindingFact, LangCallFact, LangImportFact, MatchFileFacts } from "../extractors/languages/types.js";
import { serviceNode } from "../extractors/ts-shared.js";
import type { ExtractContext, ExtractResult, Unresolved } from "../extractors/types.js";
import { parseCaptureExpr, templatePlaceholders, type CaptureExpr, type MatchCondition, type RuleDefinition, type RulePack } from "./schema.js";

/**
 * Rule matcher (M2; Phase 3 M1: language-neutral): evaluates validated rule packs against
 * MatchFileFacts — TS facts adapted by tsMatchFiles() (src/extractors/ts-facts.ts) and tree-sitter
 * language facts — through the ArgView abstraction, implementing the semantics documented in
 * rules/schema.ts. A pack applies to a file iff the file's language is in the pack's `languages`
 * (default ["ts"]). Deterministic: files in the given order, facts in document order, packs/rules in
 * the given (sorted) order.
 *
 * Details not pinned down by the schema doc:
 * - `argLiteral` without `pattern`: the argument must exist and be string-like (not an object/array
 *   literal, function, `new`, number, boolean); an unresolvable string still matches (its captures go
 *   `<dynamic>`). With `pattern` the pattern must match the resolved text with each `${...}`
 *   placeholder replaced by an inert character (so `"SELECT * FROM " + table` matches `^SELECT` and
 *   the table capture goes `<dynamic>`; a wholly dynamic argument never matches).
 * - A capture whose resolved text still contains a `${...}` placeholder *after transforms* is
 *   unresolvable. So `sqlTable` over `SELECT * FROM users WHERE id = ${id}` resolves to `users`.
 * - An inferred edge whose captures came through a const, env or config value lists those notes as `ambiguityReason`.
 * - `label` placeholders that are absent render the label as the node id.
 * - Node `locations` hold the match location; the service node is created via serviceNode().
 * - Chains (round 4): the calls of one chain are the call facts of a file sharing root and start
 *   location; `argN@seg` / `outermost` are evaluated over that group (see schema.ts).
 * - Model classes (round 4): `class` / `classProp:<name>` read the optional `className` / `classProps`
 *   of the call's binding; absent when the binding is not a model class. Calls on a model-class
 *   binding (`className` set) only match rules that declare `constructor`, so generic
 *   `importPrefix`-only rules keep their pre-round-4 behaviour.
 */

const DYNAMIC = "<dynamic>";
const has = (o: object, k: string) => Object.prototype.hasOwnProperty.call(o, k);
const asList = (v: string | string[] | undefined): string[] | undefined => (v === undefined ? undefined : Array.isArray(v) ? v : [v]);

export function moduleMatches(module: string, prefixes: string[]): boolean {
  return prefixes.some((p) => {
    if (module === p || module.startsWith(p + "/")) return true;
    if (p.endsWith("*")) return module.startsWith(p.slice(0, -1));
    if (p.endsWith("/")) return module.startsWith(p);
    return false;
  });
}

/** Glob match of a dot-separated callPattern against calleePath. */
export function callPatternMatches(pattern: string, path: string[]): boolean {
  const segs = pattern === "" ? [] : pattern.split(".");
  const rec = (i: number, j: number): boolean => {
    if (i === segs.length) return j === path.length;
    const s = segs[i];
    if (s === "**") {
      for (let k = j; k <= path.length; k++) if (rec(i + 1, k)) return true;
      return false;
    }
    if (j >= path.length) return false;
    if (s !== "*" && !s.split("|").includes(path[j])) return false;
    return rec(i + 1, j + 1);
  };
  return rec(0, 0);
}

// ------------------------------------------------------------------ captures

type CaptureValue =
  | { state: "absent" }
  | { state: "dynamic"; reason: string }
  | { state: "ok"; text: string; notes: string[]; evidence: string[] };

interface MatchSite {
  args: ArgView[];
  ctorArgs: ArgView[];
  kwargs?: Record<string, ArgView>;
  calleePath: string[];
  module: string;
  ctorName?: string;
  /** Round 4: the matched call and the other calls of its chain (same root + start location). */
  call?: LangCallFact;
  chain?: LangCallFact[];
  binding?: LangBindingFact;
}

/** One SQL name part: quoted, or a bare word that may embed `${...}` placeholders. Lengths are bounded to stay linear on text with unclosed brackets. */
const SQL_PART = String.raw`(?:\[[^\][]{1,200}\]|"[^"]+"|${"`"}[^${"`"}]+${"`"}|(?:\$\{[^}]{0,1000}\}|(?!\$\{)[\w$#@])+)`;
const SQL_NAME = String.raw`${SQL_PART}(?:\s*\.\s*(?:\.\s*)?${SQL_PART})*`;
const SQL_TOKEN_RE = new RegExp(String.raw`${SQL_NAME}|[(),;]`, "g");
// T-SQL batches start with settings: `SET NOCOUNT ON; DECLARE @r int EXEC p`. Consumed one by one (sticky), so that
// a batch that calls no procedure is rejected in linear time.
const SQL_SETTING_RE = /\s*(?:SET\s+(?:NOCOUNT|XACT_ABORT)\s+(?:ON|OFF)\b|(?:SET|DECLARE|USE)\b(?:(?!\bEXEC(?:UTE)?\s)[^;])*(?:;|(?=\bEXEC(?:UTE)?\s))|BEGIN(?:\s+(?:TRY|TRAN(?:SACTION)?)\b|(?=\s+(?:EXEC|EXECUTE|SET|DECLARE)\s))|;)/iy;
const SQL_PROC_RE = new RegExp(String.raw`\s*(?:\{\s*(?:\?\s*=\s*)?call|call|exec(?:ute)?(?:\s+@\w+\s*=)?)\s+(?!(?:immediate|as|sp_executesql)\b)(${SQL_NAME})`, "iy");
// Oracle anonymous block `begin pkg.p(?); end;` / `begin ? := pkg.f(?); end;` (the `(` or `;` rules out BEGIN TRANSACTION)
const ORACLE_BLOCK_RE = new RegExp(String.raw`\s*begin\s+(?:[?:]\w*\s*:=\s*)?(?!(?:tran|transaction|work)\b)(${SQL_NAME})\s*(?:\(|;\s*end\b)`, "iy");

/** SQL without comments and string contents; quoted identifiers and `${...}` are kept. An open string runs to the end. */
function sqlCode(sql: string): string {
  return sql.replace(/(?:--|#(?=\s))[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|'(?:[^'\\]|\\[\s\S]?|'')*(?:'|$)|"[^"]*"|`[^`]*`|\[[^\][]{0,200}\]|\$\{[^}]{0,1000}\}/g, (t) =>
    t[0] === "'" ? "''" : t[0] === "-" || t[0] === "/" || t[0] === "#" ? " " : t,
  );
}

/** Functions whose argument syntax contains FROM: `extract(year FROM x)`. */
const FROM_FUNCTIONS = new Set(["extract", "trim", "substring", "overlay"]);
/** Words after FROM / JOIN / UPDATE / INTO that are syntax, not a table. */
const NOT_A_TABLE = new Set(["select", "lateral", "unnest", "dual", "stdin", "stdout", "values", "table", "set", "where", "on"]);
/** `FROM t (NOLOCK)`: the only parenthesis after FROM that does not make the name a function. */
const TABLE_HINTS = new Set(["nolock", "readpast", "updlock", "rowlock", "holdlock", "index"]);

/**
 * First table of a SQL string, canonical (see canonicalSqlName). A `${...}` table stays a placeholder => unresolvable.
 * One pass over the tokens. Not tables: CTEs (inside its own body a CTE's name still means the real table), table
 * functions, T-SQL `#temp` tables and `@table` variables, and the target of `SELECT ... INTO`.
 */
export function sqlTable(sql: string): string | undefined {
  const toks = [...sqlCode(sql).matchAll(SQL_TOKEN_RE)].map((m) => m[0]);
  const word = (i: number) => toks[i]?.toLowerCase() ?? "";
  const ctes = new Set<string>();
  let withClause = false;
  let recursive = false;
  /** Per open parenthesis: the word before it, the last statement verb inside, and the CTE it is the body of. */
  const open: { before: string; at: number; verb: string; cte?: string }[] = [{ before: "", at: -1, verb: "" }];
  /** Index of the `(` matching the last `)`. */
  let lastOpen = -1;

  /** The table named at token `i`, after optional modifiers. */
  const target = (i: number, reads: boolean): string | undefined => {
    if (word(i) === "if") while (/^(?:if|not|exists)$/.test(word(i))) i++;
    if (word(i) === "table" && toks[i + 1] !== "(") i++;
    if (word(i) === "top" && (toks[i + 1] === "(" || /^\d+$/.test(word(i + 1)))) i += toks[i + 1] === "(" ? 4 : 2;
    if (word(i) === "only" && i + 1 < toks.length && !/^[),;]$/.test(toks[i + 1])) i += toks[i + 1] === "(" ? 2 : 1;
    const t = toks[i];
    if (!t || /^[(),;#@]/.test(t) || NOT_A_TABLE.has(word(i)) || ctes.has(word(i))) return undefined;
    if (/^(?:final|new|old)$/.test(word(i)) && word(i + 1) === "table") return undefined; // DB2 FINAL TABLE (INSERT INTO t ..)
    if (reads && toks[i + 1] === "(" && !TABLE_HINTS.has(word(i + 2))) return undefined;
    return t;
  };

  for (let i = 0; i < toks.length; i++) {
    const w = word(i);
    const prev = word(i - 1);
    const scope = open[open.length - 1];
    let found: string | undefined;
    if (w === "(") {
      const level = { before: prev, at: i, verb: "", cte: undefined as string | undefined };
      if (withClause) {
        // `name [(columns)] AS [[NOT] MATERIALIZED] (`
        let k = i - 1;
        if (word(k) === "materialized") k -= word(k - 1) === "not" ? 2 : 1;
        if (word(k) === "as") {
          k = toks[k - 1] === ")" ? lastOpen - 1 : k - 1;
          if (/^(?:with|recursive|,)$/.test(word(k - 1))) level.cte = word(k);
        }
      }
      if (level.cte && recursive) ctes.add(level.cte);
      open.push(level);
    } else if (w === ")") {
      if (open.length > 1) open.pop();
      if (scope.cte) ctes.add(scope.cte);
      lastOpen = scope.at;
    } else if (w === ";") scope.verb = "";
    else if (w === "with" && (i === 0 || /^[(;]$/.test(prev))) {
      withClause = true;
      recursive = word(i + 1) === "recursive";
    } else if (/^(?:select|insert|merge|replace|load)$/.test(w)) scope.verb = w;
    else if (w === "copy" && !scope.verb && word(i + 1) !== "into") found = target(i + 1, false);
    else if (w === "from") found = prev === "distinct" || FROM_FUNCTIONS.has(scope.before) ? undefined : target(i + 1, true);
    else if (w === "join") found = target(i + 1, true);
    else if (w === "into") found = scope.verb === "select" ? undefined : target(i + 1, false);
    else if (w === "update") found = /^(?:for|on|do|key|then)$/.test(prev) ? undefined : target(i + 1, false);
    else if (w === "table" && toks[i + 1] !== "(") found = target(i + 1, false);
    if (found) return canonicalSqlName(found);
  }
  return undefined;
}

/** Procedure called by `{call p(?)}` / `{? = call p}` / `CALL p(...)` / `EXEC [@r =] p` / Oracle `begin p(?); end;`, canonical. */
export function sqlProc(sql: string): string | undefined {
  const code = sqlCode(sql);
  let at = 0;
  const next = (re: RegExp) => {
    re.lastIndex = at;
    return re.exec(code);
  };
  for (let m = next(SQL_SETTING_RE); m; m = next(SQL_SETTING_RE)) at += m[0].length;
  const m = next(SQL_PROC_RE) ?? next(ORACLE_BLOCK_RE);
  return m ? canonicalSqlName(m[1]) : undefined;
}

/** `OrderItem` / `orderItem` / `HTTPServer2` -> `order_item` / `order_item` / `http_server2` (no pluralisation). */
export function snakeCase(s: string): string {
  return s
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .replace(/[-\s]+/g, "_")
    .toLowerCase();
}

/** The call of `site.chain` that `argN@segment` (null = the root call) designates, if any. */
function chainCall(c: LangCallFact | undefined, chain: LangCallFact[] | undefined, segment: string | null): LangCallFact | undefined {
  if (!c) return undefined;
  const path = c.calleePath;
  let len: number;
  if (segment === null) len = 0;
  else {
    const i = path.lastIndexOf(segment);
    if (i < 0) return undefined;
    len = i + 1;
  }
  if (len === path.length) return c;
  return (chain ?? []).find((o) => o.calleePath.length === len && o.calleePath.every((seg, k) => seg === path[k]));
}

function applyTransforms(text: string, ex: CaptureExpr): string | undefined {
  let v: string | undefined = text;
  for (const t of ex.transforms) {
    if (v === undefined) return undefined;
    if (t === "lower") v = v.toLowerCase();
    else if (t === "upper") v = v.toUpperCase();
    else if (t === "lastSegment") v = v.slice(Math.max(v.lastIndexOf("/"), v.lastIndexOf(":")) + 1);
    else if (t === "sqlTable") v = sqlTable(v);
    else if (t === "sqlProc") v = sqlProc(v);
    else if (t === "snake") v = snakeCase(v);
    else if (t === "firstWord") v = v.trim().split(/\s+/)[0];
  }
  return v;
}

function dynamicReason(name: string, expr: ArgView, problems: string[]): string {
  const envs = new Set<string>();
  const direct = expr.envName();
  if (direct) envs.add(direct);
  for (const p of problems) for (const m of p.matchAll(/process\.env\.([A-Za-z_]\w*)/g)) envs.add(m[1]);
  if (envs.size) return [...envs].sort().map((e) => `unresolved env var: ${e}`).join("; ");
  const uniq = [...new Set(problems)];
  return `unresolved capture ${name} (${expr.text.slice(0, 60)})${uniq.length ? ": " + uniq.join("; ") : ""}`;
}

function evalCapture(ctx: ExtractContext, name: string, ex: CaptureExpr, site: MatchSite): CaptureValue {
  const s = ex.source;
  const literal = (text: string | undefined): CaptureValue => {
    if (text === undefined || text === "") return { state: "absent" };
    const v = applyTransforms(text, ex);
    return v === undefined || v === "" ? { state: "absent" } : { state: "ok", text: v, notes: [], evidence: [] };
  };
  if (s.kind === "module") return literal(site.module);
  if (s.kind === "constructor") return literal(site.ctorName);
  if (s.kind === "callee") return literal(site.calleePath[s.index]);
  if (s.kind === "class") return literal(site.binding?.className);

  let start: ArgView | undefined;
  if (s.kind === "kwarg") start = site.kwargs && has(site.kwargs, s.name) ? site.kwargs[s.name] : undefined;
  else if (s.kind === "classProp") {
    const cp = site.binding?.classProps;
    start = cp && has(cp, s.name) ? cp[s.name] : undefined;
  } else if (s.kind === "chainArg") start = chainCall(site.call, site.chain, s.segment)?.args[s.index];
  else if (s.kind === "argAfter") {
    const want = s.literal.toLowerCase();
    const i = site.args.findIndex((a) => a.isStringLike() && a.resolveString(ctx).text.toLowerCase() === want);
    start = i >= 0 ? site.args[i + 1] : undefined;
  } else start = (s.kind === "arg" ? site.args : site.ctorArgs)[s.index];
  if (!start) return { state: "absent" };
  let node: ArgView = start;
  const nw = node.asNew();
  if (nw) {
    if (!nw.args[0]) return { state: "absent" };
    node = nw.args[0];
  }
  for (const prop of ex.props) {
    const next: ArgView | undefined | "spread" | "opaque" = node.prop(prop);
    if (next === "opaque") return { state: "dynamic", reason: `unresolved capture ${name}: cannot read .${prop} of ${node.bareText.slice(0, 60)}` };
    // spread / computed members make absence uncertain
    if (next === "spread") return { state: "dynamic", reason: `unresolved capture ${name}: .${prop} may come from a spread` };
    if (!next) return { state: "absent" };
    node = next;
  }
  const r = node.resolveString(ctx);
  const text = r.text === "" && r.problems.length === 0 ? undefined : applyTransforms(r.text, ex);
  if (text === undefined || text === "") {
    return r.problems.length ? { state: "dynamic", reason: dynamicReason(name, node, r.problems) } : { state: "absent" };
  }
  if (text.includes("${")) return { state: "dynamic", reason: dynamicReason(name, node, r.problems) };
  return { state: "ok", text, notes: r.notes, evidence: r.evidence ?? [] };
}

// ------------------------------------------------------------------ templates

function render(tpl: string, values: Map<string, string>): string | undefined {
  const ph = templatePlaceholders(tpl);
  if (typeof ph === "string") return undefined;
  let out = tpl;
  for (const n of ph) {
    const v = values.get(n);
    if (v === undefined) return undefined;
    out = out.split(`{${n}}`).join(v);
  }
  return out;
}

const minConf = (a: Confidence, b: Confidence): Confidence => (CONFIDENCE_RANK[a] <= CONFIDENCE_RANK[b] ? a : b);

// ------------------------------------------------------------------ compiled rules

interface CompiledRule {
  key: string; // pack/id
  languages: Set<string>;
  rule: RuleDefinition;
  on: "call" | "new" | "import";
  prefixes: string[];
  ctor?: string[];
  notCtor?: string[];
  callPatterns?: string[];
  notCallPatterns?: string[];
  outermost: boolean;
  argNew?: { index: number; names: string[] };
  argLiteral?: { index: number; re?: RegExp; at?: string | null };
  /** placeholder/capture name -> parsed expression (named captures + inline expressions). */
  captures: Map<string, CaptureExpr>;
}

function compile(pack: RulePack, rule: RuleDefinition): CompiledRule {
  const m: MatchCondition = rule.match;
  const captures = new Map<string, CaptureExpr>();
  const cap = rule.capture ?? {};
  for (const k of Object.keys(cap).sort()) {
    if (!has(cap, k)) continue;
    const p = parseCaptureExpr(cap[k]);
    if (typeof p !== "string") captures.set(k, p);
  }
  const t = rule.target;
  for (const tpl of [t.idTemplate, t.fallbackIdTemplate, t.label, t.service]) {
    if (tpl === undefined) continue;
    const ph = templatePlaceholders(tpl);
    if (typeof ph === "string") continue;
    for (const n of ph) {
      if (captures.has(n)) continue;
      const p = parseCaptureExpr(n);
      if (typeof p !== "string") captures.set(n, p);
    }
  }
  const argNew = has(m, "argNew") && m.argNew ? { index: m.argNew.index, names: asList(m.argNew.name)! } : undefined;
  const argLiteral =
    has(m, "argLiteral") && m.argLiteral
      ? {
          index: m.argLiteral.index,
          re: m.argLiteral.pattern !== undefined ? new RegExp(m.argLiteral.pattern) : undefined,
          ...(m.argLiteral.at !== undefined ? { at: m.argLiteral.at === "()" ? null : m.argLiteral.at } : {}),
        }
      : undefined;
  return {
    key: `${pack.pack}/${rule.id}`,
    languages: new Set(pack.languages ?? ["ts"]),
    rule,
    on: m.on ?? "call",
    prefixes: asList(m.importPrefix)!,
    ctor: has(m, "constructor") ? asList(m.constructor as string | string[]) : undefined,
    notCtor: has(m, "notConstructor") ? asList(m.notConstructor) : undefined,
    callPatterns: has(m, "callPattern") ? asList(m.callPattern) : undefined,
    notCallPatterns: has(m, "notCallPattern") ? asList(m.notCallPattern) : undefined,
    outermost: has(m, "outermost") && m.outermost === true,
    argNew,
    argLiteral,
    captures,
  };
}

// ------------------------------------------------------------------ matching

export function matchRules(ctx: ExtractContext, facts: { files: MatchFileFacts[] }, packs: RulePack[]): ExtractResult {
  const nodes: CallNode[] = [];
  const edges: CallEdge[] = [];
  const unresolved: Unresolved[] = [];
  const rules = packs.flatMap((p) => p.rules.map((r) => compile(p, r)));
  const seen = new Set<string>();

  const conditionsHold = (cr: CompiledRule, args: ArgView[], site?: Pick<MatchSite, "call" | "chain">): boolean => {
    if (cr.argNew) {
      const a = args[cr.argNew.index];
      const nw = a ? a.asNew() : undefined;
      if (!nw) return false;
      if (!cr.argNew.names.includes(nw.name)) return false;
    }
    if (cr.argLiteral) {
      const at = cr.argLiteral.at;
      const a = at === undefined ? args[cr.argLiteral.index] : chainCall(site?.call, site?.chain, at)?.args[cr.argLiteral.index];
      if (!a || !a.isStringLike()) return false;
      if (cr.argLiteral.re) {
        // the pattern must match the literal part: placeholders become an inert char, so a query whose
        // table/where part is dynamic still matches `^SELECT` and its captures go `<dynamic>`
        const r = a.resolveString(ctx);
        if (!cr.argLiteral.re.test(r.text.replace(/\$\{[^}]*\}/g, "\u0000"))) return false;
      }
    }
    return true;
  };

  const emit = (cr: CompiledRule, ff: MatchFileFacts, loc: SourceLocation, site: MatchSite) => {
    const dedupe = `${cr.key}\u0000${ff.rel}\u0000${loc.line}\u0000${loc.column}`;
    if (seen.has(dedupe)) return;
    const rule = cr.rule;
    const values = new Map<string, string>();
    const reasons: string[] = [];
    const notes: string[] = [];
    let conf: Confidence = rule.confidence;
    const evidence = new Set<string>();
    for (const [name, ex] of cr.captures) {
      const v = evalCapture(ctx, name, ex, site);
      if (v.state === "absent") continue;
      if (v.state === "dynamic") {
        values.set(name, DYNAMIC);
        reasons.push(v.reason);
        conf = "dynamic";
      } else {
        values.set(name, v.text);
        if (v.notes.length) conf = minConf(conf, "inferred");
        notes.push(...v.notes);
        v.evidence.forEach((e) => evidence.add(e));
      }
    }
    let id = render(rule.target.idTemplate, values);
    if (id === undefined && rule.target.fallbackIdTemplate !== undefined) id = render(rule.target.fallbackIdTemplate, values);
    if (id === undefined) return; // required capture absent and no usable fallback
    id = canonicalizeId(id);
    seen.add(dedupe);
    const label = (rule.target.label !== undefined ? render(rule.target.label, values) : undefined) ?? id;
    const service = (rule.target.service !== undefined ? render(rule.target.service, values) : undefined) ?? id.split(":")[1] ?? id;
    const reason = reasons.length ? [...new Set(reasons)].join("; ") : undefined;
    if (reason) unresolved.push({ file: ff.rel, line: loc.line, reason });

    nodes.push({ id, kind: rule.nodeKind, label, service, confidence: conf, locations: [loc], layer: rule.layer, meta: { rule: cr.key } });
    nodes.push(serviceNode(ff.service, loc));
    const svc = `service:${ff.service}`;
    const [source, target] = rule.direction === "incoming" ? [id, svc] : [svc, id];
    const edge: CallEdge = { id: edgeId(source, rule.edgeKind, target), source, target, kind: rule.edgeKind, confidence: conf, locations: [loc], layer: rule.layer, rule: cr.key };
    // inferred through a const / env / config value: say which, like the framework extractors do
    if (reason) edge.ambiguityReason = reason;
    else if (conf === "inferred" && notes.length) edge.ambiguityReason = [...new Set(notes)].join("; ");
    if (evidence.size) edge.resolvedFrom = [...evidence].sort();
    edges.push(edge);
  };

  for (const ff of facts.files) {
    const byOn = { call: [] as CompiledRule[], new: [] as CompiledRule[], import: [] as CompiledRule[] };
    for (const cr of rules) if (cr.languages.has(ff.language)) byOn[cr.on].push(cr);
    if (byOn.import.length) {
      const firstPerModule = new Map<string, LangImportFact>();
      for (const imp of ff.imports) {
        if (!firstPerModule.has(imp.module)) firstPerModule.set(imp.module, imp);
        // Python: `from google.cloud import secretmanager_v1` imports the SUBMODULE google.cloud.secretmanager_v1.
        if (ff.language === "py" && imp.kind === "named" && imp.importedName && imp.importedName !== "*") {
          const sub = imp.module + "." + imp.importedName;
          if (!firstPerModule.has(sub)) firstPerModule.set(sub, imp);
        }
      }
      for (const [mod, imp] of firstPerModule) {
        for (const cr of byOn.import) {
          if (!moduleMatches(mod, cr.prefixes)) continue;
          emit(cr, ff, imp.loc, { args: [], ctorArgs: [], calleePath: [], module: mod });
        }
      }
    }
    if (byOn.new.length) {
      for (const c of ff.creations) {
        for (const cr of byOn.new) {
          if (!moduleMatches(c.module, cr.prefixes)) continue;
          if (cr.ctor && !cr.ctor.some((n) => n === c.ctorName || n === c.importedName)) continue;
          if (cr.notCtor && cr.notCtor.some((n) => n === c.ctorName || n === c.importedName)) continue;
          if (!conditionsHold(cr, c.args)) continue;
          emit(cr, ff, c.loc, { args: c.args, ctorArgs: c.args, kwargs: c.kwargs, calleePath: [], module: c.module, ctorName: c.ctorName });
        }
      }
    }
    if (byOn.call.length) {
      // chain groups: calls of one chain share root + start location (see schema.ts "Chain arguments")
      const groups = new Map<string, LangCallFact[]>();
      for (const c of ff.calls) {
        const k = `${c.loc.line}:${c.loc.column}:${c.root}`;
        const g = groups.get(k);
        if (g) g.push(c);
        else groups.set(k, [c]);
      }
      const chainOf = (c: LangCallFact) => groups.get(`${c.loc.line}:${c.loc.column}:${c.root}`) ?? [c];
      const isOutermost = (c: LangCallFact) =>
        !chainOf(c).some((o) => o !== c && o.calleePath.length > c.calleePath.length && c.calleePath.every((seg, k) => seg === o.calleePath[k]));
      for (const c of ff.calls) {
        for (const cr of byOn.call) {
          const b = c.binding;
          if (!moduleMatches(b.module, cr.prefixes)) continue;
          if (cr.ctor && (b.ctorName === undefined || !cr.ctor.includes(b.ctorName))) continue;
          if (b.className !== undefined && !cr.ctor) continue; // model-class calls need an explicit constructor
          if (cr.notCtor && b.ctorName !== undefined && cr.notCtor.includes(b.ctorName)) continue;
          if (cr.callPatterns && !cr.callPatterns.some((p) => callPatternMatches(p, c.calleePath))) continue;
          if (cr.notCallPatterns && cr.notCallPatterns.some((p) => callPatternMatches(p, c.calleePath))) continue;
          if (cr.outermost && !isOutermost(c)) continue;
          if (!conditionsHold(cr, c.args, { call: c, chain: chainOf(c) })) continue;
          emit(cr, ff, c.loc, { args: c.args, ctorArgs: b.ctorArgs, kwargs: c.kwargs, calleePath: c.calleePath, module: b.module, ctorName: b.ctorName, call: c, chain: chainOf(c), binding: b });
        }
      }
    }
  }
  return { nodes, edges, filesScanned: facts.files.length, unresolved };
}
