/**
 * AWS CloudFormation and SAM templates (YAML with short-form tags, JSON).
 *
 * A template is recognized by content, never by name: `AWSTemplateFormatVersion`, a SAM `Transform`, or `Resources`
 * whose `Type`s start with `AWS::`. Output of the CDK, SAM and Serverless CLIs (cdk.out, .aws-sam, .serverless) is skipped.
 *
 * Routes (`http:<METHOD>:<path>` -> service of the function):
 *   AWS::Serverless::Function Events Api / HttpApi; AWS::Serverless::Api / HttpApi and AWS::ApiGateway::RestApi /
 *   AWS::ApiGatewayV2::Api with an inline OpenAPI body; AWS::ApiGatewayV2::Route (RouteKey, not WebSocket APIs);
 *   AWS::ApiGateway::Method (path from its AWS::ApiGateway::Resource chain, MOCK integrations skipped).
 * Consumers (`<source> --consumes--> service`):
 *   Function Events SQS, SNS, Kinesis, DynamoDB, S3, EventBridgeRule / CloudWatchEvent, MSK, SelfManagedKafka, MQ;
 *   AWS::Lambda::EventSourceMapping; AWS::Events::Rule targets; AWS::SNS::Subscription and inline Topic subscriptions
 *   (protocol lambda; protocol sqs gives `queue:sns:<topic> --consumes--> queue:sqs:<queue>`).
 *   DynamoDB streams use the table's id, `db:dynamodb:<table>`. Schedules are ignored.
 *
 * Values: Ref, Fn::GetAtt, Sub, Join, Select, Split, FindInMap and If over the template's own parameters (their
 * defaults, `inferred`), mappings and resources. A resource without a name gets a generated one: its logical id is
 * used, `inferred`. ImportValue, deployment-time values (stack name, account) and parameters without a default are
 * unresolved: the edge goes to the `<dynamic>` node of its system.
 */
import { dirname, join } from "node:path";
import { Out, arnName, asList, entries, flat, get, handlerOwner, isGenerated, lit, parseYaml, problemsOf, slice, unknown, withNote, type Owner, type Source, type Text, type Y } from "./iac-shared.js";
import type { ExtractContext, ExtractResult, Extractor } from "./types.js";

/** Resource type -> name property, ARN service and ARN resource prefix. `ref` is what `Ref` returns. */
const NAMED: Record<string, { prop: string; svc: string; prefix?: string; ref: "arn" | "name" | "url" }> = {
  "AWS::SQS::Queue": { prop: "QueueName", svc: "sqs", ref: "url" },
  "AWS::SNS::Topic": { prop: "TopicName", svc: "sns", ref: "arn" },
  "AWS::Kinesis::Stream": { prop: "Name", svc: "kinesis", prefix: "stream/", ref: "name" },
  "AWS::DynamoDB::Table": { prop: "TableName", svc: "dynamodb", prefix: "table/", ref: "name" },
  "AWS::DynamoDB::GlobalTable": { prop: "TableName", svc: "dynamodb", prefix: "table/", ref: "name" },
  "AWS::Serverless::SimpleTable": { prop: "TableName", svc: "dynamodb", prefix: "table/", ref: "name" },
  "AWS::Events::EventBus": { prop: "Name", svc: "events", prefix: "event-bus/", ref: "name" },
  "AWS::S3::Bucket": { prop: "BucketName", svc: "s3", ref: "name" },
};
const NAME_ATTRS = new Set(["QueueName", "TopicName", "Name"]);
const FUNCTION_TYPES = new Set(["AWS::Serverless::Function", "AWS::Lambda::Function"]);
const METHODS = /^(?:get|post|put|patch|delete|head|options|any|x-amazon-apigateway-any-method)$/i;

export interface TemplateHooks {
  /** Expand template-language scalars (Serverless `${self:..}`) before CloudFormation sees them. */
  scalar?: (y: Y) => Text;
  /** Replace a whole value (Serverless `${file(..)}`). */
  node?: (y: Y | undefined) => Y | undefined;
  /** Function by logical id, when it is not a resource of the template. */
  owner?: (logicalId: string) => Owner | undefined;
}

/** One template: evaluates values and walks its resources. */
export class Template {
  readonly resources = new Map<string, Y>();
  private busy = new Set<string>();
  private budget = 200_000;
  private owners = new Map<string, Owner>();

