import { named, type SitterFile, type SyntaxNode } from "./sitter.js";
import type { LangBindingFact } from "./types.js";

/**
 * Ruby clients that hand out an object for one named resource. The object is bound like a client of its own whose first
 * constructor argument is the name, so rules/ruby.yaml matches the calls on it:
 *
 *   mongo                 `client[:users]`, `client.database[:users]`, `db.collection("users")`  -> `Mongo::Collection`
 *   Sequel                `DB[:orders]`, `DB.from(:orders)` with a symbol                         -> `Sequel::Dataset`
 *   google-cloud-pubsub   `pubsub.topic("t")` (v2), `.publisher("t")` (v3), `create_topic`        -> `Google::Cloud::PubSub::Topic`
 *                         `pubsub.subscription("s")`, `.subscriber("s")`, `topic.subscribe("s")`  -> `Google::Cloud::PubSub::Subscription`
 *
 * `DB["SELECT .."]` with SQL text is no table: ./ruby-sdk.ts.
 */

type Binding = LangBindingFact;
export interface Held {
  binding: Binding;
  /** Calls between the binding and the expression. */
  path: string[];
  /** Method that produced a derived binding (`db = client.database`). */
  via?: string;
}

const SEQUEL_ADAPTER = "connect|ado|amalgalite|ibmdb|jdbc|mock|mysql|mysql2|odbc|oracle|postgres|sqlanywhere|sqlite|tinytds|trilogy";
export const SEQUEL_CONNECT = new RegExp(`^(?:${SEQUEL_ADAPTER})$`);
/** `DB = Sequel.connect(..)` at the start of an assigned value. */
export const SEQUEL_VALUE = new RegExp(String.raw`^(?:::)?Sequel\.(?:${SEQUEL_ADAPTER})\b`);
/** Sequel::Dataset methods that return a dataset (QUERY_METHODS); anything else returns rows or numbers. */
const SEQUEL_QUERY =
  /^(?:distinct|except|exclude|exclude_having|filter|for_update|from_self|group|group_and_count|group_append|group_by|having|intersect|invert|limit|lock_style|naked|offset|or|order|order_append|order_by|order_more|order_prepend|qualify|reverse|reverse_order|select|select_all|select_append|select_group|select_more|select_prepend|server|unfiltered|ungrouped|union|unlimited|unordered|where|with|with_recursive|join|join_table|(?:inner|cross|natural|(?:natural_)?(?:left|right|full)(?:_outer)?|(?:left|right|full)_outer)_join)$/;
const MONGO_SAME = /^(?:use|with|database)$/;
const TOPIC = /^(?:(?:get_|find_|create_|new_)?topic|publisher)$/;
const SUBSCRIPTION = /^(?:(?:get_|find_)?subscription|subscriber)$/;
const TOPIC_SUBSCRIPTION = /^(?:subscribe|(?:create_|new_|get_|find_)?subscription)$/;
const HANDS_OUT = /^(?:\[\]|collection|from)$/;
const PUBSUB = /^Google::(?:Cloud::)?Pub[Ss]ub$/;

export const isHandle = (b: Binding) => /^(?:Mongo::Collection|Sequel::Dataset|Google::Cloud::PubSub::(?:Topic|Subscription))$/.test(b.module);

/** Can a call of this method hand out a resource object? */
export const mayHandOut = (method: string) => HANDS_OUT.test(method) || TOPIC.test(method) || SUBSCRIPTION.test(method) || TOPIC_SUBSCRIPTION.test(method);

const madeHere = (h: Held, method: RegExp) => h.binding.origin === "import" && method.test(h.path[0] ?? "");

/** Is the value a Sequel database? */
export function isSequelDb(h: Held): boolean {
  if (h.binding.module !== "Sequel" || h.via) return false;
  return h.binding.origin === "import" ? h.path.length === 1 && SEQUEL_CONNECT.test(h.path[0]) : !h.path.length && (h.binding.ctorName === "Sequel" || SEQUEL_CONNECT.test(h.binding.ctorName ?? "")); // "Sequel": block parameter of connect
}

