/**
 * Serverless Framework services (serverless.yml / .yaml / .json, also serverless.<env>.yml; provider aws).
 *
 * `functions.<fn>.events`:
 *   http, httpApi    `http:<METHOD>:<path>` -> service ("GET /x", "*", `{ method, path }`); a custom domain base path
 *                    (`custom.customDomain.basePath`, `provider.apiGateway.basePath`) is prepended when the file has one
 *   sqs, sns, stream (kinesis | dynamodb), eventBridge, cloudwatchEvent, s3, msk, kafka, rabbitmq, activemq
 *                    `<source> --consumes--> service`; DynamoDB streams use the table's id `db:dynamodb:<table>`
 *   schedule and every other event type are ignored
 * `resources` (one map, or a list of maps) is walked like a CloudFormation template (iac-cloudformation.ts), so ARNs may
 * reference it, and its subscriptions, event-source mappings and rules may reference the functions.
 *
 * Variables: `${self:a.b}`, `${opt:x}`, `${env:X}` (config resolver), `${sls:stage}`, `${param:x}`, `${file(x.yml):a.b}` (YAML
 * and JSON files of the scan), nested and with `, default` fallbacks; reference cycles end as unresolved. Values
 * that a deployment can override (stage, options, env, fallbacks) are `inferred`; `self:` and `file()` literals are `exact`.
 *
 * serverless.ts / .js configurations are programs and are not evaluated: reported in `unresolved`.
 */
import { basename, dirname, resolve } from "node:path";
import { Out, arnName, asList, entries, flat, get, handlerOwner, hasFile, isGenerated, lit, parseYaml, problemsOf, slice, unknown, withNote, type Owner, type Source, type Text, type Y } from "./iac-shared.js";
import { Template } from "./iac-cloudformation.js";
import { applyConfigHit, type Resolved } from "./ts-shared.js";
import type { ExtractContext, ExtractResult, Extractor } from "./types.js";

const CONFIG_FILE = /^serverless(?:[.-]\w+)*\.(?:ya?ml|json)$/i;
const CODE_CONFIG = /^serverless\.(?:[cm]?[jt]s)$/i;

/** Split at top-level occurrences of `sep`, outside quotes, parentheses and nested `${}`. */
function splitTop(s: string, sep: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let quote = "";
  let from = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quote) {
      if (c === quote) quote = "";
    } else if (c === "'" || c === '"') quote = c;
    else if (c === "(" || c === "{") depth++;
    else if (c === ")" || c === "}") depth--;
    else if (c === sep && depth === 0) {
      out.push(s.slice(from, i));
      from = i + 1;
    }
  }
  return [...out, s.slice(from)].map((x) => x.trim());
}

/** Literal and `${..}` segments of a string; a variable needs a `type:` prefix, so CloudFormation's `${X}` stays literal. */
function segments(s: string): (string | { v: string })[] {
  const out: (string | { v: string })[] = [];
  let text = "";
  for (let i = 0; i < s.length; ) {
    if (s.startsWith("${", i)) {
      let depth = 0;
      let j = i + 1;
      for (; j < s.length; j++) {
        if (s[j] === "{") depth++;
        else if (s[j] === "}" && --depth === 0) break;
      }
      const inner = s.slice(i + 2, j);
      if (j < s.length && /^\s*(?:file\s*\(|[A-Za-z][\w-]*(?:\([^)]*\))?:(?!:))/.test(inner)) {
        if (text) out.push(text);
        text = "";
        out.push({ v: inner.trim() });
        i = j + 1;
        continue;
      }
    }
    text += s[i++];
  }
  if (text) out.push(text);
  return out;
}

/** A resolved variable: a value node or text, or the reason it is unknown. */
type Got = { y?: Y; text?: Text; notes?: string[]; problem?: string };

class Vars {
  private busy = new Set<string>();
  private budget = 200_000;
  private files = new Map<string, Y | undefined>();

  constructor(
    private ctx: ExtractContext,
    private file: string,
    private root: Y,
  ) {}

  /** The value itself, or what it stands for when it is a single variable. Notes of a structure are dropped. */
  node(y: Y | undefined): Y | undefined {
    if (y?.s === undefined || !y.s.includes("${")) return y;
    const seg = segments(y.s);
    if (seg.length !== 1 || typeof seg[0] === "string") return y;
    const got = this.variable(seg[0].v);
    // scalars stay variables: text() keeps how they were obtained
    return got.y && got.y.s === undefined ? { ...got.y, loc: got.y.loc } : y;
  }

