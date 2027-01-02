/**
 * Where bayma keeps things on a machine: in each XDG base directory set, or else in HOME's default
 * for it, as developer tools do.
 */
import { TOOLBELT_DIR } from "@bayma/toolbelt";
import { Effect, Path } from "effect";

import { type Environment } from "./own.ts";

export interface Places {
  /**
   * Session catalogs, execution history and checkpoints, of a server launched from `cwd`, unless one
   * is named: a directory for each that one is launched from, so that a client started from a project
   * sees that project's sessions, and bayma writes nothing into the project.
   */
  readonly state: (cwd: string) => string;
  /** What bayma can make again, and may be deleted at any time. */
  readonly cache: string;
  /** Where the toolbelt is installed, for the skills to name. */
  readonly toolbelt: string;
}

export const placesOf = Effect.fnUntraced(function* (
  env: Environment,
  home: string,
) {
  const path = yield* Path.Path;
  const root = (variable: string, ...fallback: ReadonlyArray<string>) =>
    path.join(env[variable] || path.join(home, ...fallback), "bayma");
  return {
    state: (cwd) =>
      env["BAYMA_STATE_DIR"] ||
      path.join(
        root("XDG_STATE_HOME", ".local", "state"),
        new Bun.CryptoHasher("sha256")
          .update(path.resolve(cwd))
          .digest("hex")
          .slice(0, 16),
      ),
    cache: env["BAYMA_CACHE_DIR"] || root("XDG_CACHE_HOME", ".cache"),
    toolbelt: path.join(root("XDG_DATA_HOME", ".local", "share"), TOOLBELT_DIR),
  } satisfies Places;
});
