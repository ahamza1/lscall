/**
 * Rule-pack schema (M1). The TYPES and SEMANTICS here are the shared contract between the engine
 * (loader/matcher) and the YAML packs under rules/. The validator lives in this file too.
 *
 * ```yaml
 * pack: cloud-telemetry
 * version: "1.0.0"
 * description: optional
 * languages: [ts]                    # optional (Phase 3); default [ts]
 * rules:
 *   - id: aws-s3-put
 *     layer: cloud
 *     nodeKind: cloud_resource
 *     edgeKind: writes_to
 *     confidence: exact
 *     match:
 *       importPrefix: "@aws-sdk/client-s3"
 *       constructor: S3Client          # binding must come from `new S3Client(...)`
 *       callPattern: send              # s3.send(...)
 *       argNew: { index: 0, name: [PutObjectCommand, CopyObjectCommand] }
 *     capture:
 *       bucket: "arg0.Bucket"
 *     target:
 *       idTemplate: "cloud:s3:{bucket}"
 *       fallbackIdTemplate: "cloud:s3"  # used when a capture is absent (not when unresolvable)
 *       label: "S3 {bucket}"
 * ```
 *
 * ## Language scoping (Phase 3)
 * Optional pack-level `languages`: list of `ts | py | go | java | kotlin | cs`. A pack applies only to
 * files of those languages; packs WITHOUT `languages` apply to `ts` only (Phase 2 compatible). Ids are
 * exact (list both `java` and `kotlin` for JVM packs). Non-TS facts come from the tree-sitter language
 * extractors (src/extractors/languages/), with the same shape: `importPrefix` matches the language's
 * module notion (Python dotted module, Go import path, Java/Kotlin package or FQCN, C# namespace).
 *
 * ## Facts the matcher sees (from src/extractors/ts-facts.ts; other languages: languages/index.ts)
 * - Imports: ES `import` (default / named / namespace) and `require()` (incl. destructuring).
 * - Bindings: a local identifier (or `this.x` class field) is *bound* to an import when it is
 *   (a) the imported name itself, (b) initialised with `new Imported(...)`, (c) initialised with
 *   `Imported(...)`, `Imported.factory(...)`, `ns.Imported(...)`, or `await` of those, or
 *   (d) initialised from another bound identifier's call (`const db = client.db("x")` -> db bound,
 *   inheriting the import, `constructor` and `ctorArgs` of `client`). A binding records:
 *   module, importedName ("default" | "*" | name), constructor (class/factory name used, if any),
 *   ctorArgs (the args of that `new`/factory call).
 * - Calls: every CallExpression / NewExpression whose callee chain is rooted at a bound identifier
 *   or directly at an import. `calleePath` is the chain AFTER the root, e.g.
 *   `stripe.paymentIntents.create()` -> ["paymentIntents","create"]; `s3.send()` -> ["send"];
 *   a direct call of the binding root (`openai()`) -> [].
 *
 * ## Match semantics (all present conditions must hold — AND)
 * - `on` (default "call"): "call" = a call on a bound root; "new" = the `new X(...)` /
 *   factory call that creates a binding (matched against the constructor name); "import" = one match
 *   per (file, module) import, located at the import declaration.
 * - `importPrefix`: string | string[]. A module matches prefix P iff module === P, or
 *   module starts with P + "/", or P ends with "/" or "*" and module starts with P minus the "*".
 *   Required on every rule.
 * - `constructor`: string | string[]. The binding's constructor/factory name (or the imported name for
 *   `on: new`) must equal one of these. For `on: new` with no `constructor`, any binding creation matches.
 * - `notConstructor`: string | string[] (round 4; on: call / new). The inverse of `constructor`: the
 *   rule does not match when the binding's constructor/factory name (or, for `on: new`, the
 *   constructor or imported name) equals one of these. A binding without a constructor passes.
 *   E.g. the generic `openai` rule excludes `AzureOpenAI` clients (same package, own rule).
 * - `callPattern`: string | string[] (only for on: call). Dot-separated glob over `calleePath`:
 *   `*` = exactly one segment, `**` = zero or more segments, literal segments match exactly, and a
 *   segment may use `a|b|c` alternation. Examples: "*.*" (stripe.paymentIntents.create),
 *   "send", "**" (any call incl. direct), "*.findMany|findFirst|create|update|delete".
 * - `argNew`: { index, name: string|string[] } — argument #index is `new <name>(...)`.
 * - `argLiteral`: { index, pattern? } — argument #index resolves (resolveString) to a string; if
 *   `pattern` (JS regex source) is given the resolved text must match it. Round 4: optional
 *   `at: <segment> | "()"` (on: call) tests that argument of the chain call designated like the
 *   `argN@<segment>` capture (see "Chain arguments") instead of the matched call's; no such call =>
 *   no match. E.g. `{ index: 0, at: "()" }` requires `knex("users")` and rejects `knex({ client })`.
 * - `notCallPattern`: string | string[] (only for on: call; additive, round 4). Same glob syntax as
 *   `callPattern`; the rule does NOT match when ANY of these globs matches `calleePath`. This is how a
 *   generic rule yields to specific ones (the matcher emits EVERY matching rule, there is no
 *   first-match precedence): e.g. the generic `db:redis` command rule excludes
 *   `publish|subscribe|xadd|...`, which the `queue:redis:<name>` rules handle. A glob such as
 *   `"**.insert|update.**"` excludes any chain that *contains* one of those segments.
 * - `outermost`: boolean (only for on: call; additive, round 4). `true` = only the outermost call of a
 *   call chain matches: `knex("users").where(...).select()` contains three call facts sharing one start
 *   location (`knex("users")`, `.where()`, `.select()`); only the last one is outermost. Lets a rule
 *   look at the WHOLE chain (with `notCallPattern`) instead of every intermediate call. `false`/absent =
 *   no restriction. (Calls of one chain share root and start location, see "Chain arguments".)
 *
 * ## Capture expressions (values substituted into templates as {name})
 * Grammar: `<source>(.<prop>)*(|<transform>)*`
 *   source:  `argN` (call argument N; if it is `new X(obj)` the path descends into X's first argument),
 *            `ctorArgN` (argument N of the binding's constructor/factory call),
 *            `calleeN` (segment N of calleePath, as written),
 *            `module` (the import module specifier), `constructor`,
 *            `kwarg:<name>` (Phase 3: keyword / named argument `<name>` of the call — Python `f(x=1)`,
 *            C# `F(x: 1)`, Kotlin `f(x = 1)`; for `on: new` the creating call's keyword args;
 *            always absent in TS),
 *            `argN@<segment>` / `argN@()` (round 4, on: call only — "chain argument", see below),
 *            `argAfter:<LITERAL>` (round 4, on: call only: the positional argument right after the first
 *            argument whose resolved text equals LITERAL case-insensitively; Redis command arrays such
 *            as `redis.xread("BLOCK", 0, "STREAMS", "orders", "$")` -> `argAfter:STREAMS` = "orders"),
 *            `class` (round 4, on: call only: the name of the model class the call is rooted at, see
 *            "Model-class bindings"), `classProp:<name>` (round 4: an option declared on that class).
 *   prop:    object-literal property access; resolved with resolveString (env/const/config aware).
 *            A numeric prop (round 4) indexes an array literal: `arg0.Entries.0.EventBusName` (TS;
 *            other languages' ArgViews may report arrays as opaque => capture *dynamic*).
 *   transform: `lower` | `upper` | `sqlTable` (first table after FROM/INTO/UPDATE/JOIN/TABLE in a SQL string,
 *            unquoted, without SQL Server's default `dbo` schema)
 *            | `sqlProc` (procedure called by `{call p(?)}`, `CALL p(...)`, `EXEC p`; target id `db:sql:proc:{p}`)
 *            | `lastSegment` (after the last `/` or `:`)
 *            | `snake` (round 4: `OrderItem` / `orderItem` -> `order_item`; no pluralisation)
 *            | `firstWord` (round 4: text before the first whitespace: `"users as u"` -> `users`).
 * Outcomes per capture: *absent* (arg/prop missing) -> use target.fallbackIdTemplate if given, else the
 * rule does not fire for that call; *unresolvable* (present but dynamic) -> the placeholder becomes
 * `<dynamic>`, confidence `dynamic`, edge.ambiguityReason set (e.g. "unresolved env var: STRIPE_WEBHOOK_URL"),
 * and an `unresolved` entry is emitted (never discarded); *resolved via notes* (const/env/config) ->
 * confidence capped at `inferred` unless every note came from IaC (k8s/terraform).
 *
 * ## Chain arguments (round 4): `argN@<segment>` and `argN@()`
 * Reads argument N of ANOTHER call of the same chain while the rule matches the outer call, e.g.
 * `db.collection("users").find()` matched by callPattern `**.collection.find` with capture
 * `arg0@collection` = "users"; `knex("users").insert({})` with `arg0@()` = "users" (`()` = the direct
 * call of the binding root). `@<segment>` picks the call whose callee ends at the LAST occurrence of
 * `<segment>` in `calleePath` (the matched call itself when it is its last segment). The inner call must
 * exist as a call fact of the same root at the same start location (that is how every language
 * extractor reports chained calls); if it does not (no such segment, or the segment is a property
 * access, not a call: `knex.select()` has no `knex(...)` call) the capture is *absent*. Props and
 * transforms apply as usual: `arg0@from|firstWord|lower`.
 *
 * ## Model-class bindings (round 4): `class` and `classProp:<name>`
 * A class declared as extending a bound import (TS `class User extends Model {}` with `Model` from
 * "sequelize"; Python `class Order(models.Model)` from django.db) is itself a binding (origin
 * `"class"`), so static calls `User.findAll()` / `Order.objects.filter()` are call facts with calleePath
 * `["findAll"]` / `["objects","filter"]`. Such a binding has: `module`/`importedName` of the base,
 * `ctorName` = the base class's simple name (so `constructor: Model` selects model classes),
 * `className` = the declared class name (capture `class`), and `classProps` = table options
 * declared on the class (capture `classProp:<name>`):
 *   TS:     `static tableName = "users"`, `static table = ...`, and the 2nd argument of
 *           `User.init(attrs, { tableName: "users" })` (every property of that object literal);
 *   Python: attributes of the nested `class Meta:` (`db_table = "orders"`) and class-level
 *           assignments (`__tablename__ = "orders"`).
 * Calls rooted at a model class (or at an instance derived from one, `User.build().save()`) only
 * match rules that declare `constructor`, so `importPrefix`-only rules are unaffected by subclasses.
 * Default table naming is the rule's choice: built-in rules use `classProp:tableName|lower` when present
 * and else fall back to `class|lower` (no pluralisation; `snake` is available). Language extractors
 * that do not report class bindings simply produce no such call facts.
 *
 * ## Output per match
 * node: { id: render(idTemplate), kind: nodeKind, label: render(label ?? idTemplate), layer,
 *         service: target.service ?? <vendor derived from id: 2nd segment>, confidence, meta.rule }
 * edge: direction "outgoing" (default): service:<file's service> --edgeKind--> node
 *       direction "incoming":           node --edgeKind--> service:<file's service>  (consumers)
 * Rule ids are unique within a pack; matches are deduplicated per (rule, file, line, column). The calls
 * of one chain share a start location, so a rule matching several calls of `a.b().c()` fires ONCE (the
 * outermost call, which comes first in document order).
 */
