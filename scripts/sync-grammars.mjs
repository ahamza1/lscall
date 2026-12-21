// Copies the pinned tree-sitter grammars out of the `tree-sitter-wasms` devDependency into
//   - packages/lscall/grammars/            (core grammars, shipped inside the `lscall` package)
//   - packages/grammar-<name>/grammar.wasm (one optional pack each)
// and verifies each file against the sha256 recorded in packages/lscall/grammars.json.
// CLI: node scripts/sync-grammars.mjs [--update-hashes] [--only <grammar>]
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const manifestPath = resolve(root, "packages/lscall/grammars.json");

export function syncGrammars({ update = false, only } = {}) {
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  // tree-sitter-wasms is a devDependency of the core package; resolve it from there.
  const req = createRequire(resolve(root, "packages/lscall/package.json"));
  const wasmsPkg = JSON.parse(readFileSync(req.resolve("tree-sitter-wasms/package.json"), "utf8"));
  if (wasmsPkg.version !== manifest.source.version) {
    throw new Error(`tree-sitter-wasms is ${wasmsPkg.version} but grammars.json pins ${manifest.source.version}`);
  }
  const errors = [];
  for (const [name, g] of Object.entries(manifest.grammars)) {
    if (only && only !== name) continue;
    const src = req.resolve(`tree-sitter-wasms/out/tree-sitter-${name}.wasm`);
    const sha = createHash("sha256").update(readFileSync(src)).digest("hex");
    if (update) g.sha256 = sha;
    else if (g.sha256 !== sha) {
      errors.push(`${name}: sha256 mismatch (expected ${g.sha256}, got ${sha})`);
      continue;
    }
    const dest =
      g.where === "core"
        ? resolve(root, "packages/lscall/grammars", `tree-sitter-${name}.wasm`)
        : resolve(root, "packages", g.dir, "grammar.wasm");
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(src, dest);
  }
  if (update) writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n");
  if (errors.length) throw new Error(errors.join("\n"));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  try {
    syncGrammars({ update: args.includes("--update-hashes"), only: args.includes("--only") ? args[args.indexOf("--only") + 1] : undefined });
    console.log("grammars synced");
  } catch (e) {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  }
}
