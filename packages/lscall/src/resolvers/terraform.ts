/**
 * Terraform (HCL) reader for the config resolver.
 *
 * A small, forgiving HCL parser (attributes, blocks, quoted/heredoc templates, tuples, objects, function
 * calls, traversals) plus an evaluator that resolves references inside one Terraform module (= one
 * directory of *.tf files):
 *   var.X                -> terraform.tfvars / *.auto.tfvars value, else `variable "X" { default }`
 *   local.X              -> `locals { X = ... }`
 *   <type>.<name>.<attr> -> literal attribute of `resource "<type>" "<name>"`, else a derived attribute
 *   data.<type>.<name>.<attr> -> same, for `data` blocks
 * Anything else (module.*, each.*, count.*, operators, conditionals, for-expressions, unknown functions)
 * is unknown, and an expression containing an unknown part does not produce a value.
 *
 * Derived attributes (when the block does not set the attribute literally), keyed by the resource's
 * real name (`name`, `bucket` for aws_s3_bucket, `function_name` for aws_lambda_function):
 *   aws_sqs_queue          url / id -> https://sqs.<region>.amazonaws.com/<acct>/<name>, arn -> arn:aws:sqs:<region>:<acct>:<name>
 *   aws_sns_topic          arn / id -> arn:aws:sns:<region>:<acct>:<name>
 *   aws_s3_bucket          id -> <bucket>, arn -> arn:aws:s3:::<bucket>
 *   aws_dynamodb_table     id -> <name>, arn -> arn:aws:dynamodb:<region>:<acct>:table/<name>
 *   aws_lambda_function    id -> <name>, arn -> arn:aws:lambda:<region>:<acct>:function:<name>
 *   aws_kinesis_stream / aws_kinesis_firehose_delivery_stream / aws_cloudwatch_event_bus: arn (+ id)
 *   google_pubsub_topic    id -> projects/<project>/topics/<name>  (subscription: .../subscriptions/<name>)
 *   google_storage_bucket  id -> <name>, url -> gs://<name>
 *   any other resource     id -> unknown (only literal attributes, e.g. `.name`, resolve)
 * URL/ARN/id forms end with the name after the last `/` or `:`, which is exactly what the rules'
 * `lastSegment` capture transform extracts (SQS QueueUrl, SNS TopicArn). <region> comes from the
 * resource's `region`, else the module's `provider "aws" { region }`, else `us-east-1`; <acct> is the
 * fixed placeholder `000000000000`; <project> is the resource's `project`, else `provider "google"`'s,
 * else `project`. Those parts are synthetic; only the trailing name is meaningful.
 *
 * Workload env (scoped to the workload, like k8s/compose env):
 *   aws_lambda_function            environment { variables = { K = v } }
 *   aws_ecs_task_definition        container_definitions = jsonencode([...]) | "<json>" | heredoc JSON
 *   google_cloud_run_v2_service    template { containers { env { name value } } }
 *   google_cloud_run_service       template { spec { containers { env { name value } } } }
 *   google_cloudfunctions(2)_function  (service_config {}) environment_variables = { K = v }
 *   azurerm_container_app          template { container { env { name value } } }
 *   azurerm_{linux,windows}_{function,web}_app  app_settings = { K = v }
 * Workload names: the resource label, its name attribute (function_name / family / name), container
 * names, and for Lambda the folder/file names in `filename`, `source_dir`, `handler`, `image_uri`
 * (following `data.archive_file.x.output_path` to the archive's source_dir/source_file).
 *
 * Bindings (data only, not graph edges): aws_lambda_event_source_mapping (event_source_arn -> function)
 * and aws_sns_topic_subscription (topic_arn -> protocol/endpoint).
 *
 * Never throws: a parse error stops parsing that file but keeps the blocks before it.
 */
import { basename, dirname } from "node:path";

// ------------------------------------------------------------------ public types

export interface TfEntry {
  key: string;
  value: string;
  file: string;
  line: number;
  /** Workload names (only for workload env). */
  scope?: string[];
}

export interface IacBinding {
  kind: "lambda-event-source" | "sns-subscription";
  /** Name of the source queue/stream/topic (last `/` or `:` segment of the ARN/URL). */
  source: string;
  /** The raw resolved source value (ARN/URL). */
  sourceValue: string;
  /** Lambda function name (event source) or subscription endpoint name (last segment), if known. */
  target?: string;
  /** sns-subscription only: protocol (sqs, lambda, https, ...) and raw endpoint. */
  protocol?: string;
  endpoint?: string;
  file: string;
  line: number;
}

export interface TfResult {
  entries: TfEntry[];
  bindings: IacBinding[];
}

export interface TfFile {
  /** absolute path */
  abs: string;
  /** posix path relative to scan root */
  rel: string;
  text: string;
}

// ------------------------------------------------------------------ AST

type Val = string | number | boolean | null | Val[] | { [k: string]: Val } | undefined;
type Expr =
  | { k: "lit"; v: Val; line: number }
  | { k: "tpl"; parts: (string | Expr)[]; line: number }
  | { k: "ref"; path: (string | number)[]; line: number }
  | { k: "call"; name: string; args: Expr[]; line: number }
  | { k: "tuple"; items: Expr[]; line: number }
  | { k: "obj"; items: { key: Expr; value: Expr; line: number }[]; line: number }
  | { k: "unk"; line: number };