import type { Confidence, EdgeKind, Layer, NodeKind } from "../core/types.js";
import { LANGUAGE_IDS, type LanguageId } from "../extractors/languages/ids.js";

export type StringOrList = string | string[];

export interface MatchCondition {
  on?: "call" | "new" | "import";
  importPrefix: StringOrList;
  constructor?: StringOrList;
  /** Round 4: excluded constructor/factory names. */
  notConstructor?: StringOrList;
  callPattern?: StringOrList;
  argNew?: { index: number; name: StringOrList };
  /** `at` (round 4, on: call): test the argument of the chain call at `<segment>` / `()` instead. */
  argLiteral?: { index: number; pattern?: string; at?: string };
  /** Round 4: exclusion globs over calleePath (on: call only). */
  notCallPattern?: StringOrList;
  /** Round 4: only the outermost call of a chain matches (on: call only). */
  outermost?: boolean;
}

export interface RuleTarget {
  idTemplate: string;
  fallbackIdTemplate?: string;
  label?: string;
  /** Owner shown in the viewer for the target node; default: second id segment (e.g. "stripe"). */
  service?: string;
}

export interface RuleDefinition {
  id: string;
  description?: string;
  layer: Layer;
  nodeKind: NodeKind;
  edgeKind: EdgeKind;
  confidence: Confidence;
  direction?: "outgoing" | "incoming";
  match: MatchCondition;
  capture?: Record<string, string>;
  target: RuleTarget;
}

