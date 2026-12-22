import type { Resolved } from "../ts-shared.js";
import { chainCalls, chainTop } from "./rust-ast.js";
import { ValueView, type RsFile, type RustProject } from "./rust-project.js";
import { origins, resolveAll } from "./ruby-rust-values.js";
import { named, type SyntaxNode } from "./sitter.js";
import type { ArgView, LangFileFacts, ProducerFact } from "./types.js";

/**
 * Crates whose facts need more than one call expression, so they cannot be YAML rules:
 *   diesel         `users::table` / `dsl::users` of a `table!` module -> synthetic creation `diesel` Read | Write (rules diesel-*)
 *   sea-orm        `cake::Entity::find()`, `Cake::delete_by_id(1)`, `ActiveModel { .. }.insert(db)` -> `sea_orm` Read | Write;
 *                  the table is the entity's `#[sea_orm(table_name = "..", schema_name = "..")]` or `impl EntityName`
 *   elasticsearch  `client.search(SearchParts::Index(&["x"]))` -> `elasticsearch` Read | Write
 *   EventBridge    `put_events().entries(PutEventsRequestEntry::builder().event_bus_name("b")..)` -> publishes queue:eventbridge:<bus>
 */

const pathSegs = (n: SyntaxNode) => n.text.replace(/<[^<>]*>/g, "").split("::").map((s) => s.trim()).filter(Boolean);
const lastSegment = (s: string) => s.slice(Math.max(s.lastIndexOf("/"), s.lastIndexOf(":")) + 1);

const ES_READ = /^(?:search|get|get_source|count|msearch|mget|exists|exists_source|search_template|explain|field_caps|open_point_in_time)$/;
const ES_WRITE = /^(?:index|create|update|delete|bulk|update_by_query|delete_by_query)$/;
const DIESEL_WRITE = /^(?:insert_into|insert_or_ignore_into|replace_into|update|delete)$/;
const SEA_WRITE = /^(?:insert|insert_many|update|update_many|delete|delete_many|delete_by_id)$/;

