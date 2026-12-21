import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createContext } from "../src/scan/context.js";

/** Write `files` (relative path -> content) to a fresh temp dir and build an ExtractContext. */
export function makeCtx(files: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), "lscall-test-"));
  for (const [p, c] of Object.entries(files)) {
    const abs = join(dir, p);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, c);
  }
  return { dir, ctx: createContext([dir]) };
}