export interface RulePack {
  pack: string;
  version: string;
  description?: string;
  /** Phase 3: languages the pack applies to (default ["ts"]). */
  languages?: LanguageId[];
  rules: RuleDefinition[];
  /** Set by the loader: absolute or "builtin:<file>" origin of the pack. Not part of the YAML. */
  source?: string;
}

export interface SchemaError {
  /** File or "builtin:<name>" */
  source: string;
  /** JSON-pointer-ish path, e.g. "rules[3].match.importPrefix" */
  path: string;
  message: string;
}

// validatePack(raw: unknown, source: string): { pack?: RulePack; errors: SchemaError[] }
// is implemented below by the rules-engine workstream.

// =====================================================================================
// Validator (M1). Strict: unknown keys, bad enums, malformed patterns/templates are errors.
// Raw objects come from YAML/JSON, so keys are always read with Object.hasOwn (a raw object
// "has" `constructor` through Object.prototype otherwise).
// =====================================================================================

export const NODE_KINDS = [
  "client", "route", "handler", "service", "queue", "datastore", "external_api",
  "table", "cloud_resource", "telemetry", "graphql_op", "rpc",
] as const satisfies readonly NodeKind[];
export const EDGE_KINDS = [
  "http_call", "rpc_call", "publishes", "consumes", "queries", "reads_from", "writes_to", "uses", "defines",
] as const satisfies readonly EdgeKind[];
export const RULE_LAYERS = ["domain", "data", "messaging", "saas", "cloud", "telemetry"] as const satisfies readonly Layer[];
export const CONFIDENCES = ["exact", "inferred", "dynamic"] as const satisfies readonly Confidence[];
// Compile-time exhaustiveness: adding a kind to core/types.ts without listing it here fails tsc.
type Missing<T, L extends readonly unknown[]> = Exclude<T, L[number]>;
const _exhaustive: [Missing<NodeKind, typeof NODE_KINDS>, Missing<EdgeKind, typeof EDGE_KINDS>, Missing<Layer, typeof RULE_LAYERS>, Missing<Confidence, typeof CONFIDENCES>] extends [never, never, never, never] ? true : false = true;
void _exhaustive;