interface Attr {
  name: string;
  expr: Expr;
  line: number;
}
interface Body {
  attrs: Map<string, Attr>;
  blocks: Block[];
}
interface Block {
  type: string;
  labels: string[];
  body: Body;
  line: number;
  file: string;
}

class ParseError extends Error {}

const IDENT_START = /[A-Za-z_]/;
const IDENT = /[A-Za-z0-9_-]/;

class Parser {
  i = 0;
  private lineStarts: number[] = [0];
  constructor(
    private s: string,
    private file: string,
    private fixedLine?: number,
  ) {
    if (fixedLine === undefined) for (let j = 0; j < s.length; j++) if (s.charCodeAt(j) === 10) this.lineStarts.push(j + 1);
  }

  lineOf(off: number): number {
    if (this.fixedLine !== undefined) return this.fixedLine;
    let lo = 0;
    let hi = this.lineStarts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (this.lineStarts[mid] <= off) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  }

  private fail(): never {
    throw new ParseError(`hcl parse error at ${this.file}:${this.lineOf(this.i)}`);
  }

  /** Skip blanks and comments; newlines too when `nl`. */
  ws(nl: boolean): void {
    const s = this.s;
    while (this.i < s.length) {
      const c = s[this.i];
      if (c === " " || c === "\t" || c === "\r" || (nl && c === "\n")) this.i++;
      else if (c === "#" || (c === "/" && s[this.i + 1] === "/")) {
        while (this.i < s.length && s[this.i] !== "\n") this.i++;
      } else if (c === "/" && s[this.i + 1] === "*") {
        const e = s.indexOf("*/", this.i + 2);
        if (e < 0) this.fail();
        this.i = e + 2;
      } else break;
    }
  }

  private ident(): string {
    const s = this.s;
    const st = this.i;
    if (!IDENT_START.test(s[this.i] ?? "")) this.fail();
    while (this.i < s.length && IDENT.test(s[this.i])) this.i++;
    return s.slice(st, this.i);
  }

  /** Parse a body until `}` (not consumed) or EOF. `onBlock` sees top-level blocks as they complete. */
  body(top: boolean, onBlock?: (b: Block) => void): Body {
    const out: Body = { attrs: new Map(), blocks: [] };
    const s = this.s;
    for (;;) {
      this.ws(true);
      if (this.i >= s.length) {
        if (!top) this.fail();
        return out;
      }
      if (s[this.i] === "}") {
        if (top) this.fail();
        return out;
      }
      const line = this.lineOf(this.i);
      const name = this.ident();
      this.ws(false);
      if (s[this.i] === "=" && s[this.i + 1] !== "=") {
        this.i++;
        const expr = this.expr("body");
        if (!out.attrs.has(name)) out.attrs.set(name, { name, expr, line });
        this.ws(false);
        if (this.i < s.length && s[this.i] !== "\n" && s[this.i] !== "}") this.fail();
        continue;
      }
      const labels: string[] = [];
      while (s[this.i] !== "{") {
        if (s[this.i] === '"') {
          const t = this.template('"');
          labels.push(t.parts.filter((p): p is string => typeof p === "string").join(""));
        } else labels.push(this.ident());
        this.ws(false);
      }
      this.i++;
      const b: Block = { type: name, labels, body: this.body(false), line, file: this.file };
      this.i++; // "}"
      out.blocks.push(b);
      onBlock?.(b);
    }
  }

  /**
   * Parse one expression. Context decides what ends it: "body" (newline or `}`), "obj" (newline, `,`, `}`),
   * "objkey" (`=` or `:`), "list" (`,` or `]`; newlines are blanks), "args" (`,` or `)`), "interp" (`}`).
   * Anything the mini-grammar does not model (operators, conditionals, for-expressions) becomes `unk`.
   */
  expr(ctx: "body" | "obj" | "objkey" | "list" | "args" | "interp"): Expr {
    const nl = ctx === "list" || ctx === "args" || ctx === "interp";
    this.ws(nl);
    const line = this.lineOf(this.i);
    let e = this.primary(ctx);
    this.ws(nl);
    if (!this.atEnd(ctx)) {
      this.skipTo(ctx);
      e = { k: "unk", line };
    }
    return e;
  }

  private atEnd(ctx: string): boolean {
    const c = this.s[this.i];
    if (c === undefined) return true;
    switch (ctx) {
      case "body":
        return c === "\n" || c === "}";
      case "obj":
        return c === "\n" || c === "," || c === "}";
      case "objkey":
        return (c === "=" && this.s[this.i + 1] !== "=") || c === ":";
      case "list":
        return c === "," || c === "]";
      case "args":
        return c === "," || c === ")";
      default:
        return c === "}" || (c === "~" && this.s[this.i + 1] === "}");
    }
  }

