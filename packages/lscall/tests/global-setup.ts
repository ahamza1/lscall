import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { buildClient } from "../scripts/build-client.mjs";
import { syncGrammars } from "../../../scripts/sync-grammars.mjs";

export default async function setup() {
  syncGrammars();
  await buildClient();
  // Golden snapshots must not depend on the checkout's git history: `scan` records HEAD's sha/time when the
  // scanned path sits inside a repository. Stop git's upward search at the monorepo root so the fixtures
  // (which live inside it) behave as if there were no repository, in any clone or CI checkout.
  const root = realpathSync(resolve(import.meta.dirname, "../../.."));
  const ceilings = (process.env.GIT_CEILING_DIRECTORIES ?? "").split(":").filter(Boolean);
  if (!ceilings.includes(root)) process.env.GIT_CEILING_DIRECTORIES = [root, ...ceilings].join(":");

  // Tests leave their temp dirs behind. Give each run a parent dir of its own (os.tmpdir() reads these variables, and
  // the workers inherit them) and remove it when the run ends, also when tests failed.
  const runDir = mkdtempSync(join(tmpdir(), "lscall-run-"));
  for (const name of ["TMPDIR", "TMP", "TEMP"]) process.env[name] = runDir;
  return () => rmSync(runDir, { recursive: true, force: true });
}