export const CAPTURE_TRANSFORMS = ["lower", "upper", "sqlTable", "sqlProc", "lastSegment", "snake", "firstWord"] as const;
export type CaptureTransform = (typeof CAPTURE_TRANSFORMS)[number];

export type CaptureSource =
  | { kind: "arg"; index: number }
  | { kind: "ctorArg"; index: number }
  | { kind: "callee"; index: number }
  | { kind: "kwarg"; name: string }
  /** Round 4: argument `index` of the chain call ending at `segment` (null = the direct root call `x(...)`). */
  | { kind: "chainArg"; index: number; segment: string | null }
  /** Round 4: positional argument after the first argument equal (case-insensitive) to `literal`. */
  | { kind: "argAfter"; literal: string }
  /** Round 4: model-class binding name / class option. */
  | { kind: "class" }
  | { kind: "classProp"; name: string }
  | { kind: "module" }
  | { kind: "constructor" };

export interface CaptureExpr {
  source: CaptureSource;
  props: string[];
  transforms: CaptureTransform[];
}

/** Parse a capture expression (`arg0.Bucket|lower`). Returns an error message string on failure. */
export function parseCaptureExpr(expr: string): CaptureExpr | string {
  const parts = expr.split("|").map((s) => s.trim());
  const head = parts[0];
  const transforms: CaptureTransform[] = [];
  for (const t of parts.slice(1)) {
    if (!(CAPTURE_TRANSFORMS as readonly string[]).includes(t)) return `unknown transform "${t}" (expected one of ${CAPTURE_TRANSFORMS.join(", ")})`;
    transforms.push(t as CaptureTransform);
  }
  if (!head) return "empty capture expression";
  const segs = head.split(".");
  const src = segs[0];
  let source: CaptureSource;
  let m: RegExpExecArray | null;
  if ((m = /^arg(\d+)$/.exec(src))) source = { kind: "arg", index: Number(m[1]) };
  else if ((m = /^ctorArg(\d+)$/.exec(src))) source = { kind: "ctorArg", index: Number(m[1]) };
  else if ((m = /^callee(\d+)$/.exec(src))) source = { kind: "callee", index: Number(m[1]) };
  else if ((m = /^kwarg:([A-Za-z_]\w*)$/.exec(src))) source = { kind: "kwarg", name: m[1] };
  else if ((m = /^arg(\d+)@(?:\(\)|([A-Za-z_$][\w$]*))$/.exec(src))) source = { kind: "chainArg", index: Number(m[1]), segment: m[2] ?? null };
  else if ((m = /^argAfter:([A-Za-z0-9_$-]+)$/.exec(src))) source = { kind: "argAfter", literal: m[1] };
  else if ((m = /^classProp:([A-Za-z_$][\w$]*)$/.exec(src))) source = { kind: "classProp", name: m[1] };
  else if (src === "class") source = { kind: "class" };
  else if (src === "module") source = { kind: "module" };
  else if (src === "constructor") source = { kind: "constructor" };
  else return `unknown capture source "${src}" (expected argN, ctorArgN, calleeN, kwarg:<name>, argN@<segment>, argN@(), argAfter:<LITERAL>, class, classProp:<name>, module or constructor)`;
  const props = segs.slice(1);
  for (const p of props) if (!/^(?:[A-Za-z_$][\w$-]*|\d+)$/.test(p)) return `invalid property "${p}" in capture expression`;
  if (props.length && (source.kind === "callee" || source.kind === "module" || source.kind === "constructor" || source.kind === "class")) {
    return `property access is only supported on argN / ctorArgN / kwarg:<name> / argN@<segment> / argAfter:<LITERAL> / classProp:<name> sources`;
  }
  return { source, props, transforms };
}