  /** Skip (balanced) source until the context's terminator. */
  private skipTo(ctx: string): void {
    const s = this.s;
    while (this.i < s.length && !this.atEnd(ctx)) {
      const c = s[this.i];
      if (c === '"') this.template('"');
      else if (c === "<" && s[this.i + 1] === "<" && /^<<-?[A-Za-z_]/.test(s.slice(this.i, this.i + 4))) this.heredoc();
      else if (c === "(" || c === "[" || c === "{") {
        this.i++;
        const close = c === "(" ? ")" : c === "[" ? "]" : "}";
        this.skipBalanced(close);
      } else if (c === ")" || c === "]" || c === "}") this.fail();
      else if (c === "#" || (c === "/" && (s[this.i + 1] === "/" || s[this.i + 1] === "*"))) this.ws(false);
      else this.i++;
    }
  }

  private skipBalanced(close: string): void {
    const s = this.s;
    while (this.i < s.length) {
      const c = s[this.i];
      if (c === close) {
        this.i++;
        return;
      }
      if (c === '"') this.template('"');
      else if (c === "<" && s[this.i + 1] === "<" && /^<<-?[A-Za-z_]/.test(s.slice(this.i, this.i + 4))) this.heredoc();
      else if (c === "(" || c === "[" || c === "{") {
        this.i++;
        this.skipBalanced(c === "(" ? ")" : c === "[" ? "]" : "}");
      } else if (c === ")" || c === "]" || c === "}") this.fail();
      else if (c === "#" || (c === "/" && (s[this.i + 1] === "/" || s[this.i + 1] === "*"))) this.ws(true);
      else this.i++;
    }
    this.fail();
  }

  private primary(ctx: string): Expr {
    const s = this.s;
    const line = this.lineOf(this.i);
    const c = s[this.i];
    if (c === '"') return this.template('"');
    if (c === "<" && s[this.i + 1] === "<") return this.heredoc();
    const num = /^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(s.slice(this.i, this.i + 64));
    if (num) {
      this.i += num[0].length;
      return { k: "lit", v: Number(num[0]), line };
    }
    if (c === "[") {
      this.i++;
      const items: Expr[] = [];
      for (;;) {
        this.ws(true);
        if (s[this.i] === "]") break;
        items.push(this.expr("list"));
        if (s[this.i] === ",") this.i++;
        else if (s[this.i] !== "]") this.fail();
      }
      this.i++;
      return this.postfix({ k: "tuple", items, line });
    }
    if (c === "{") {
      this.i++;
      const items: { key: Expr; value: Expr; line: number }[] = [];
      for (;;) {
        this.ws(true);
        if (s[this.i] === "}") break;
        const kl = this.lineOf(this.i);
        let key: Expr;
        if (IDENT_START.test(s[this.i] ?? "")) {
          const st = this.i;
          const id = this.ident();
          this.ws(false);
          if (this.atEnd("objkey")) key = { k: "lit", v: id, line: kl };
          else {
            this.i = st;
            key = this.expr("objkey");
          }
        } else key = this.expr("objkey");
        this.ws(false);
        if (!this.atEnd("objkey")) this.fail();
        this.i++;
        const value = this.expr("obj");
        items.push({ key, value, line: kl });
        this.ws(false);
        if (s[this.i] === ",") this.i++;
        else if (s[this.i] !== "\n" && s[this.i] !== "}") this.fail();
      }
      this.i++;
      return this.postfix({ k: "obj", items, line });
    }
    if (c === "(") {
      this.i++;
      const inner = this.expr("args");
      if (s[this.i] !== ")") this.fail();
      this.i++;
      return this.postfix(inner);
    }
    if (c !== undefined && IDENT_START.test(c)) {
      const id = this.ident();
      if (id === "true" || id === "false") return { k: "lit", v: id === "true", line };
      if (id === "null") return { k: "lit", v: null, line };
      if (s[this.i] === "(" || (s[this.i] === ":" && s[this.i + 1] === ":")) {
        let name = id;
        while (s[this.i] === ":" && s[this.i + 1] === ":") {
          this.i += 2;
          name += "::" + this.ident();
        }
        if (s[this.i] !== "(") this.fail();
        this.i++;
        const args: Expr[] = [];
        for (;;) {
          this.ws(true);
          if (s[this.i] === ")") break;
          if (s.startsWith("...", this.i)) {
            this.i += 3;
            continue;
          }
          args.push(this.expr("args"));
          if (s[this.i] === ",") this.i++;
          else if (s[this.i] !== ")" && !s.startsWith("...", this.i)) this.fail();
        }
        this.i++;
        return this.postfix({ k: "call", name, args, line });
      }
      return this.postfix({ k: "ref", path: [id], line });
    }
    void ctx;
    return { k: "unk", line };
  }