  constructor(
    private ctx: ExtractContext,
    private file: string,
    private root: Y,
    resourceMaps: (Y | undefined)[],
    private hooks: TemplateHooks = {},
  ) {
    for (const m of resourceMaps) for (const [k, v] of entries(this.n(m))) if (get(v, "Type")?.s) this.resources.set(k, v);
  }

  private n(y: Y | undefined): Y | undefined {
    return this.hooks.node ? this.hooks.node(y) : y;
  }
  at(y: Y | undefined, ...path: string[]): Y | undefined {
    y = this.n(y);
    for (const k of path) y = this.n(get(y, k));
    return y;
  }
  list(y: Y | undefined): Y[] {
    return asList(this.n(y)).map((x) => this.n(x)!);
  }
  type(id: string): string | undefined {
    return get(this.resources.get(id), "Type")?.s;
  }
  private prop(id: string, ...path: string[]): Y | undefined {
    return this.at(this.resources.get(id), "Properties", ...path);
  }

  // ---------------------------------------------------------------- values

  private guard(key: string, fn: () => Text): Text {
    if (this.busy.has(key) || this.budget-- <= 0) return unknown(key, `circular reference at ${key}`);
    this.busy.add(key);
    try {
      return fn();
    } finally {
      this.busy.delete(key);
    }
  }

  text(input: Y | undefined): Text {
    const y = this.n(input);
    if (!y) return unknown("value", "value is missing");
    if (this.budget-- <= 0) return unknown("value", "expression too large");
    if (y.s !== undefined) return this.hooks.scalar ? this.hooks.scalar(y) : lit(y.s);
    if (y.m?.size !== 1) return unknown("value", "not a string value");
    const [fn, arg] = [...y.m][0];
    const args = this.list(arg);
    switch (fn) {
      case "Ref":
        return this.ref(arg.s ?? "");
      case "Fn::GetAtt": {
        const path = arg.l ? args.map((a) => flat(this.text(a))) : (arg.s ?? "").split(/\.(.*)/s);
        return this.att(path[0] ?? "", path[1] ?? "");
      }
      case "Fn::Sub": {
        const tpl = arg.l ? args[0] : arg;
        return this.sub(tpl ? this.text(tpl) : [], arg.l ? args[1] : undefined);
      }
      case "Fn::Join": {
        const sep = flat(this.text(args[0]));
        return this.list(args[1]).flatMap((p, i) => [...(i ? lit(sep) : []), ...this.text(p)]);
      }
      case "Fn::Select": {
        const i = Number(flat(this.text(args[0])));
        const from = this.n(args[1]);
        const split = this.n(get(from, "Fn::Split"));
        if (split) return this.split(split)[i] ?? unknown("select", "Fn::Select index out of range");
        const item = from?.l?.[i];
        return item ? this.text(item) : unknown("select", "Fn::Select is not resolvable");
      }
      case "Fn::FindInMap": {
        const keys = args.slice(0, 3).map((a) => this.text(a));
        const problems = keys.flatMap(problemsOf);
        if (problems.length) return unknown("mapping", `Fn::FindInMap key: ${problems.join("; ")}`);
        const hit = this.at(this.root, "Mappings", ...keys.map(flat));
        if (!hit) return unknown("mapping", `no mapping ${keys.map(flat).join(".")}`);
        const notes = keys.flat().flatMap((p) => p.notes ?? []);
        return notes.reduce(withNote, this.text(hit));
      }
      case "Fn::If": {
        const real = args.slice(1).filter((a) => get(a, "Ref")?.s !== "AWS::NoValue").map((a) => this.text(a));
        if (real.length === 1) return withNote(real[0], `condition ${args[0]?.s ?? ""} assumed`);
        if (real.length === 2 && flat(real[0]) === flat(real[1])) return real[0];
        return unknown("condition", `value depends on condition ${args[0]?.s ?? ""}`);
      }
      case "Fn::ImportValue":
        return unknown("import", "Fn::ImportValue of another stack");
      default:
        return unknown("value", `${fn} is not resolvable`);
    }
  }

  private split(arg: Y): Text[] {
    const [sepY, valueY] = this.list(arg);
    const sep = flat(this.text(sepY));
    const value = valueY ? this.text(valueY) : [];
    const s = flat(value);
    if (!sep) return [value];
    const out: Text[] = [];
    let from = 0;
    for (let i = s.indexOf(sep); i >= 0; i = s.indexOf(sep, from)) {
      out.push(slice(value, from, i));
      from = i + sep.length;
    }
    return [...out, slice(value, from)];
  }