/** Placeholders `{name}` in a template, in order. Returns an error string for unbalanced braces. */
export function templatePlaceholders(tpl: string): string[] | string {
  const out: string[] = [];
  let i = 0;
  while (i < tpl.length) {
    const c = tpl[i];
    if (c === "}") return `unbalanced "}" at offset ${i}`;
    if (c === "{") {
      const end = tpl.indexOf("}", i + 1);
      if (end < 0) return `unclosed "{" at offset ${i}`;
      const name = tpl.slice(i + 1, end).trim();
      if (!name || name.includes("{")) return `invalid placeholder at offset ${i}`;
      out.push(name);
      i = end + 1;
    } else i++;
  }
  return out;
}

/** Validate a callPattern glob. Empty string = the direct call of the root (calleePath []). */
export function callPatternError(p: string): string | undefined {
  if (p === "") return undefined;
  for (const seg of p.split(".")) {
    if (seg === "*" || seg === "**") continue;
    for (const alt of seg.split("|")) if (!/^[A-Za-z_$][\w$]*$/.test(alt)) return `invalid segment "${seg}"`;
  }
  return undefined;
}

const PACK_KEYS = ["pack", "version", "description", "languages", "rules"];
const RULE_KEYS = ["id", "description", "layer", "nodeKind", "edgeKind", "confidence", "direction", "match", "capture", "target"];
const MATCH_KEYS = ["on", "importPrefix", "constructor", "notConstructor", "callPattern", "notCallPattern", "outermost", "argNew", "argLiteral"];
const TARGET_KEYS = ["idTemplate", "fallbackIdTemplate", "label", "service"];
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

