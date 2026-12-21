import { realpathSync } from "node:fs";
import { resolve } from "node:path";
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
}