  /** `.attr`, `.0`, `[expr]` after a primary; splats and non-literal indexes make it unknown. */
  private postfix(e: Expr): Expr {
    const s = this.s;
    let unknown = false;
    const path: (string | number)[] = e.k === "ref" ? [...e.path] : [];
    let any = false;
    for (;;) {
      if (s[this.i] === "." && IDENT_START.test(s[this.i + 1] ?? "")) {
        this.i++;
        path.push(this.ident());
      } else if (s[this.i] === "." && /\d/.test(s[this.i + 1] ?? "")) {
        this.i++;
        const m = /^\d+/.exec(s.slice(this.i))!;
        this.i += m[0].length;
        path.push(Number(m[0]));
      } else if (s[this.i] === "." && s[this.i + 1] === "*") {
        this.i += 2;
        unknown = true;
      } else if (s[this.i] === "[") {
        this.i++;
        this.ws(true);
        if (s[this.i] === "*") {
          this.i++;
          this.ws(true);
          unknown = true;
        } else {
          const idx = this.expr("list");
          if (idx.k === "lit" && (typeof idx.v === "number" || typeof idx.v === "string")) path.push(idx.v);
          else if (idx.k === "tpl" && idx.parts.every((p) => typeof p === "string")) path.push(idx.parts.join(""));
          else unknown = true;
        }
        if (s[this.i] !== "]") this.fail();
        this.i++;
      } else break;
      any = true;
    }
    if (!any) return e;
    if (unknown) return { k: "unk", line: e.line };
    if (e.k === "ref") return { k: "ref", path, line: e.line };
    // index into a literal value/call: model as a ref-like lookup over an evaluated base
    return { k: "call", name: "__index", args: [e, { k: "lit", v: path as unknown as Val, line: e.line }], line: e.line };
  }

  /** Quoted template starting at `"` (consumed). Newline inside a quoted string is an error. */
  template(quote: '"'): Expr & { k: "tpl" } {
    const s = this.s;
    const line = this.lineOf(this.i);
    this.i++;
    const parts: (string | Expr)[] = [];
    let buf = "";
    let unknown = false;
    for (;;) {
      if (this.i >= s.length || s[this.i] === "\n") this.fail();
      const c = s[this.i];
      if (c === quote) {
        this.i++;
        break;
      }
      if (c === "\\") {
        const n = s[this.i + 1];
        const map: Record<string, string> = { n: "\n", t: "\t", r: "\r", '"': '"', "\\": "\\" };
        if (n === "u" && /^[0-9a-fA-F]{4}$/.test(s.slice(this.i + 2, this.i + 6))) {
          buf += String.fromCharCode(parseInt(s.slice(this.i + 2, this.i + 6), 16));
          this.i += 6;
        } else {
          buf += map[n] ?? n;
          this.i += 2;
        }
        continue;
      }
      const r = this.templatePart(buf, parts);
      if (r === "unknown") unknown = true;
      if (r !== false) {
        buf = "";
        continue;
      }
      buf += c;
      this.i++;
    }
    if (buf) parts.push(buf);
    if (unknown) parts.push({ k: "unk", line });
    return { k: "tpl", parts, line };
  }

  /**
   * At `$${`, `%%{`, `${` or `%{`: consume it, flush `buf` into parts and return true ("unknown" for a
   * `%{` directive). Otherwise return false.
   */
  private templatePart(buf: string, parts: (string | Expr)[]): boolean | "unknown" {
    const s = this.s;
    if ((s[this.i] === "$" || s[this.i] === "%") && s[this.i + 1] === s[this.i] && s[this.i + 2] === "{") {
      parts.push(buf + s[this.i] + "{");
      this.i += 3;
      return true;
    }
    if ((s[this.i] === "$" || s[this.i] === "%") && s[this.i + 1] === "{") {
      const directive = s[this.i] === "%";
      if (buf) parts.push(buf);
      this.i += 2;
      if (s[this.i] === "~") this.i++;
      if (directive) {
        this.skipBalanced("}");
        return "unknown";
      }
      const e = this.expr("interp");
      if (s[this.i] === "~") this.i++;
      if (s[this.i] !== "}") this.fail();
      this.i++;
      parts.push(e);
      return true;
    }
    return false;
  }

  /** `<<ID` / `<<-ID` heredoc template (content parsed as a template, lines = heredoc start line). */
  heredoc(): Expr {
    const s = this.s;
    const line = this.lineOf(this.i);
    const m = /^<<(-?)([A-Za-z_][A-Za-z0-9_]*)[ \t]*\r?\n/.exec(s.slice(this.i));
    if (!m) this.fail();
    const start = this.i + m[0].length;
    const end = new RegExp(`^[ \\t]*${m[2]}[ \\t]*\\r?$`, "m").exec(s.slice(start));
    if (!end) this.fail();
    let raw = s.slice(start, start + end.index);
    this.i = start + end.index + end[0].length;
    if (m[1]) {
      const lines = raw.split("\n");
      const indent = Math.min(...lines.filter((l) => l.trim()).map((l) => /^[ \t]*/.exec(l)![0].length));
      if (Number.isFinite(indent)) raw = lines.map((l) => l.slice(indent)).join("\n");
    }
    const sub = new Parser(raw, this.file, line);
    const parts: (string | Expr)[] = [];
    let buf = "";
    let unknown = false;
    while (sub.i < raw.length) {
      const r = sub.templatePart(buf, parts);
      if (r === "unknown") unknown = true;
      if (r !== false) {
        buf = "";
        continue;
      }
      buf += raw[sub.i++];
    }
    if (buf) parts.push(buf);
    if (unknown) parts.push({ k: "unk", line });
    return { k: "tpl", parts, line };
  }
}

/** Top-level blocks of one file; on a parse error, the blocks completed before it. */
export function parseHclBlocks(text: string, file: string): Block[] {
  const blocks: Block[] = [];
  try {
    new Parser(text, file).body(true, (b) => blocks.push(b));
  } catch {
    /* keep what parsed */
  }
  return blocks;
}