const has = (o: object, k: string) => Object.prototype.hasOwnProperty.call(o, k);
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Validate a raw (parsed YAML/JSON) pack. `pack` is returned only when there are no errors.
 * Template placeholders must name a key of `capture`, or be an inline capture expression
 * (e.g. `{module|lastSegment}`).
 */
export function validatePack(raw: unknown, source: string): { pack?: RulePack; errors: SchemaError[] } {
  const errors: SchemaError[] = [];
  const err = (path: string, message: string) => errors.push({ source, path, message });

  const keys = (o: Record<string, unknown>, allowed: string[], path: string) => {
    for (const k of Object.keys(o).sort()) if (!allowed.includes(k)) err(path ? `${path}.${k}` : k, `unknown key "${k}"`);
  };
  const str = (o: Record<string, unknown>, k: string, path: string, required: boolean): string | undefined => {
    if (!has(o, k)) {
      if (required) err(path, `missing required key "${k}"`);
      return undefined;
    }
    const v = o[k];
    if (typeof v !== "string" || (required && v === "")) {
      err(`${path ? path + "." : ""}${k}`, required ? "must be a non-empty string" : "must be a string");
      return undefined;
    }
    return v;
  };
  const strList = (o: Record<string, unknown>, k: string, path: string, required: boolean): string[] | undefined => {
    const p = `${path}.${k}`;
    if (!has(o, k)) {
      if (required) err(path, `missing required key "${k}"`);
      return undefined;
    }
    const v = o[k];
    const list = typeof v === "string" ? [v] : Array.isArray(v) ? v : undefined;
    if (!list || list.length === 0 || list.some((x) => typeof x !== "string" || x === "")) {
      err(p, "must be a non-empty string or a non-empty list of non-empty strings");
      return undefined;
    }
    return list as string[];
  };
  const enumOf = (o: Record<string, unknown>, k: string, path: string, allowed: readonly string[], required: boolean) => {
    if (!has(o, k)) {
      if (required) err(path, `missing required key "${k}"`);
      return;
    }
    const v = o[k];
    if (typeof v !== "string" || !allowed.includes(v)) err(`${path}.${k}`, `invalid value ${JSON.stringify(v)} (expected one of ${allowed.join(", ")})`);
  };
  const index = (o: Record<string, unknown>, path: string) => {
    if (!has(o, "index")) return err(path, `missing required key "index"`);
    const v = o.index;
    if (typeof v !== "number" || !Number.isInteger(v) || v < 0) err(`${path}.index`, "must be a non-negative integer");
  };

  if (!isObj(raw)) {
    err("", "pack must be an object");
    return { errors };
  }
  keys(raw, PACK_KEYS, "");
  const name = str(raw, "pack", "", true);
  if (name !== undefined && !NAME_RE.test(name)) err("pack", `invalid pack name "${name}" (letters, digits, . _ -)`);
  const version = str(raw, "version", "", true);
  if (version !== undefined && !VERSION_RE.test(version)) err("version", `invalid version "${version}" (expected semver, e.g. "1.0.0")`);
  str(raw, "description", "", false);
  if (has(raw, "languages")) {
    const v = raw.languages;
    if (!Array.isArray(v) || v.length === 0) err("languages", `must be a non-empty list of language ids (${LANGUAGE_IDS.join(", ")})`);
    else
      v.forEach((l: unknown, i: number) => {
        if (typeof l !== "string" || !(LANGUAGE_IDS as readonly string[]).includes(l)) err(`languages[${i}]`, `invalid language ${JSON.stringify(l)} (expected one of ${LANGUAGE_IDS.join(", ")})`);
      });
  }

  if (!has(raw, "rules")) err("", `missing required key "rules"`);
  else if (!Array.isArray(raw.rules)) err("rules", "must be a list");
  else {
    const seen = new Map<string, number>();
    raw.rules.forEach((r: unknown, i: number) => {
      const p = `rules[${i}]`;
      if (!isObj(r)) return err(p, "rule must be an object");
      keys(r, RULE_KEYS, p);
      const id = str(r, "id", p, true);
      if (id !== undefined) {
        if (!NAME_RE.test(id)) err(`${p}.id`, `invalid rule id "${id}" (letters, digits, . _ -)`);
        if (seen.has(id)) err(`${p}.id`, `duplicate rule id "${id}" (first at rules[${seen.get(id)}])`);
        else seen.set(id, i);
      }
      str(r, "description", p, false);
      enumOf(r, "layer", p, RULE_LAYERS, true);
      enumOf(r, "nodeKind", p, NODE_KINDS, true);
      enumOf(r, "edgeKind", p, EDGE_KINDS, true);
      enumOf(r, "confidence", p, CONFIDENCES, true);
      enumOf(r, "direction", p, ["outgoing", "incoming"], false);

      // match
      let on = "call";
      if (!has(r, "match")) err(p, `missing required key "match"`);
      else if (!isObj(r.match)) err(`${p}.match`, "must be an object");
      else {
        const m = r.match;
        const mp = `${p}.match`;
        keys(m, MATCH_KEYS, mp);
        enumOf(m, "on", mp, ["call", "new", "import"], false);
        if (has(m, "on") && typeof m.on === "string") on = m.on;
        strList(m, "importPrefix", mp, true);
        strList(m, "constructor", mp, false);
        strList(m, "notConstructor", mp, false);
        const cps = strList(m, "callPattern", mp, false);
        if (cps) cps.forEach((c) => {
          const e = callPatternError(c);
          if (e) err(`${mp}.callPattern`, `invalid callPattern "${c}": ${e}`);
        });
        if (has(m, "callPattern") && on !== "call") err(`${mp}.callPattern`, `callPattern is only allowed with on: call`);
        const ncps = strList(m, "notCallPattern", mp, false);
        if (ncps) ncps.forEach((c) => {
          const e = callPatternError(c);
          if (e) err(`${mp}.notCallPattern`, `invalid notCallPattern "${c}": ${e}`);
        });
        if (has(m, "notCallPattern") && on !== "call") err(`${mp}.notCallPattern`, `notCallPattern is only allowed with on: call`);
        if (has(m, "outermost")) {
          if (typeof m.outermost !== "boolean") err(`${mp}.outermost`, "must be a boolean");
          if (on !== "call") err(`${mp}.outermost`, `outermost is only allowed with on: call`);
        }
        if (on === "import") {
          for (const k of ["constructor", "notConstructor", "argNew", "argLiteral"]) if (has(m, k)) err(`${mp}.${k}`, `${k} is not allowed with on: import`);
        }
        if (has(m, "argNew")) {
          if (!isObj(m.argNew)) err(`${mp}.argNew`, "must be an object { index, name }");
          else {
            keys(m.argNew, ["index", "name"], `${mp}.argNew`);
            index(m.argNew, `${mp}.argNew`);
            strList(m.argNew, "name", `${mp}.argNew`, true);
          }
        }
        if (has(m, "argLiteral")) {
          if (!isObj(m.argLiteral)) err(`${mp}.argLiteral`, "must be an object { index, pattern? }");
          else {
            keys(m.argLiteral, ["index", "pattern", "at"], `${mp}.argLiteral`);
            const at = str(m.argLiteral, "at", `${mp}.argLiteral`, false);
            if (at !== undefined) {
              if (at !== "()" && !/^[A-Za-z_$][\w$]*$/.test(at)) err(`${mp}.argLiteral.at`, `invalid chain segment "${at}" (a callee segment or "()")`);
              if (on !== "call") err(`${mp}.argLiteral.at`, `argLiteral.at is only allowed with on: call`);
            }
            index(m.argLiteral, `${mp}.argLiteral`);
            const pat = str(m.argLiteral, "pattern", `${mp}.argLiteral`, false);
            if (pat !== undefined) {
              try {
                new RegExp(pat);
              } catch (e) {
                err(`${mp}.argLiteral.pattern`, `invalid regex: ${(e as Error).message}`);
              }
            }
          }
        }
      }

      // capture
      const captureNames = new Set<string>();
      if (has(r, "capture")) {
        if (!isObj(r.capture)) err(`${p}.capture`, "must be a map of name -> expression");
        else {
          for (const k of Object.keys(r.capture).sort()) {
            const cp = `${p}.capture.${k}`;
            if (!/^[A-Za-z_]\w*$/.test(k)) err(cp, `invalid capture name "${k}"`);
            const v = r.capture[k];
            if (typeof v !== "string") {
              err(cp, "must be a string expression");
              continue;
            }
            const parsed = parseCaptureExpr(v);
            if (typeof parsed === "string") err(cp, parsed);
            else {
              captureNames.add(k);
              if (on === "import" && parsed.source.kind !== "module") err(cp, `only "module" captures are available with on: import`);
              if (on === "new" && parsed.source.kind === "callee") err(cp, `calleeN captures are not available with on: new`);
              const callOnly = ["chainArg", "argAfter", "class", "classProp"];
              if (on === "new" && callOnly.includes(parsed.source.kind)) err(cp, `${v.split(/[.|]/)[0]} captures are only available with on: call`);
            }
          }
        }
      }

      // target
      if (!has(r, "target")) err(p, `missing required key "target"`);
      else if (!isObj(r.target)) err(`${p}.target`, "must be an object");
      else {
        const t = r.target;
        const tp = `${p}.target`;
        keys(t, TARGET_KEYS, tp);
        const checkTpl = (k: string, required: boolean) => {
          const v = str(t, k, tp, required);
          if (v === undefined) return;
          const ph = templatePlaceholders(v);
          if (typeof ph === "string") return err(`${tp}.${k}`, `invalid template "${v}": ${ph}`);
          for (const n of ph) {
            if (captureNames.has(n)) continue;
            if (has(r, "capture") && isObj(r.capture) && has(r.capture, n)) continue; // capture itself invalid, already reported
            if (typeof parseCaptureExpr(n) === "string") err(`${tp}.${k}`, `placeholder {${n}} is not defined in capture`);
          }
        };
        checkTpl("idTemplate", true);
        checkTpl("fallbackIdTemplate", false);
        checkTpl("label", false);
        checkTpl("service", false);
      }
    });
  }

  if (errors.length) return { errors };
  return { pack: raw as unknown as RulePack, errors };
}
