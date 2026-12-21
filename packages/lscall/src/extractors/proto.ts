import { edgeId, grpcId } from "../core/canonical.js";
import type { CallEdge, CallNode, SourceLocation } from "../core/types.js";
import type { ExtractContext, ExtractResult, Extractor, Unresolved } from "./types.js";
import { Node, SyntaxKind, locOf, serviceNode, tsFiles } from "./ts-shared.js";
import { finalize, sortUnresolved } from "./prisma-sql.js";

/**
 * Protobuf/gRPC extractor.
 * - `.proto`: `package a.b;` + `service S { rpc M (Req) returns (stream Res) ... }` -> node
 *   `grpc:a.b.S/M` (kind rpc, owner serviceOf(file), exact) + route-style edge
 *   `grpc:a.b.S/M --rpc_call--> service:<owner>`.
 * - TS clients (`@grpc/grpc-js` / `grpc` importers): `const c = new <expr>.S(addr, creds)` where S is
 *   a known proto service (unique short name, or matched by qualified suffix), then `c.m(...)`/`c.M(...)`
 *   matching an rpc of S -> edge `service:<file service> --rpc_call--> grpc:...`, inferred.
 * - TS servers: `server.addService(<expr>.S.service, { m })` -> node + `grpc --rpc_call--> service:<file
 *   service>` for each rpc of S implemented in the object literal (all rpcs when not a literal), exact.
 *   These code-backed claims win over `.proto` declarations in reconcileProtoOwnership().
 */

interface PTok {
  v: string;
  line: number;
  col: number;
}

export function lexProto(src: string): PTok[] {
  const out: PTok[] = [];
  let i = 0;
  let line = 1;
  let ls = 0;
  const n = src.length;
  while (i < n) {
    const c = src[i];
    if (c === "\n") {
      line++;
      i++;
      ls = i;
      continue;
    }
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    if (src.startsWith("//", i)) {
      while (i < n && src[i] !== "\n") i++;
      continue;
    }
    if (src.startsWith("/*", i)) {
      i += 2;
      while (i < n && !src.startsWith("*/", i)) {
        if (src[i] === "\n") {
          line++;
          ls = i + 1;
        }
        i++;
      }
      i += 2;
      continue;
    }
    const at = i;
    if (c === '"' || c === "'") {
      i++;
      while (i < n && src[i] !== c && src[i] !== "\n") i += src[i] === "\\" ? 2 : 1;
      i++;
      out.push({ v: '""', line, col: at - ls + 1 }); // string contents are irrelevant
      continue;
    }
    if (/[A-Za-z_.]/.test(c)) {
      while (i < n && /[\w.]/.test(src[i])) i++;
      out.push({ v: src.slice(at, i), line, col: at - ls + 1 });
      continue;
    }
    if (/[0-9-]/.test(c)) {
      i++;
      while (i < n && /[\w.+-]/.test(src[i])) i++;
      out.push({ v: src.slice(at, i), line, col: at - ls + 1 });
      continue;
    }
    out.push({ v: c, line, col: at - ls + 1 });
    i++;
  }
  return out;
}

export interface ProtoService {
  pkg: string;
  name: string;
  fqn: string;
  rpcs: { name: string; tok: PTok }[];
}