/** Top-level attributes of a *.tfvars file. */
function parseTfvars(text: string, file: string): Map<string, Attr> {
  try {
    return new Parser(text, file).body(true).attrs;
  } catch {
    return new Map();
  }
}

// ------------------------------------------------------------------ evaluation

const ACCOUNT = "000000000000";
const DEFAULT_REGION = "us-east-1";

interface Module {
  vars: Map<string, Attr>;
  tfvars: Map<string, Attr>;
  locals: Map<string, Attr>;
  outputs: Map<string, { attr: Attr; file: string }>;
  resources: Map<string, Block>;
  data: Map<string, Block>;
  providers: Block[];
  blocks: Block[];
}

/** The attribute that holds a resource's real name. */
const NAME_ATTR: Record<string, string> = {
  aws_s3_bucket: "bucket",
  aws_lambda_function: "function_name",
  aws_ecs_task_definition: "family",
};
const nameAttrOf = (type: string) => NAME_ATTR[type] ?? "name";

const isStr = (v: Val): v is string => typeof v === "string";
const scalarStr = (v: Val): string | undefined => (typeof v === "string" ? v : typeof v === "number" || typeof v === "boolean" ? String(v) : undefined);
const lastSegment = (v: string) => v.slice(Math.max(v.lastIndexOf("/"), v.lastIndexOf(":")) + 1);

function fullyKnown(v: Val): boolean {
  if (v === undefined) return false;
  if (Array.isArray(v)) return v.every(fullyKnown);
  if (v && typeof v === "object") return Object.values(v).every(fullyKnown);
  return true;
}

class Evaluator {
  private stack = new Set<string>();
  /** When true, `path.*` evaluates to "" and archive output_path follows to its source (workload naming only). */
  pathMode = false;
  constructor(private m: Module) {}

  eval(e: Expr): Val {
    switch (e.k) {
      case "lit":
        return e.v;
      case "tpl": {
        let out = "";
        for (const p of e.parts) {
          if (typeof p === "string") out += p;
          else {
            const v = scalarStr(this.eval(p));
            if (v === undefined) return undefined;
            out += v;
          }
        }
        return out;
      }
      case "tuple":
        return e.items.map((x) => this.eval(x));
      case "obj": {
        const o: { [k: string]: Val } = {};
        for (const it of e.items) {
          const k = scalarStr(this.eval(it.key));
          if (k === undefined) return undefined;
          o[k] = this.eval(it.value);
        }
        return o;
      }
      case "ref":
        return this.ref(e.path);
      case "call":
        return this.call(e.name, e.args);
      default:
        return undefined;
    }
  }

  private guard<T>(key: string, fn: () => T): T | undefined {
    if (this.stack.has(key) || this.stack.size > 64) return undefined;
    this.stack.add(key);
    try {
      return fn();
    } finally {
      this.stack.delete(key);
    }
  }

  private index(v: Val, path: (string | number)[]): Val {
    for (const p of path) {
      if (v === undefined || v === null) return undefined;
      if (Array.isArray(v)) v = typeof p === "number" ? v[p] : undefined;
      else if (typeof v === "object") v = (v as { [k: string]: Val })[String(p)];
      else return undefined;
    }
    return v;
  }

  ref(path: (string | number)[]): Val {
    const [root, a, b] = path;
    if (root === "var" && typeof a === "string") {
      const at = this.m.tfvars.get(a) ?? this.m.vars.get(a);
      return this.index(this.guard(`var.${a}`, () => (at ? this.eval(at.expr) : undefined)), path.slice(2));
    }
    if (root === "local" && typeof a === "string") {
      const at = this.m.locals.get(a);
      return this.index(this.guard(`local.${a}`, () => (at ? this.eval(at.expr) : undefined)), path.slice(2));
    }
    if (root === "path") return this.pathMode ? "" : undefined;
    if (root === "data" && typeof a === "string" && typeof b === "string") {
      const blk = this.m.data.get(`${a}.${b}`);
      const rest = path.slice(3).filter((p, i) => !(i === 0 && typeof p === "number"));
      return blk && typeof rest[0] === "string" ? this.index(this.attr(blk, rest[0]), rest.slice(1)) : undefined;
    }
    if (typeof root !== "string" || typeof a !== "string" || !/_/.test(root)) return undefined;
    const blk = this.m.resources.get(`${root}.${a}`);
    if (!blk) return undefined;
    // `aws_sqs_queue.x[0].url` (count): the literal name is shared by all instances
    const rest = path.slice(2);
    if (typeof rest[0] === "number") rest.shift();
    return typeof rest[0] === "string" ? this.index(this.attr(blk, rest[0]), rest.slice(1)) : undefined;
  }

  /** Literal attribute of a resource/data block, else a derived one. */
  attr(blk: Block, name: string): Val {
    const [type, label] = blk.labels;
    const key = `${blk.type}.${type}.${label}.${name}`;
    return this.guard(key, () => {
      if (blk.type === "data" && type === "archive_file" && name === "output_path" && this.pathMode) {
        const src = blk.body.attrs.get("source_dir") ?? blk.body.attrs.get("source_file");
        if (src) return this.eval(src.expr);
      }
      const at = blk.body.attrs.get(name);
      if (at) return this.eval(at.expr);
      return this.derived(blk, type, name);
    });
  }