  text(y: Y): Text {
    return this.string(y.s ?? "");
  }

  private string(s: string): Text {
    return segments(s).flatMap((seg) => {
      if (typeof seg === "string") return lit(seg);
      const got = this.variable(seg.v);
      if (got.problem) return unknown(seg.v.split(",")[0], got.problem);
      const t = got.text ?? (got.y?.s !== undefined ? this.nested(seg.v, () => this.string(got.y!.s!)) : unknown(seg.v, `\${${seg.v}} is not a string`));
      return (got.notes ?? []).reduce(withNote, t);
    });
  }

  private nested(key: string, fn: () => Text): Text {
    if (this.busy.has(key) || this.budget-- <= 0) return unknown(key, `circular variable \${${key}}`);
    this.busy.add(key);
    try {
      return fn();
    } finally {
      this.busy.delete(key);
    }
  }

  /** First alternative of `a, b, 'default'` that resolves. */
  private variable(expr: string): Got {
    if (this.budget-- <= 0) return { problem: "variable expression too large" };
    const problems: string[] = [];
    for (const [i, alt] of splitTop(expr, ",").entries()) {
      const got = this.address(alt);
      if (got.problem) {
        problems.push(got.problem);
        continue;
      }
      // a value that is itself an unresolvable variable falls through to the default
      if (got.y?.s?.includes("${")) {
        const t = this.nested(alt, () => this.string(got.y!.s!));
        if (problemsOf(t).length) {
          problems.push(...problemsOf(t));
          continue;
        }
        got.y = undefined;
        got.text = t;
      }
      return i > 0 ? { ...got, notes: [...(got.notes ?? []), `fallback of \${${splitTop(expr, ",")[0]}}`] } : got;
    }
    return { problem: [...new Set(problems)].join("; ") || `\${${expr}} is empty` };
  }