export function parseProto(src: string): { services: ProtoService[]; errors: { line: number; reason: string }[] } {
  const t = lexProto(src);
  const services: ProtoService[] = [];
  const errors: { line: number; reason: string }[] = [];
  let pkg = "";
  let depth = 0;
  const skipBalanced = (from: number, open: string, close: string): number => {
    let d = 0;
    for (let j = from; j < t.length; j++) {
      if (t[j].v === open) d++;
      else if (t[j].v === close && --d === 0) return j + 1;
    }
    return t.length;
  };
  for (let i = 0; i < t.length; i++) {
    const x = t[i].v;
    if (x === "{") depth++;
    else if (x === "}") depth = Math.max(0, depth - 1);
    else if (depth === 0 && x === "package" && t[i + 1] && t[i + 1].v !== ";") pkg = t[i + 1].v;
    else if (depth === 0 && x === "service" && t[i + 1] && t[i + 2]?.v === "{") {
      const name = t[i + 1].v;
      const svc: ProtoService = { pkg, name, fqn: "", rpcs: [] };
      const end = skipBalanced(i + 2, "{", "}");
      let j = i + 3;
      while (j < end - 1) {
        const y = t[j].v;
        if (y === "rpc") {
          const m = t[j + 1];
          if (!m || !/^[A-Za-z_]\w*$/.test(m.v) || t[j + 2]?.v !== "(") {
            errors.push({ line: t[j].line, reason: `malformed rpc in service ${name}` });
            j++;
            continue;
          }
          svc.rpcs.push({ name: m.v, tok: m });
          j = skipBalanced(j + 2, "(", ")");
          if (t[j]?.v === "returns" && t[j + 1]?.v === "(") j = skipBalanced(j + 1, "(", ")");
          if (t[j]?.v === "{") j = skipBalanced(j, "{", "}");
          if (t[j]?.v === ";") j++;
          continue;
        }
        if (y === "{") {
          j = skipBalanced(j, "{", "}");
          continue;
        }
        j++;
      }
      services.push(svc);
      i = end - 1;
    }
  }
  for (const s of services) s.fqn = s.pkg ? `${s.pkg}.${s.name}` : s.name;
  if (depth !== 0) errors.push({ line: t[t.length - 1]?.line ?? 1, reason: "unbalanced braces in .proto file" });
  return { services, errors };
}

const lcFirst = (s: string) => s.charAt(0).toLowerCase() + s.slice(1);