  /** `${X}` / `${X.Attr}` in the literal pieces of a Fn::Sub string; `${!X}` is an escaped `${X}`. */
  private sub(tpl: Text, vars: Y | undefined): Text {
    return tpl.flatMap((piece) => {
      if (piece.problem) return [piece];
      const out: Text = [];
      let last = 0;
      for (const m of piece.t.matchAll(/\$\{(!?)([^}]*)\}/g)) {
        if (m.index > last) out.push({ ...piece, t: piece.t.slice(last, m.index) });
        last = m.index + m[0].length;
        const name = m[2].trim();
        if (m[1]) out.push({ ...piece, t: "${" + name + "}" });
        else {
          const v = this.at(vars, name);
          const dot = name.indexOf(".");
          out.push(...(v ? this.text(v) : dot > 0 ? this.att(name.slice(0, dot), name.slice(dot + 1)) : this.ref(name)));
        }
      }
      if (last < piece.t.length) out.push({ ...piece, t: piece.t.slice(last) });
      return out;
    });
  }

  private ref(name: string): Text {
    if (this.resources.has(name)) return this.resource(name, "Ref");
    const p = this.at(this.root, "Parameters", name);
    if (p) {
      const dflt = get(p, "Default");
      if (dflt?.s === undefined || dflt.s === "") return unknown(name, `parameter ${name} has no default`);
      if (/^AWS::SSM::Parameter::Value/.test(get(p, "Type")?.s ?? "")) return unknown(name, `parameter ${name} is read from SSM`);
      return [{ t: dflt.s, notes: [`default of parameter ${name}`] }];
    }
    if (name.startsWith("AWS::")) return unknown(name, `${name} is only known at deployment`);
    return unknown(name, `${name} is not defined in the template`);
  }

  private att(id: string, attr: string): Text {
    return this.resources.has(id) ? this.resource(id, attr) : unknown(id, `${id} is not defined in the template`);
  }

  private resource(id: string, attr: string): Text {
    const def = NAMED[this.type(id)!];
    if (!def) return unknown(id, `${attr === "Ref" ? "Ref" : `attribute ${attr}`} of ${id} (${this.type(id)}) is only known at deployment`);
    const name = this.name(id);
    const form = attr === "Ref" ? def.ref : NAME_ATTRS.has(attr) ? "name" : attr === "QueueUrl" ? "url" : /Arn$/.test(attr) ? "arn" : undefined;
    if (form === "name") return name;
    if (form === "url") return [...lit("https://sqs/"), ...name];
    if (form === "arn") return [...lit(`arn:aws:${def.svc}:::${def.prefix ?? ""}`), ...name, ...(attr === "StreamArn" ? lit("/stream/latest") : [])];
    return unknown(id, `attribute ${attr} of ${id} is only known at deployment`);
  }

  /** Physical name of a resource; its logical id when the name is generated. */
  private name(id: string): Text {
    const def = NAMED[this.type(id)!];
    const y = this.prop(id, def.prop);
    if (!y) return [{ t: id, notes: [`logical id ${id} (generated physical name)`] }];
    return this.guard(id, () => this.text(y));
  }

  // ---------------------------------------------------------------- functions

  /** Logical id a value refers to (Ref, GetAtt, Sub of an ARN or an API Gateway invocation URI). */
  target(y: Y | undefined): string | undefined {
    y = this.n(y);
    if (!y) return undefined;
    const direct = get(y, "Ref")?.s;
    if (direct) return direct;
    const ga = get(y, "Fn::GetAtt");
    if (ga) return ga.l ? this.n(ga.l[0])?.s : ga.s?.split(".")[0];
    const known = (id: string) => this.resources.has(id) || this.hooks.owner?.(id) !== undefined;
    const sub = get(y, "Fn::Sub");
    if (sub) {
      const s = sub.l ? this.n(sub.l[0])?.s : sub.s;
      const ids = [...(s ?? "").matchAll(/\$\{([A-Za-z0-9]+)(?:\.[^}]*)?\}/g)].map((m) => m[1]).filter(known);
      if (ids.length) return ids.find((i) => this.isFunction(i)) ?? ids[0];
      return sub.l ? entries(this.n(sub.l[1])).map(([, v]) => this.target(v)).find((x) => x !== undefined) : undefined;
    }
    const join = get(y, "Fn::Join");
    if (join) return this.list(this.n(join)?.l?.[1]).map((p) => this.target(p)).find((x) => x !== undefined && known(x));
    return undefined;
  }

  private isFunction(id: string): boolean {
    return FUNCTION_TYPES.has(this.type(id) ?? "") || this.hooks.owner?.(id) !== undefined;
  }

  /** Owner of the function a value refers to; the template's service when it is not one of its functions. */
  ownerOf(y: Y | undefined): Owner {
    let id = this.target(y);
    // an alias or version stands for its function
    if (id && /^AWS::Lambda::(?:Alias|Version)$/.test(this.type(id) ?? "")) id = this.target(this.prop(id, "FunctionName"));
    if (!id) {
      // `FunctionName: orders-worker`
      const name = y ? this.text(y) : [];
      if (y && !problemsOf(name).length) id = [...this.resources.keys()].find((k) => this.isFunction(k) && this.prop(k, "FunctionName") && flat(this.text(this.prop(k, "FunctionName"))) === flat(arnName(name).name));
    }
    return (id && this.functionOwner(id)) || { service: this.ctx.serviceOf(this.file) };
  }

  functionOwner(id: string): Owner | undefined {
    const hooked = this.hooks.owner?.(id);
    if (hooked) return hooked;
    if (!FUNCTION_TYPES.has(this.type(id) ?? "")) return undefined;
    let o = this.owners.get(id);
    if (!o) {
      const sam = this.type(id) === "AWS::Serverless::Function";
      const p = (k: string) => {
        const y = this.prop(id, k) ?? (sam ? this.at(this.root, "Globals", "Function", k) : undefined);
        const t = y ? this.text(y) : undefined;
        return t && !problemsOf(t).length ? flat(t) : undefined;
      };
      const base = dirname(this.file);
      const code = p(sam ? "CodeUri" : "Code");
      const docker = this.at(this.resources.get(id), "Metadata", "DockerContext")?.s;
      const dir = code ?? docker;
      const inline = this.prop(id, "InlineCode") ?? this.prop(id, "Code", "ZipFile");
      o = inline ? { service: this.ctx.serviceOf(this.file) } : handlerOwner(this.ctx, this.file, base, p("Handler"), dir && !/^[a-z0-9]+:\/\//i.test(dir) ? join(base, dir) : undefined);
      this.owners.set(id, o);
    }
    return o;
  }

  // ---------------------------------------------------------------- sources

  /** Consumer of an ARN; `hint` is the system when the ARN does not tell. */
  consumeArn(out: Out, arn: Y | undefined, hint: Source, service: string, loc: Y["loc"]) {
    const { service: svc, name } = arnName(this.text(arn));
    const system = svc === "sqs" || svc === "sns" || svc === "kinesis" || svc === "dynamodb" ? svc : hint;
    out.consume(system, name, service, loc);
  }

  bus(out: Out, bus: Y | undefined, service: string, loc: Y["loc"]) {
    out.consume("eventbridge", bus ? arnName(this.text(bus)).name : lit("default"), service, loc);
  }

  mq(out: Out, broker: Y | undefined, queues: Y | undefined, service: string, loc: Y["loc"], rabbit = false) {
    const id = this.target(broker);
    const engine = id ? this.prop(id, "EngineType")?.s : undefined;
    const isRabbit = rabbit || /rabbit/i.test(engine ?? "");
    const note = isRabbit || engine ? undefined : "broker engine not known, ActiveMQ assumed";
    for (const q of queues ? this.list(queues) : [undefined]) out.consume(isRabbit ? "rabbitmq" : "jms", this.text(q), service, loc, note);
  }

  kafka(out: Out, topics: Y | undefined, service: string, loc: Y["loc"]) {
    for (const t of topics ? this.list(topics) : [undefined]) out.consume("kafka", this.text(t), service, loc);
  }

  // ---------------------------------------------------------------- resources

  walk(out: Out) {
    for (const [id, r] of this.resources) {
      const type = this.type(id)!;
      const loc = r.loc;
      const p = (...k: string[]) => this.prop(id, ...k);
      switch (type) {
        case "AWS::Serverless::Function":
          for (const [, ev] of entries(p("Events"))) this.samEvent(out, id, this.n(ev)!);
          break;
        case "AWS::Lambda::EventSourceMapping": {
          const svc = this.ownerOf(p("FunctionName")).service;
          const arn = p("EventSourceArn");
          if (p("Topics")) this.kafka(out, p("Topics"), svc, loc);
          else if (p("Queues")) this.mq(out, arn, p("Queues"), svc, loc, hasVhost(p("SourceAccessConfigurations")));
          else this.consumeArn(out, arn, !p("StartingPosition") ? "sqs" : /dynamo|table/i.test(flat(this.text(arn))) ? "dynamodb" : "kinesis", svc, loc);
          break;
        }
        case "AWS::Events::Rule": {
          if (!p("EventPattern")) break; // schedule
          const services = new Set<string>();
          for (const t of this.list(p("Targets"))) {
            const fn = this.target(this.at(t, "Arn"));
            const owner = fn ? this.functionOwner(fn) : undefined;
            if (owner) services.add(owner.service);
          }
          for (const s of services) this.bus(out, p("EventBusName"), s, loc);
          break;
        }
        case "AWS::SNS::Subscription":
          this.subscription(out, p("TopicArn"), this.at(r, "Properties"), loc);
          break;
        case "AWS::SNS::Topic":
          for (const s of this.list(p("Subscription"))) this.subscription(out, { loc, m: new Map([["Ref", { s: id, loc }]]) }, s, s.loc);
          break;
        case "AWS::ApiGatewayV2::Route": {
          const api = this.target(p("ApiId"));
          if (api && this.prop(api, "ProtocolType")?.s?.toUpperCase() === "WEBSOCKET") break;
          const key = this.text(p("RouteKey"));
          const m = /^\s*([A-Za-z]+)\s+(?=\S)/.exec(flat(key));
          const integration = this.target(p("Target"));
          const owner = this.ownerOf(integration && this.type(integration) === "AWS::ApiGatewayV2::Integration" ? this.prop(integration, "IntegrationUri") : undefined);
          if (m) out.route(m[1], slice(key, m[0].length), owner, loc);
          else if (flat(key) === "$default" && api && this.type(api)) out.route("ANY", lit("/*"), owner, loc);
          else if (problemsOf(key).length) out.gap(loc, `route key not statically resolvable: ${problemsOf(key).join("; ")}`);
          break;
        }
        case "AWS::ApiGateway::Method": {
          if (p("Integration", "Type")?.s?.toUpperCase() === "MOCK") break;
          const path = this.restPath(p("ResourceId"));
          out.route(flat(this.text(p("HttpMethod"))), path, this.ownerOf(p("Integration", "Uri")), loc);
          break;
        }
        case "AWS::Serverless::Api":
        case "AWS::Serverless::HttpApi":
          this.openapi(out, p("DefinitionBody"), id);
          break;
        case "AWS::ApiGateway::RestApi":
        case "AWS::ApiGatewayV2::Api":
          this.openapi(out, p("Body"), id);
          break;
      }
    }
  }

  private samEvent(out: Out, fn: string, ev: Y) {
    const owner = this.functionOwner(fn)!;
    const svc = owner.service;
    const loc = ev.loc;
    const p = (k: string) => this.at(ev, "Properties", k);
    switch (get(ev, "Type")?.s) {
      case "Api":
        out.route(flat(this.text(p("Method"))), this.withBase(p("RestApiId"), this.text(p("Path"))), owner, loc);
        break;
      case "HttpApi":
        // without a path the event is the API's $default route
        out.route(p("Method") ? flat(this.text(p("Method"))) : "ANY", this.withBase(p("ApiId"), p("Path") && flat(this.text(p("Path"))) !== "$default" ? this.text(p("Path")) : lit("/*")), owner, loc);
        break;
      case "SQS":
        this.consumeArn(out, p("Queue"), "sqs", svc, loc);
        break;
      case "SNS":
        this.consumeArn(out, p("Topic"), "sns", svc, loc);
        break;
      case "Kinesis":
        this.consumeArn(out, p("Stream"), "kinesis", svc, loc);
        break;
      case "DynamoDB":
        this.consumeArn(out, p("Stream"), "dynamodb", svc, loc);
        break;
      case "S3":
        out.consume("s3", arnName(this.text(p("Bucket"))).name, svc, loc);
        break;
      case "EventBridgeRule":
      case "CloudWatchEvent":
        this.bus(out, p("EventBusName"), svc, loc);
        break;
      case "MSK":
      case "SelfManagedKafka":
        this.kafka(out, p("Topics"), svc, loc);
        break;
      case "MQ":
        this.mq(out, p("Broker"), p("Queues"), svc, loc, hasVhost(p("SourceAccessConfigurations")));
        break;
    }
  }

  /** Base path of a SAM API's custom domain, when the template declares exactly one. */
  private withBase(api: Y | undefined, path: Text): Text {
    const id = this.target(api);
    const base = id ? this.list(this.prop(id, "Domain", "BasePath")) : [];
    return base.length === 1 ? [...lit("/"), ...this.text(base[0]), ...lit("/"), ...path] : path;
  }

  private restPath(resourceId: Y | undefined): Text {
    const id = this.target(resourceId);
    if (id && /RestApi$|::Serverless::Api$/.test(this.type(id) ?? "")) return lit("/"); // RootResourceId
    if (!id || this.type(id) !== "AWS::ApiGateway::Resource") return [...lit("/"), ...unknown("resource", "API Gateway resource is not defined in the template")];
    return this.guard(id, () => [...this.restPath(this.prop(id, "ParentId")), ...lit("/"), ...this.text(this.prop(id, "PathPart"))]);
  }

  private subscription(out: Out, topic: Y | undefined, s: Y | undefined, loc: Y["loc"]) {
    const protocol = this.at(s, "Protocol")?.s;
    const endpoint = this.at(s, "Endpoint");
    const name = arnName(this.text(topic)).name;
    if (protocol === "lambda") {
      out.consume("sns", name, this.ownerOf(endpoint).service, loc);
    } else if (protocol === "sqs") {
      const q = out.source("sqs", arnName(this.text(endpoint)).name, loc);
      out.link("sns", name, q.node.id, loc, undefined, q);
    }
  }

  /** Inline OpenAPI body: each operation belongs to the function its integration calls. */
  private openapi(out: Out, body: Y | undefined, api: string) {
    for (const [path, ops] of entries(this.at(body, "paths"))) {
      if (!path.startsWith("/") && path !== "$default") continue;
      for (const [method, op] of entries(this.n(ops))) {
        if (!METHODS.test(method)) continue;
        const integration = this.at(op, "x-amazon-apigateway-integration");
        if (this.at(integration, "type")?.s?.toLowerCase() === "mock") continue;
        const self: Y = { loc: op.loc, m: new Map([["Ref", { s: api, loc: op.loc }]]) };
        out.route(method.startsWith("x-") ? "ANY" : method, this.withBase(self, lit(path === "$default" ? "/*" : path)), this.ownerOf(this.at(integration, "uri")), op.loc);
      }
    }
  }
}