  private lit(blk: Block, name: string): string | undefined {
    const at = blk.body.attrs.get(name);
    return at ? scalarStr(this.eval(at.expr)) : undefined;
  }

  private region(blk: Block): string {
    const own = this.lit(blk, "region");
    if (own) return own;
    for (const p of this.m.providers) if (p.labels[0] === "aws" && !p.body.attrs.has("alias")) {
      const r = this.lit(p, "region");
      if (r) return r;
    }
    return DEFAULT_REGION;
  }

  private project(blk: Block): string {
    const own = this.lit(blk, "project");
    if (own) return own;
    for (const p of this.m.providers) if ((p.labels[0] === "google" || p.labels[0] === "google-beta") && !p.body.attrs.has("alias")) {
      const r = this.lit(p, "project");
      if (r) return r;
    }
    return "project";
  }

  private derived(blk: Block, type: string, attr: string): Val {
    const nameAt = nameAttrOf(type);
    if (attr === nameAt) return undefined; // not set literally
    const n = blk.body.attrs.has(nameAt) ? this.lit(blk, nameAt) : undefined;
    if (n === undefined) return undefined;
    const arn = (svc: string, res: string) => `arn:aws:${svc}:${this.region(blk)}:${ACCOUNT}:${res}`;
    switch (type) {
      case "aws_sqs_queue": {
        const url = `https://sqs.${this.region(blk)}.amazonaws.com/${ACCOUNT}/${n}`;
        return attr === "url" || attr === "id" ? url : attr === "arn" ? arn("sqs", n) : undefined;
      }
      case "aws_sns_topic":
        return attr === "arn" || attr === "id" ? arn("sns", n) : undefined;
      case "aws_s3_bucket":
        return attr === "id" ? n : attr === "arn" ? `arn:aws:s3:::${n}` : undefined;
      case "aws_dynamodb_table":
        return attr === "id" ? n : attr === "arn" ? arn("dynamodb", `table/${n}`) : undefined;
      case "aws_lambda_function":
        return attr === "id" ? n : attr === "arn" || attr === "qualified_arn" ? arn("lambda", `function:${n}`) : undefined;
      case "aws_kinesis_stream":
        return attr === "arn" || attr === "id" ? arn("kinesis", `stream/${n}`) : undefined;
      case "aws_kinesis_firehose_delivery_stream":
        return attr === "arn" || attr === "id" ? arn("firehose", `deliverystream/${n}`) : undefined;
      case "aws_cloudwatch_event_bus":
        return attr === "id" ? n : attr === "arn" ? arn("events", `event-bus/${n}`) : undefined;
      case "google_pubsub_topic":
        return attr === "id" ? `projects/${this.project(blk)}/topics/${n}` : undefined;
      case "google_pubsub_subscription":
        return attr === "id" ? `projects/${this.project(blk)}/subscriptions/${n}` : undefined;
      case "google_storage_bucket":
        return attr === "id" ? n : attr === "url" ? `gs://${n}` : undefined;
      default:
        return undefined;
    }
  }

  private call(name: string, args: Expr[]): Val {
    if (name === "__index") {
      const base = this.eval(args[0]);
      const path = (args[1] as { v: Val }).v as unknown as (string | number)[];
      return this.index(base, path);
    }
    const vs = args.map((a) => this.eval(a));
    const s0 = scalarStr(vs[0]);
    switch (name) {
      case "jsonencode":
        return fullyKnown(vs[0]) ? JSON.stringify(vs[0]) : undefined;
      case "jsondecode":
        try {
          return isStr(vs[0]) ? (JSON.parse(vs[0]) as Val) : undefined;
        } catch {
          return undefined;
        }
      case "tostring":
        return s0;
      case "lower":
        return s0?.toLowerCase();
      case "upper":
        return s0?.toUpperCase();
      case "trimspace":
        return s0?.trim();
      case "coalesce":
        return vs.find((v) => v !== undefined && v !== null && v !== "");
      case "join": {
        const sep = scalarStr(vs[0]);
        const list = vs.slice(1).flatMap((v) => (Array.isArray(v) ? v : [undefined]));
        const strs = list.map(scalarStr);
        return sep !== undefined && strs.every((x) => x !== undefined) ? strs.join(sep) : undefined;
      }
      case "format": {
        if (s0 === undefined) return undefined;
        let k = 1;
        let ok = true;
        const out = s0.replace(/%%|%[sdv]/g, (t) => {
          if (t === "%%") return "%";
          const v = scalarStr(vs[k++]);
          if (v === undefined) ok = false;
          return v ?? "";
        });
        return ok ? out : undefined;
      }
      default:
        return undefined;
    }
  }
}

// ------------------------------------------------------------------ workload env

/** Folder/file names too generic to identify a workload. */
const GENERIC = new Set([
  "src", "app", "apps", "lib", "pkg", "cmd", "internal", "main", "java", "services", "service", "packages", "server", "api",
  "dist", "build", "out", "target", "bin", "lambda", "lambdas", "function", "functions", "handler", "handlers", "index",
  "infra", "terraform", "modules", "module", "deploy", "deployment", "code", "package", "bootstrap", "latest", "zip",
]);