function isMongo(h: Held): boolean {
  if (h.binding.module !== "Mongo::Client") return false;
  if (h.binding.origin === "import") return madeHere(h, /^new$/) && h.path.slice(1).every((s) => MONGO_SAME.test(s));
  return h.binding.ctorName === "Client" && h.path.every((s) => MONGO_SAME.test(s)) && (!h.via || MONGO_SAME.test(h.via));
}

function isPubSub(h: Held): boolean {
  if (h.via) return false;
  if (PUBSUB.test(h.binding.module)) return h.binding.origin === "import" ? h.path.length === 1 && h.path[0] === "new" : !h.path.length;
  if (h.binding.module !== "Google::Cloud") return false;
  return h.binding.origin === "import" ? h.path.length === 1 && h.path[0] === "pubsub" : !h.path.length && h.binding.ctorName === "pubsub";
}

/** `:orders`, also through a constant: a table for Sequel, where a string is SQL. */
export function isSymbol(f: SitterFile, node: SyntaxNode, depth = 0): boolean {
  const u = f.unwrap(node);
  if (u.type === "simple_symbol" || u.type === "delimited_symbol") return true;
  if (u.type === "element_reference") return /^(?:::)?Sequel\b/.test(u.text);
  const init = u.type === "constant" && depth < 4 ? f.constNode(u.text) : undefined;
  return !!init && isSymbol(f, init, depth + 1);
}

/** `Sequel[:sales][:orders]` names the table last. */
function tableNode(f: SitterFile, node: SyntaxNode): SyntaxNode {
  const u = f.unwrap(node);
  return u.type === "element_reference" ? (named(u).pop() ?? u) : u;
}

/** Method and arguments of a call or an element reference (`[]`). */
export function accessOf(f: SitterFile, n: SyntaxNode): { method: string; receiver: SyntaxNode; args: SyntaxNode[] } | undefined {
  if (n.type === "element_reference") {
    const object = n.childForFieldName("object");
    return object ? { method: "[]", receiver: object, args: named(n).filter((c) => c.id !== object.id) } : undefined;
  }
  const receiver = n.type === "call" ? n.childForFieldName("receiver") : null;
  return receiver ? { method: n.childForFieldName("method")?.text ?? "", receiver, args: f.call(n)?.args ?? [] } : undefined;
}

/** The resource object `held.method(args)` hands out. */
export function handleOf(f: SitterFile, held: Held, method: string, args: SyntaxNode[], text: string): Binding | undefined {
  const arg = args[0];
  if (!arg || f.unwrap(arg).type === "integer") return undefined;
  const bind = (module: string, node = arg): Binding => ({ name: text.slice(0, 60), module, importedName: module.split("::").pop()!, ctorName: module.split("::").pop()!, ctorArgs: [f.view(node)], origin: "factory" });
  if ((method === "[]" || method === "collection") && isMongo(held)) return bind("Mongo::Collection");
  if ((method === "[]" || method === "from") && isSequelDb(held) && isSymbol(f, arg)) return bind("Sequel::Dataset", tableNode(f, arg));
  if (isPubSub(held)) return TOPIC.test(method) ? bind("Google::Cloud::PubSub::Topic") : SUBSCRIPTION.test(method) ? bind("Google::Cloud::PubSub::Subscription") : undefined;
  if (held.binding.module === "Google::Cloud::PubSub::Topic" && !held.path.length && !held.via && TOPIC_SUBSCRIPTION.test(method)) return bind("Google::Cloud::PubSub::Subscription");
  return undefined;
}

/** Do the calls before the last one still give the resource object? Rows of a dataset have `delete` and `update` too. */
export function staysHandle(binding: Binding, path: string[]): boolean {
  return binding.module !== "Sequel::Dataset" || path.every((s) => SEQUEL_QUERY.test(s));
}