export function rustSdkFacts(project: RustProject, rs: RsFile, facts: LangFileFacts): void {
  const f = rs.file;
  const uses = (crate: string) => new RegExp(String.raw`\b${crate}\b`).test(f.source);
  const creation = (module: string, ctorName: string, args: ArgView[], at: SyntaxNode) => facts.creations.push({ module, importedName: ctorName, ctorName, args, isNew: false, loc: f.loc(at) });
  /** Chain starts of calls on values of `module` whose path ends in `method`. */
  const onCrate = (module: string) => {
    const set = new Set<string>();
    for (const c of facts.calls) if (c.binding.module === module && c.binding.origin !== "import") set.add(`${c.loc.line}:${c.loc.column}:${c.calleePath[c.calleePath.length - 1]}`);
    return (n: SyntaxNode, method: string) => set.has(`${f.loc(n).line}:${f.loc(n).column}:${method}`);
  };
  const methodOf = (call: SyntaxNode): { name: string; recv: SyntaxNode } | undefined => {
    let fn = call.childForFieldName("function");
    if (fn?.type === "generic_function") fn = fn.childForFieldName("function");
    const recv = fn?.type === "field_expression" ? fn.childForFieldName("value") : undefined;
    return recv ? { name: fn!.childForFieldName("field")?.text ?? "", recv } : undefined;
  };
  const calls = f.nodesOfType("call_expression");

  if (project.hasTables("diesel") || uses("diesel")) diesel();
  if (project.hasTables("sea_orm")) seaOrm();
  if (uses("elasticsearch")) elasticsearch();
  if (uses("aws_sdk_eventbridge")) eventBridge();

  // ---------------------------------------------------------------- diesel
  function diesel(): void {
    const own = uses("diesel") || uses("diesel_async");
    /** Table a path names: `users::table`, `dsl::users`, or `users` from `use schema::users::dsl::*`. */
    const tableOf = (n: SyntaxNode): ArgView | undefined => {
      const segs = pathSegs(n);
      const last = segs[segs.length - 1];
      if (last !== "table" && segs.length === 1 && !rs.uses.has(last)) {
        const g = rs.globs.find((x) => x.segs.length >= 2 && x.segs[x.segs.length - 1] === "dsl" && x.segs[x.segs.length - 2] === last);
        const t = g && project.table(project.resolve(rs, n, g.segs.slice(0, -1)));
        return t?.orm === "diesel" ? new ValueView(t.table) : undefined;
      }
      const p = project.resolve(rs, n, segs);
      if (last === "table" || p[p.length - 1] === "table") {
        const mod = p.slice(0, -1).filter((s, i, a) => !(s === "dsl" && i === a.length - 1));
        const t = project.table(mod);
        if (t) return t.orm === "diesel" ? new ValueView(t.table) : undefined;
        const name = mod[mod.length - 1];
        return own && segs.length > 1 && /^[a-z_]\w*$/.test(name) ? new ValueView(name, `table! of ${name} is not in the scan; the module name is used`) : undefined;
      }
      if (p.length < 3 || p[p.length - 2] !== "dsl") return undefined;
      const t = project.table(p.slice(0, -2));
      return t?.orm === "diesel" && p[p.length - 3] === last ? new ValueView(t.table) : undefined;
    };
    for (const n of f.nodesOfType(["identifier", "scoped_identifier"])) {
      const par = n.parent;
      if (!par || par.type === "scoped_identifier" || /^(?:use_|scoped_use_list|let_declaration|mod_item|token_tree|attribute|parameter|function_item|macro_)/.test(par.type)) continue;
      if (n.type === "identifier" && par.type !== "field_expression" && par.type !== "arguments") continue;
      const view = tableOf(n);
      if (!view) continue;
      const top = chainTop(n);
      const outer = top.parent?.type === "arguments" ? top.parent.parent : null;
      const callee = outer?.childForFieldName("function")?.text.split(/::|\./).pop() ?? "";
      creation("diesel", DIESEL_WRITE.test(callee) ? "Write" : "Read", [view], n);
    }
  }

  // ---------------------------------------------------------------- sea-orm
  function seaOrm(): void {
    const entity = (n: SyntaxNode, segs: string[], type: "Entity" | "ActiveModel"): ArgView | undefined => {
      const p = project.resolve(rs, n, segs);
      const t = p[p.length - 1] === type ? project.table(p.slice(0, -1)) : undefined;
      return t?.orm === "sea_orm" ? new ValueView(t.table) : undefined;
    };
    for (const n of calls) {
      const fn = n.childForFieldName("function");
      if (fn?.type === "scoped_identifier") {
        const segs = pathSegs(fn);
        const method = segs.pop() ?? "";
        const write = SEA_WRITE.test(method);
        const view = segs.length && (write || /^find/.test(method)) ? entity(n, segs, "Entity") : undefined;
        if (view) creation("sea_orm", write ? "Write" : "Read", [view], n);
      }
      const m = methodOf(n);
      if (!m) continue;
      const args = named(n.childForFieldName("arguments"));
      if (/^(?:find|join|left_join|inner_join|right_join)/.test(m.name)) {
        for (const a of args) {
          const view = a.type === "scoped_identifier" || a.type === "identifier" ? entity(a, pathSegs(a), "Entity") : undefined;
          if (view) creation("sea_orm", "Read", [view], a);
        }
      } else if (/^(?:insert|update|save|delete)$/.test(m.name) && args.length === 1) {
        const type = modelType(m.recv);
        const view = type ? entity(n, pathSegs(type), "ActiveModel") : undefined;
        if (view) creation("sea_orm", "Write", [view], n);
      }
    }
    /** Declared type, or type of the struct literal, behind a value. */
    function modelType(recv: SyntaxNode): SyntaxNode | undefined {
      const u = f.unwrap(recv);
      if (u.type === "struct_expression") return u.childForFieldName("name") ?? undefined;
      if (u.type !== "identifier") return undefined;
      const is = (p: SyntaxNode | null) => p?.type === "identifier" ? p.text === u.text : p?.type === "mut_pattern" && named(p).some((c) => c.text === u.text);
      for (let p = u.parent; p; p = p.parent) {
        const decls = p.type === "block" ? named(p).filter((s) => s.type === "let_declaration" && s.endIndex <= u.startIndex) : p.type === "function_item" ? named(p.childForFieldName("parameters")) : [];
        const d = decls.filter((s) => is(s.childForFieldName("pattern"))).pop();
        if (d) {
          const v = d.childForFieldName("value");
          return d.childForFieldName("type") ?? (v ? modelType(v) : undefined);
        }
      }
      return undefined;
    }
  }

  // ---------------------------------------------------------------- elasticsearch
  function elasticsearch(): void {
    const isClient = onCrate("elasticsearch");
    for (const n of calls) {
      const m = methodOf(n);
      const kind = m && (ES_READ.test(m.name) ? "Read" : ES_WRITE.test(m.name) ? "Write" : undefined);
      if (!kind || !isClient(n, m!.name)) continue;
      const parts = named(n.childForFieldName("arguments"))[0];
      if (!parts) continue;
      const u = f.unwrap(parts);
      const variant = pathSegs(u.type === "call_expression" ? (u.childForFieldName("function") ?? u) : u).pop();
      if (variant === "None") {
        creation("elasticsearch", kind, [], n);
        continue;
      }
      if (u.type !== "call_expression" || !/^Index/.test(variant ?? "")) {
        creation("elasticsearch", kind, [new ValueView(u.text, undefined, `index not statically resolvable: ${u.text.slice(0, 60)}`)], n);
        continue;
      }
      const index = named(u.childForFieldName("arguments"))[0];
      const list = index ? f.unwrap(index) : undefined;
      for (const i of list?.type === "array_expression" ? named(list) : index ? [index] : []) creation("elasticsearch", kind, [f.view(i)], i);
    }
  }

  // ---------------------------------------------------------------- EventBridge
  function eventBridge(): void {
    const isClient = onCrate("aws_sdk_eventbridge");
    const add = (v: Pick<ProducerFact, "topic" | "confidence" | "reason" | "evidence">, at: SyntaxNode) => facts.producers.push({ system: "eventbridge", ...v, loc: f.loc(at), framework: "aws-sdk" });
    for (const n of calls) {
      if (methodOf(n)?.name !== "put_events" || !isClient(n, "put_events")) continue;
      const seen = new Set<string>();
      const args = chainCalls(chainTop(n)).calls.filter((c) => c.name === "entries" || c.name === "set_entries").flatMap((c) => c.args);
      for (const a of args) {
        const u = f.unwrap(a);
        for (const b of origins(f, u).flatMap((o) => f.nodesOfType("call_expression", o.node))) {
          if (!/(?:^|::)PutEventsRequestEntry::builder$/.test(b.childForFieldName("function")?.text ?? "")) continue;
          const bus = chainCalls(chainTop(b)).calls.find((c) => c.name === "event_bus_name")?.args[0];
          for (const v of bus ? valuesOf(bus, "event bus") : [{ topic: "default", confidence: "exact" as const }]) {
            if (v.topic) v.topic = lastSegment(v.topic);
            if (!seen.has(String(v.topic))) add(v, n);
            seen.add(String(v.topic));
          }
        }
      }
      if (!seen.size) add({ topic: null, confidence: "dynamic", reason: `event bus not statically resolvable: ${(args[0] ?? n).text.slice(0, 80)}` }, n);
    }
  }

  function structField(n: SyntaxNode, name: string): SyntaxNode | undefined {
    for (const i of named(n.childForFieldName("body"))) {
      if (i.type === "field_initializer" && (i.childForFieldName("field") ?? i.childForFieldName("name"))?.text === name) return i.childForFieldName("value") ?? undefined;
      if (i.type === "shorthand_field_initializer" && i.text === name) return named(i)[0];
    }
    return undefined;
  }

  /** Every value the expression can have. */
  function valuesOf(node: SyntaxNode, what: string): Pick<ProducerFact, "topic" | "confidence" | "reason" | "evidence">[] {
    return resolveAll(f, [node], () => f.resolve(node)).map((r) => valueOf(node, r, what));
  }
  function valueOf(node: SyntaxNode, r: Resolved, what: string): Pick<ProducerFact, "topic" | "confidence" | "reason" | "evidence"> {
    const dynamic = r.problems.length > 0 || !r.text;
    const why = [...new Set([...r.notes, ...r.problems])].join("; ");
    return {
      topic: dynamic ? null : r.text,
      confidence: dynamic ? "dynamic" : r.notes.length ? "inferred" : "exact",
      ...(dynamic ? { reason: `${what} not statically resolvable: ${node.text.slice(0, 80)}${why ? ` (${why})` : ""}` } : why ? { reason: why } : {}),
      ...(r.evidence?.length ? { evidence: r.evidence } : {}),
    };
  }

  // record literals: `FutureRecord { topic: "t", .. }`
  if (uses("rdkafka")) {
    for (const n of f.nodesOfType("struct_expression")) {
      const segs = pathSegs(n.childForFieldName("name") ?? n);
      const p = rs.uses.get(segs[0])?.segs ?? segs;
      if (p[0] !== "rdkafka" || !/^(?:FutureRecord|BaseRecord)$/.test(segs[segs.length - 1])) continue;
      const t = structField(n, "topic");
      for (const v of t ? valuesOf(t, "topic") : []) facts.producers.push({ system: "kafka", ...v, loc: f.loc(n), framework: "rdkafka" });
    }
  }
}