function pathNames(p: string | undefined): string[] {
  if (!p) return [];
  const out: string[] = [];
  // image_uri: <registry>/<repo>:<tag> -> repo
  const segs = p.split(/[\\/]/).filter((x) => x && x !== "." && x !== "..");
  for (let i = 0; i < segs.length; i++) {
    let s = segs[i];
    if (i === segs.length - 1) s = s.replace(/[:@].*$/, "").replace(/\.[A-Za-z0-9]+$/, "");
    if (s.length >= 3 && !GENERIC.has(s.toLowerCase()) && !s.includes(".")) out.push(s);
  }
  return out;
}

function sub(b: Body, type: string): Block[] {
  return b.blocks.filter((x) => x.type === type);
}

interface EnvCtx {
  ev: Evaluator;
  file: string;
  out: TfEntry[];
}

function pushEnv(c: EnvCtx, key: string | undefined, v: Val, line: number, scope: string[]) {
  const value = scalarStr(v);
  if (!key || value === undefined || value === "" || !/^[A-Za-z_][A-Za-z0-9_.-]*$/.test(key)) return;
  c.out.push({ key, value, file: c.file, line, scope: [...new Set(scope)].sort() });
}

/** `{ K = v, ... }` map attribute: per-item lines when it is an object literal. */
function envMap(c: EnvCtx, at: Attr | undefined, scope: string[]) {
  if (!at) return;
  if (at.expr.k === "obj") {
    for (const it of at.expr.items) pushEnv(c, scalarStr(c.ev.eval(it.key)), c.ev.eval(it.value), it.line, scope);
    return;
  }
  const v = c.ev.eval(at.expr);
  if (v && typeof v === "object" && !Array.isArray(v)) for (const [k, x] of Object.entries(v)) pushEnv(c, k, x, at.line, scope);
}

/** `env { name = "K" value = "v" }` blocks. */
function envBlocks(c: EnvCtx, container: Body, scope: string[]) {
  for (const e of sub(container, "env")) {
    if (e.body.blocks.some((x) => x.type === "value_source" || x.type === "value_from")) continue;
    const n = e.body.attrs.get("name");
    const v = e.body.attrs.get("value");
    if (n && v) pushEnv(c, scalarStr(c.ev.eval(n.expr)), c.ev.eval(v.expr), v.line, scope);
  }
}

function workloadEnv(c: EnvCtx, blk: Block): void {
  const [type, label] = blk.labels;
  const ev = c.ev;
  const lit = (b: Body, a: string) => {
    const at = b.attrs.get(a);
    return at ? scalarStr(ev.eval(at.expr)) : undefined;
  };
  const base = [label, lit(blk.body, nameAttrOf(type))].filter((x): x is string => !!x);
  switch (type) {
    case "aws_lambda_function": {
      ev.pathMode = true;
      const paths = ["filename", "source_dir", "handler", "image_uri", "s3_key"].flatMap((a) => {
        const v = lit(blk.body, a);
        return a === "handler" ? pathNames(v?.replace(/\.[^./]*$/, "")) : pathNames(v);
      });
      ev.pathMode = false;
      for (const env of sub(blk.body, "environment")) envMap(c, env.body.attrs.get("variables"), [...base, ...paths]);
      return;
    }
    case "google_cloudfunctions_function":
      envMap(c, blk.body.attrs.get("environment_variables"), base);
      return;
    case "google_cloudfunctions2_function":
      for (const sc of sub(blk.body, "service_config")) envMap(c, sc.body.attrs.get("environment_variables"), base);
      return;
    case "azurerm_linux_function_app":
    case "azurerm_windows_function_app":
    case "azurerm_linux_web_app":
    case "azurerm_windows_web_app":
      envMap(c, blk.body.attrs.get("app_settings"), base);
      return;
    case "google_cloud_run_v2_service":
    case "google_cloud_run_v2_job":
    case "google_cloud_run_service":
    case "azurerm_container_app": {
      const tpls = sub(blk.body, "template").flatMap((t) => (type === "google_cloud_run_service" ? sub(t.body, "spec") : type === "google_cloud_run_v2_job" ? [t, ...sub(t.body, "template")] : [t]));
      for (const t of tpls)
        for (const ct of [...sub(t.body, "containers"), ...sub(t.body, "container")]) {
          const cn = lit(ct.body, "name");
          envBlocks(c, ct.body, cn ? [...base, cn] : base);
        }
      return;
    }
    case "aws_ecs_task_definition": {
      const at = blk.body.attrs.get("container_definitions");
      if (!at) return;
      let v = ev.eval(at.expr);
      if (typeof v === "string") {
        try {
          v = JSON.parse(v) as Val;
        } catch {
          return;
        }
      }
      if (!Array.isArray(v)) return;
      for (const cd of v) {
        if (!cd || typeof cd !== "object" || Array.isArray(cd)) continue;
        const cn = scalarStr(cd.name);
        const envs = cd.environment;
        if (!Array.isArray(envs)) continue;
        for (const e of envs) {
          if (!e || typeof e !== "object" || Array.isArray(e)) continue;
          pushEnv(c, scalarStr(e.name), e.value, at.line, cn ? [...base, cn] : base);
        }
      }
      return;
    }
  }
}

