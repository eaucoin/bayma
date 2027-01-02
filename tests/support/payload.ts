import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { layer, payloadDirectory } from "@bayma/payload";
import { writePayload as written } from "@bayma/payload/testing";
import { BunServices } from "@effect/platform-bun";
import { placesOf } from "@bayma/server";
import { TOOLBELT_INSTALL_LOCK } from "@bayma/toolbelt";
import { Effect, Layer, Path } from "effect";

export type PathEnvironment = Readonly<Record<string, string | undefined>>;

const placesIn = (env: PathEnvironment) =>
  Effect.runSync(
    placesOf(env, env.HOME ?? homedir()).pipe(Effect.provide(Path.layer)),
  );

/** Where a bayma run with `env` installs the toolbelt. */
export const toolbeltPath = (env: PathEnvironment): string =>
  placesIn(env).toolbelt;

/** What bayma keeps and may make again, where the tests run. */
export const cacheDirectory = placesIn(process.env).cache;

/** The payload the tests run from, which BAYMA_PAYLOAD_DIR names. */
export const payloadLayer = Layer.unwrap(
  Effect.map(payloadDirectory(process.env), (directory) =>
    layer(directory, process.env),
  ),
);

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
