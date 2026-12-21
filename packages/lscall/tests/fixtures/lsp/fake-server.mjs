#!/usr/bin/env node
// Fake stdio LSP server for tests/lsp.test.ts.
// argv: <mode> <mapFile>
//   mode: ok | crash | hang | crash-on-definition
//   mapFile: JSON { "<basename>:<line0>:<char>": [{ "file": "<abs>", "line": <line0>, "endLine"?: <line0>, "link"?: bool }] }
//   keys may also be "<basename>:<line0>" (any character).
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";

const [mode = "ok", mapFile] = process.argv.slice(2);
const map = mapFile ? JSON.parse(readFileSync(mapFile, "utf8")) : {};
let buf = Buffer.alloc(0);

function send(msg) {
  const body = Buffer.from(JSON.stringify({ jsonrpc: "2.0", ...msg }), "utf8");
  process.stdout.write(`Content-Length: ${body.length}\r\n\r\n`);
  process.stdout.write(body);
}

function lookup(params) {
  const file = basename(fileURLToPath(params.textDocument.uri));
  const { line, character } = params.position;
  const hits = map[`${file}:${line}:${character}`] ?? map[`${file}:${line}`] ?? [];
  return hits.map((h) => {
    const range = { start: { line: h.line, character: 0 }, end: { line: h.endLine ?? h.line, character: 1 } };
    const uri = pathToFileURL(h.file).href;
    return h.link ? { targetUri: uri, targetRange: range, targetSelectionRange: range, originSelectionRange: range } : { uri, range };
  });
}

function handle(msg) {
  if (msg.method === "initialize") {
    if (mode === "crash") process.exit(3);
    // exercise server->client request handling
    send({ id: "cfg-1", method: "workspace/configuration", params: { items: [{ section: "x" }] } });
    send({ id: msg.id, result: { capabilities: { definitionProvider: true, implementationProvider: true } } });
    return;
  }
  if (msg.method === "textDocument/definition") {
    if (mode === "hang") return;
    if (mode === "crash-on-definition") process.exit(4);
    send({ id: msg.id, result: lookup(msg.params) });
    return;
  }
  if (msg.method === "textDocument/implementation") {
    send({ id: msg.id, error: { code: -32601, message: "method not found" } });
    return;
  }
  if (msg.method === "shutdown") return send({ id: msg.id, result: null });
  if (msg.method === "exit") process.exit(0);
  // notifications and replies to our server->client requests are ignored
}

process.stdin.on("data", (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  for (;;) {
    const i = buf.indexOf("\r\n\r\n");
    if (i < 0) return;
    const len = Number(/Content-Length:\s*(\d+)/i.exec(buf.subarray(0, i).toString())[1]);
    if (buf.length < i + 4 + len) return;
    const body = buf.subarray(i + 4, i + 4 + len).toString("utf8");
    buf = buf.subarray(i + 4 + len);
    handle(JSON.parse(body));
  }
});