// ------------------------------------------------------------------ entry point

/** Read all Terraform modules (one per directory) into config entries + bindings. */
export function readTerraform(files: TfFile[]): TfResult {
  const mods = new Map<string, { tf: TfFile[]; tfvars: TfFile[] }>();
  for (const f of files) {
    if (/(^|[\\/])\.terraform[\\/]/.test(f.abs)) continue;
    const d = dirname(f.abs);
    if (!mods.has(d)) mods.set(d, { tf: [], tfvars: [] });
    const b = basename(f.abs);
    if (/\.tf$/i.test(b)) mods.get(d)!.tf.push(f);
    else if (b === "terraform.tfvars" || /\.auto\.tfvars$/.test(b)) mods.get(d)!.tfvars.push(f);
  }
  const entries: TfEntry[] = [];
  const bindings: IacBinding[] = [];
  for (const d of [...mods.keys()].sort()) {
    const { tf, tfvars } = mods.get(d)!;
    if (!tf.length) continue;
    const m: Module = { vars: new Map(), tfvars: new Map(), locals: new Map(), outputs: new Map(), resources: new Map(), data: new Map(), providers: [], blocks: [] };
    for (const f of [...tfvars].sort((a, b) => (a.rel < b.rel ? -1 : 1)))
      for (const [k, at] of parseTfvars(f.text, f.rel)) m.tfvars.set(k, at); // later (lexical) files override
    const perFile: { f: TfFile; blocks: Block[] }[] = [];
    for (const f of [...tf].sort((a, b) => (a.rel < b.rel ? -1 : 1))) {
      const blocks = parseHclBlocks(f.text, f.rel);
      perFile.push({ f, blocks });
      for (const b of blocks) {
        m.blocks.push(b);
        const [l0, l1] = b.labels;
        if (b.type === "variable" && l0) {
          const def = b.body.attrs.get("default");
          if (def && !m.vars.has(l0)) m.vars.set(l0, def);
        } else if (b.type === "locals") {
          for (const [k, at] of b.body.attrs) if (!m.locals.has(k)) m.locals.set(k, at);
        } else if (b.type === "output" && l0) {
          const v = b.body.attrs.get("value");
          if (v && !m.outputs.has(l0)) m.outputs.set(l0, { attr: v, file: f.rel });
        } else if (b.type === "resource" && l0 && l1) {
          if (!m.resources.has(`${l0}.${l1}`)) m.resources.set(`${l0}.${l1}`, b);
        } else if (b.type === "data" && l0 && l1) {
          if (!m.data.has(`${l0}.${l1}`)) m.data.set(`${l0}.${l1}`, b);
        } else if (b.type === "provider") m.providers.push(b);
      }
    }
    const ev = new Evaluator(m);
    for (const { f, blocks } of perFile) {
      const push = (name: string, v: Val, line: number) => {
        if (typeof v !== "string") return;
        entries.push({ key: name, value: v, file: f.rel, line });
      };
      for (const b of blocks) {
        const [l0, l1] = b.labels;
        if (b.type === "variable" && l0) {
          const at = m.tfvars.get(l0) ?? b.body.attrs.get("default");
          const def = b.body.attrs.get("default");
          // tfvars override the value; the evidence stays the variable's default line when it has one
          if (at) push(l0, ev.eval(at.expr), (def ?? at).line);
        } else if (b.type === "locals") {
          for (const at of b.body.attrs.values()) push(at.name, ev.eval(at.expr), at.line);
        } else if (b.type === "output" && l0) {
          const at = b.body.attrs.get("value");
          if (at) push(l0, ev.eval(at.expr), at.line);
        } else if (b.type === "resource" && l0 && l1) {
          workloadEnv({ ev, file: f.rel, out: entries }, b);
          binding(ev, b, f.rel, bindings);
        }
      }
    }
  }
  return { entries, bindings };
}

function binding(ev: Evaluator, b: Block, file: string, out: IacBinding[]) {
  const [type] = b.labels;
  const get = (a: string) => {
    const at = b.body.attrs.get(a);
    return at ? scalarStr(ev.eval(at.expr)) : undefined;
  };
  if (type === "aws_lambda_event_source_mapping") {
    const src = get("event_source_arn");
    if (!src) return;
    const fn = get("function_name");
    out.push({ kind: "lambda-event-source", source: lastSegment(src), sourceValue: src, ...(fn ? { target: lastSegment(fn) } : {}), file, line: b.line });
  } else if (type === "aws_sns_topic_subscription") {
    const topic = get("topic_arn");
    if (!topic) return;
    const protocol = get("protocol");
    const endpoint = get("endpoint");
    out.push({
      kind: "sns-subscription",
      source: lastSegment(topic),
      sourceValue: topic,
      ...(endpoint && protocol && /^(sqs|lambda|firehose)$/.test(protocol) ? { target: lastSegment(endpoint) } : {}),
      ...(protocol ? { protocol } : {}),
      ...(endpoint ? { endpoint } : {}),
      file,
      line: b.line,
    });
  }
}
