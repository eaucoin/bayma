import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  TOOLBELT_INSTALL_LOCK,
  toolbeltPath,
  type PathEnvironment,
} from "@bayma/engine";
import { writePayload as written } from "@bayma/payload/testing";
import { BunServices } from "@effect/platform-bun";
import { Effect } from "effect";

/**
 * A payload on disk whose files exist, so a server can be started from it,
 * though none of its runtimes runs.
 */
export async function writePayload(root: string): Promise<string> {
  await Effect.runPromise(
    written(root).pipe(Effect.provide(BunServices.layer)),
  );
  return root;
}

/**
 * Hold the lock beside `env`'s toolbelt path as a bayma installing the
 * toolbelt there holds it; the function returned lets go of it, as that
 * bayma's exit does.
 */
export function holdToolbeltInstallLock(env: PathEnvironment): () => void {
  mkdirSync(dirname(toolbeltPath(env)), { recursive: true });
  const lock = new Database(
    join(dirname(toolbeltPath(env)), TOOLBELT_INSTALL_LOCK),
  );
  lock.run("BEGIN EXCLUSIVE");
  return () => lock.close(true);
}