const hasVhost = (y: Y | undefined) => asList(y).some((c) => get(c, "Type")?.s === "VIRTUAL_HOST");

const MAYBE = /AWSTemplateFormatVersion|AWS::[A-Za-z0-9]+::/;

function isTemplate(root: Y): boolean {
  const res = get(root, "Resources");
  if (!res?.m) return false;
  if (get(root, "AWSTemplateFormatVersion") || asList(get(root, "Transform")).some((t) => t.s?.startsWith("AWS::Serverless"))) return true;
  return entries(res).some(([, r]) => get(r, "Type")?.s?.startsWith("AWS::"));
}

export const iacCloudformationExtractor: Extractor = {
  name: "iac-cloudformation",
  extract(ctx: ExtractContext): ExtractResult {
    const out = new Out();
    for (const file of ctx.files) {
      if (!/\.(?:ya?ml|json|template)$/i.test(file) || isGenerated(ctx.relPath(file))) continue;
      let text: string;
      try {
        text = ctx.readText(file);
      } catch {
        continue;
      }
      if (!MAYBE.test(text) || !/\bResources\b/.test(text)) continue;
      const docs = parseYaml(ctx, file, text);
      if (!docs) {
        if (/^["']?(?:AWSTemplateFormatVersion|Resources)["']?\s*:|"AWSTemplateFormatVersion"\s*:/m.test(text)) {
          out.filesScanned++;
          out.gap({ repo: ctx.repo, file: ctx.relPath(file), line: 1, column: 1 }, "CloudFormation template could not be parsed");
        }
        continue;
      }
      for (const root of docs) {
        if (!isTemplate(root)) continue;
        out.filesScanned++;
        new Template(ctx, file, root, [get(root, "Resources")]).walk(out);
      }
    }
    return out.result();
  },
};
