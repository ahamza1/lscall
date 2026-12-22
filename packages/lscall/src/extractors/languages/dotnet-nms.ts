import type { SitterFile, SyntaxNode } from "./sitter.js";
import { typeRef } from "./dotnet-ast.js";

/**
 * Apache.NMS destinations: `session.GetQueue("x")`, `GetTopic`, `SessionUtil.GetDestination(session, "queue://x")`,
 * `new ActiveMQQueue("x")`, directly or through a variable or field, as used by `CreateProducer`,
 * `CreateConsumer`, `CreateDurableConsumer` and `producer.Send(destination, message)`.
 */

export const NMS_TYPES = new Set(["ConnectionFactory", "NMSConnectionFactory", "IConnectionFactory", "IConnection", "ISession", "IMessageProducer", "IMessageConsumer", "INMSContext", "INMSProducer"]);
const DESTINATION_TYPE = /^(?:I?Destination|IQueue|ITopic|ActiveMQ(?:Queue|Topic|Destination))$/;

/** Physical name: scheme prefixes (`queue://`, `/topic/`) and `?options` removed. */
export const nmsName = (s: string) => s.replace(/^(?:temp-)?(?:queue|topic):\/\//i, "").replace(/^\/(?:queue|topic)\//i, "").replace(/\?.*$/, "");

interface Scope {
  f: SitterFile;
  lookup(name: string, at: SyntaxNode): { decl: SyntaxNode; typeNode?: SyntaxNode; init?: SyntaxNode } | undefined;
  assigns: Map<string, SyntaxNode[]>;
}

/** The name expression of a destination, `null` for a destination of unknown name, undefined when it is not one. */
export function nmsDestination(s: Scope, expr: SyntaxNode, depth = 0): SyntaxNode | null | undefined {
  const f = s.f;
  const n = f.unwrap(expr);
  if (depth > 4) return null;
  if (n.type === "object_creation_expression") {
    const c = f.call(n);
    return /^ActiveMQ(?:Queue|Topic)$/.test(c?.typeName ?? "") ? (c?.args[0] ?? null) : undefined;
  }
  if (n.type === "invocation_expression") {
    const c = f.call(n);
    const m = c?.chain?.path[c.chain.path.length - 1];
    if (/^Get(?:Queue|Topic)(?:Async)?$/.test(m ?? "")) return c?.args[0] ?? null;
    if (m === "GetDestination") return (/(?:^|\.)SessionUtil\s*\.\s*GetDestination$/.test(n.childForFieldName("function")?.text ?? "") ? c?.args[1] : c?.args[0]) ?? null;
    return undefined;
  }
  const name = n.type === "identifier" ? n.text : n.type === "member_access_expression" && n.childForFieldName("expression")?.type === "this_expression" ? n.childForFieldName("name")?.text : undefined;
  if (!name) return undefined;
  const e = s.lookup(name, n);
  const values = e?.init ? [e.init] : (s.assigns.get(name) ?? []);
  if (values.length === 1) {
    const d = nmsDestination(s, values[0], depth + 1);
    if (d !== undefined) return d;
  }
  return DESTINATION_TYPE.test(typeRef(e?.typeNode)?.name ?? "") ? null : undefined;
}