  private address(raw: string): Got {
    const quoted = /^(['"])(.*)\1$/s.exec(raw);
    if (quoted) return { text: this.string(quoted[2]) };
    if (/^(?:-?\d+(?:\.\d+)?|true|false)$/.test(raw)) return { text: lit(raw) };
    const inner = this.string(raw);
    const bad = problemsOf(inner);
    if (bad.length) return { problem: bad.join("; ") };
    const notes = inner.flatMap((p) => p.notes ?? []);
    const got = this.plain(flat(inner).trim());
    return got.problem ? got : { ...got, notes: [...notes, ...(got.notes ?? [])] };
  }

  private plain(a: string): Got {
    const file = /^file\s*\(([^)]*)\)(?::(.*))?$/s.exec(a);
    if (file) {
      const doc = this.include(file[1].trim().replace(/^(['"])(.*)\1$/, "$2"));
      if (!doc) return { problem: `file(${file[1].trim()}) is not a YAML or JSON file of the scan` };
      return this.pick(doc, file[2] ?? "", a);
    }
    const m = /^([A-Za-z][\w-]*)(?:\([^)]*\))?:(.*)$/s.exec(a);
    if (!m) return { problem: `\${${a}} is not supported` };
    const [, kind, key] = m;
    switch (kind) {
      case "self": {
        const got = this.pick(this.root, key, a);
        if (key === "provider.stage") return got.problem ? this.stage() : { ...got, notes: ["provider.stage"] };
        return got;
      }
      case "sls":
        return key === "stage" ? this.stage() : { problem: `\${${a}} is only known at deployment` };
      case "opt":
        return { problem: `option --${key} has no default` };
      case "param": {
        for (const k of ["default", ...entries(get(this.root, "params")).map(([s]) => s)]) {
          const y = get(this.root, "params", k, key);
          if (y) return { y, notes: [`param ${key} of stage ${k}`] };
        }
        return { problem: `param ${key} is not defined in the file` };
      }
      case "env": {
        const r: Resolved = { text: "", notes: [], problems: [], evidence: [] };
        if (!applyConfigHit(this.ctx, r, key, this.file, (f) => `env ${key} from ${f}`)) return { problem: `unresolved env var: ${key}` };
        return { text: [{ t: r.text, notes: r.notes, evidence: r.evidence }] };
      }
      default:
        return { problem: `\${${a}} is only known at deployment` };
    }
  }

  private stage(): Got {
    const y = get(this.root, "provider", "stage");
    return y?.s ? { y, notes: ["provider.stage"] } : { text: lit("dev"), notes: ["default stage dev"] };
  }

  private pick(from: Y, path: string, label: string): Got {
    let y: Y | undefined = from;
    for (const k of path.split(".").filter(Boolean)) {
      y = this.guarded(y);
      y = y?.l ? y.l[Number(k)] : get(y, k);
    }
    return y && (y.s !== undefined || y.m || y.l) ? { y } : { problem: `\${${label}} is not defined` };
  }

  /** node() while walking a path, where a cycle can pass through structures. */
  private guarded(y: Y | undefined): Y | undefined {
    const key = `node ${y?.s ?? ""}`;
    if (y?.s === undefined) return y;
    if (this.busy.has(key)) return undefined;
    this.busy.add(key);
    try {
      return this.node(y);
    } finally {
      this.busy.delete(key);
    }
  }

  private include(path: string): Y | undefined {
    const abs = resolve(dirname(this.file), path);
    if (!this.files.has(abs)) {
      let doc: Y | undefined;
      if (/\.(?:ya?ml|json)$/i.test(abs) && hasFile(this.ctx, abs)) {
        try {
          doc = parseYaml(this.ctx, abs, this.ctx.readText(abs))?.[0];
        } catch {
          doc = undefined;
        }
      }
      this.files.set(abs, doc);
    }
    return this.files.get(abs);
  }
}

/** CloudFormation logical id the framework gives a function: `create-order` -> `CreateDashorderLambdaFunction`. */
const logicalId = (fn: string) => {
  const n = fn.replace(/-/g, "Dash").replace(/_/g, "Underscore");
  return n.charAt(0).toUpperCase() + n.slice(1) + "LambdaFunction";
};

function scanService(ctx: ExtractContext, file: string, root: Y, out: Out) {
  const vars = new Vars(ctx, file, root);
  const base = dirname(file);
  const node = (y: Y | undefined) => vars.node(y);
  const child = (y: Y | undefined, ...path: string[]) => {
    y = node(y);
    for (const k of path) y = node(get(y, k));
    return y;
  };
  const list = (y: Y | undefined) => asList(node(y)).map((x) => node(x)!);

  const functions = new Map<string, Y>();
  for (const part of list(child(root, "functions"))) {
    if (part.s !== undefined) out.gap(part.loc, `functions not statically resolvable: ${problemsOf(vars.text(part)).join("; ") || part.s}`);
    for (const [name, raw] of entries(part)) {
      const fn = node(raw)!;
      if (fn.m) functions.set(name, fn);
      else if (fn.s !== undefined) out.gap(fn.loc, `function ${name} not statically resolvable: ${problemsOf(vars.text(fn)).join("; ") || fn.s}`);
    }
  }
  const owners = new Map<string, Owner>();
  const byLogicalId = new Map<string, Owner>();
  for (const [name, fn] of functions) {
    const h = child(fn, "handler");
    const t = h ? vars.text(h) : [];
    const o = handlerOwner(ctx, file, base, h && !problemsOf(t).length ? flat(t) : undefined);
    owners.set(name, o);
    byLogicalId.set(logicalId(name), o);
  }

  const resources = list(child(root, "resources")).map((r) => child(r, "Resources"));
  const tpl = new Template(ctx, file, root, resources, { node, scalar: (y) => vars.text(y), owner: (id) => byLogicalId.get(id) });
  const text = (y: Y | undefined) => tpl.text(y);

  const domain = child(root, "custom", "customDomain");
  const basePath = (kind: "http" | "httpApi"): Text => {
    const y = child(domain, "basePath") ?? child(domain, kind === "http" ? "rest" : "http", "basePath") ?? child(root, "provider", "apiGateway", "basePath");
    if (!y) return [];
    const t = text(y);
    return flat(t) === "(none)" || flat(t) === "" ? [] : [...lit("/"), ...t];
  };

  const route = (kind: "http" | "httpApi", v: Y, owner: Owner, loc: Y["loc"]) => {
    let method = "ANY";
    let path: Text;
    if (v.s !== undefined) {
      const t = text(v);
      const m = /^\s*([A-Za-z]+|\*)\s+(?=\S)/.exec(flat(t));
      if (m) method = m[1];
      path = m ? slice(t, m[0].length) : flat(t).trim() === "*" ? lit("/*") : t;
    } else {
      const mt = child(v, "method");
      if (mt) method = flat(text(mt));
      const p = child(v, "path");
      path = text(p);
      if (flat(path).trim() === "*") path = lit("/*");
    }
    if (!/^(?:\*|[A-Za-z]+)$/.test(method)) method = "ANY";
    // nothing of the path is known: no route, only a report (the base path alone would claim every route)
    if (problemsOf(path).length && !path.some((x) => !x.problem && /[^/\s]/.test(x.t))) return out.gap(loc, `route path not statically resolvable: ${problemsOf(path).join("; ")}`);
    out.route(method, [...basePath(kind), ...lit("/"), ...path], owner, loc);
  };

  const consumeEach = (system: Source, names: Y | undefined, svc: string, loc: Y["loc"]) => {
    for (const n of names ? list(names) : [undefined]) out.consume(system, text(n), svc, loc);
  };

  const event = (type: string, v: Y, owner: Owner, loc: Y["loc"]) => {
    const svc = owner.service;
    const isMap = v.m !== undefined && ![...v.m.keys()].some((k) => k === "Ref" || k.startsWith("Fn::"));
    const arn = isMap ? child(v, "arn") : v;
    switch (type) {
      case "http":
      case "httpApi":
        route(type, v, owner, loc);
        break;
      case "sqs":
        tpl.consumeArn(out, arn, "sqs", svc, loc);
        break;
      case "sns": {
        const topic = isMap ? child(v, "topicName") : undefined;
        if (topic) out.consume("sns", text(topic), svc, loc);
        else tpl.consumeArn(out, arn, "sns", svc, loc);
        break;
      }
      case "stream": {
        const kind = child(v, "type")?.s;
        tpl.consumeArn(out, arn, kind === "dynamodb" || (!kind && /dynamo|table/i.test(flat(text(arn)))) ? "dynamodb" : "kinesis", svc, loc);
        break;
      }
      case "eventBridge":
        if (isMap && child(v, "schedule") && !child(v, "pattern")) break;
        if (isMap) tpl.bus(out, child(v, "eventBus"), svc, loc);
        break;
      case "cloudwatchEvent":
        tpl.bus(out, undefined, svc, loc);
        break;
      case "s3": {
        const bucket = isMap ? child(v, "bucket") : v;
        const key = bucket ? text(bucket) : undefined;
        const named = key && child(root, "provider", "s3", flat(key), "name");
        out.consume("s3", named ? text(named) : key ? arnName(key).name : text(undefined), svc, loc);
        break;
      }
      case "msk":
      case "kafka":
        consumeEach("kafka", child(v, "topic"), svc, loc);
        break;
      case "rabbitmq":
        consumeEach("rabbitmq", child(v, "queue"), svc, loc);
        break;
      case "activemq":
        consumeEach("jms", child(v, "queue"), svc, loc);
        break;
    }
  };

  for (const [name, fn] of functions) {
    const owner = owners.get(name)!;
    const events = child(fn, "events");
    if (events?.s !== undefined) out.gap(events.loc, `events of function ${name} not statically resolvable: ${problemsOf(vars.text(events)).join("; ") || events.s}`);
    for (const ev of list(events)) {
      for (const [type, raw] of entries(ev)) event(type, node(raw)!, owner, ev.loc);
    }
  }
  tpl.walk(out);
}

export const iacServerlessExtractor: Extractor = {
  name: "iac-serverless",
  extract(ctx: ExtractContext): ExtractResult {
    const out = new Out();
    for (const file of ctx.files) {
      const base = basename(file);
      const code = CODE_CONFIG.test(base);
      if ((!code && !CONFIG_FILE.test(base)) || isGenerated(ctx.relPath(file))) continue;
      let text: string;
      try {
        text = ctx.readText(file);
      } catch {
        continue;
      }
      const top = { repo: ctx.repo, file: ctx.relPath(file), line: 1, column: 1 };
      if (code) {
        if (/\bprovider\b/.test(text) && /\bservice\b/.test(text)) {
          out.filesScanned++;
          out.gap(top, `${base} is a program and is not evaluated; its routes and triggers are missing (use serverless.yml or .json)`);
        }
        continue;
      }
      if (!/\bprovider\b/.test(text)) continue;
      const root = parseYaml(ctx, file, text)?.[0];
      if (!root) {
        out.filesScanned++;
        out.gap(top, "Serverless configuration could not be parsed");
        continue;
      }
      const provider = get(root, "provider");
      if (!provider || !(get(root, "service") || get(root, "functions"))) continue;
      out.filesScanned++;
      const cloud = provider.s !== undefined && !provider.s.includes("${") ? provider.s : get(provider, "name")?.s;
      if (cloud !== undefined && cloud !== "aws" && !cloud.includes("${")) {
        out.gap(provider.loc, `Serverless provider ${cloud} is not supported; its routes and triggers are missing`);
        continue;
      }
      scanService(ctx, file, root, out);
    }
    return out.result();
  },
};