export const protoExtractor: Extractor = {
  name: "proto",
  extract(ctx: ExtractContext): ExtractResult {
    const nodes: CallNode[] = [];
    const edges: CallEdge[] = [];
    const unresolved: Unresolved[] = [];
    let filesScanned = 0;
    const known: ProtoService[] = [];

    for (const file of ctx.files) {
      if (!file.endsWith(".proto")) continue;
      let text: string;
      try {
        text = ctx.readText(file);
      } catch {
        continue;
      }
      filesScanned++;
      const rel = ctx.relPath(file);
      const service = ctx.serviceOf(file);
      const owner = `service:${service}`;
      const { services, errors } = parseProto(text);
      for (const e of errors) unresolved.push({ file: rel, line: e.line, reason: e.reason });
      for (const s of services) {
        known.push(s);
        for (const r of s.rpcs) {
          const id = grpcId(s.fqn, r.name);
          const loc: SourceLocation = { repo: ctx.repo, file: rel, line: r.tok.line, column: r.tok.col };
          nodes.push({ id, kind: "rpc", label: `${s.name}/${r.name}`, service, confidence: "exact", layer: "domain", locations: [loc] });
          nodes.push({ ...serviceNode(service, loc), layer: "domain" });
          edges.push({ id: edgeId(id, "rpc_call", owner), source: id, target: owner, kind: "rpc_call", confidence: "exact", layer: "domain", locations: [loc] });
        }
      }
    }

    // ---------------------------------------------------------------- @grpc/grpc-js clients
    if (known.length) {
      const byName = new Map<string, ProtoService[]>();
      for (const s of known) byName.set(s.name, [...(byName.get(s.name) ?? []), s]);
      const lookup = (path: string): ProtoService | undefined => {
        const name = path.slice(path.lastIndexOf(".") + 1);
        const cands = (byName.get(name) ?? []).filter((s, i, a) => a.findIndex((o) => o.fqn === s.fqn) === i);
        if (cands.length === 1) return cands[0];
        const hits = cands.filter((s) => path === s.fqn || path.endsWith("." + s.fqn));
        return hits.length === 1 ? hits[0] : undefined;
      };
      for (const sf of tsFiles(ctx)) {
        const usesGrpc =
          sf.getImportDeclarations().some((d) => /^(@grpc\/grpc-js|grpc)$/.test(d.getModuleSpecifierValue())) ||
          /require\(\s*["'](@grpc\/grpc-js|grpc)["']\s*\)/.test(sf.getFullText());
        if (!usesGrpc) continue;
        // servers: `server.addService(<expr>.S.service, { impl })` -> the rpcs implemented in impl
        // (every rpc of S when impl is not an object literal)
        for (const call of sf.getDescendantsOfKind(SyntaxKind.CallExpression)) {
          const callee = call.getExpression();
          if (!Node.isPropertyAccessExpression(callee) || callee.getName() !== "addService") continue;
          const [svcArg, implArg] = call.getArguments();
          const svcText = svcArg?.getText().replace(/\s+/g, "") ?? "";
          if (!svcText.endsWith(".service")) continue;
          const svc = lookup(svcText.slice(0, -".service".length));
          if (!svc) continue;
          let rpcs = svc.rpcs;
          if (implArg && Node.isObjectLiteralExpression(implArg)) {
            const keys = new Set(implArg.getProperties().map((p) => (Node.isShorthandPropertyAssignment(p) || Node.isPropertyAssignment(p) || Node.isMethodDeclaration(p) ? p.getName() : "")));
            rpcs = svc.rpcs.filter((r) => keys.has(r.name) || keys.has(lcFirst(r.name)));
          }
          const service = ctx.serviceOf(sf.getFilePath());
          const owner = `service:${service}`;
          const loc = locOf(ctx, call);
          for (const r of rpcs) {
            const id = grpcId(svc.fqn, r.name);
            nodes.push({ id, kind: "rpc", label: `${svc.name}/${r.name}`, service, confidence: "exact", layer: "domain", locations: [loc] });
            nodes.push({ ...serviceNode(service, loc), layer: "domain" });
            edges.push({ id: edgeId(id, "rpc_call", owner), source: id, target: owner, kind: "rpc_call", confidence: "exact", layer: "domain", locations: [loc] });
          }
        }
        const clients = new Map<string, ProtoService>();
        for (const ne of sf.getDescendantsOfKind(SyntaxKind.NewExpression)) {
          const decl = ne.getParentIfKind(SyntaxKind.VariableDeclaration);
          if (!decl || !Node.isIdentifier(decl.getNameNode())) continue;
          const svc = lookup(ne.getExpression().getText().replace(/\s+/g, ""));
          if (svc) clients.set(decl.getName(), svc);
        }
        if (!clients.size) continue;
        filesScanned++;
        const service = ctx.serviceOf(sf.getFilePath());
        const source = `service:${service}`;
        for (const call of sf.getDescendantsOfKind(SyntaxKind.CallExpression)) {
          const callee = call.getExpression();
          if (!Node.isPropertyAccessExpression(callee)) continue;
          const recv = callee.getExpression();
          if (!Node.isIdentifier(recv)) continue;
          const svc = clients.get(recv.getText());
          if (!svc) continue;
          const m = callee.getName();
          const rpc = svc.rpcs.find((r) => r.name === m || lcFirst(r.name) === m);
          if (!rpc) continue;
          const target = grpcId(svc.fqn, rpc.name);
          const loc = locOf(ctx, call);
          nodes.push({ id: target, kind: "rpc", label: `${svc.name}/${rpc.name}`, service: "unknown", confidence: "inferred", layer: "domain", locations: [] });
          nodes.push({ ...serviceNode(service, loc), layer: "domain" });
          edges.push({ id: edgeId(source, "rpc_call", target), source, target, kind: "rpc_call", confidence: "inferred", layer: "domain", locations: [loc] });
        }
      }
    }

    return { ...finalize(nodes, edges), filesScanned, unresolved: sortUnresolved(unresolved) };
  },
};
