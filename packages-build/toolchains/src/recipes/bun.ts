/** The Bun that sessions run in. */
import { Effect, Path } from "effect";

import { download } from "../download.ts";
import { BUN } from "../pins.ts";
import { identityOf, type Provisioned, type Toolchain } from "../recipe.ts";
import { provisioned, reports, unpack, Workshop } from "../workshop.ts";

export const BUN_TOOLCHAIN: Toolchain = {
  name: "bun",
  directory: "bun",
  alongside: [],
  pins: BUN,
  sources: [],
  module: import.meta.url,
};

export const provisionBun = Effect.gen(function* () {
  const path = yield* Path.Path;
  const { work } = yield* Workshop;
  const root = path.join(work, BUN_TOOLCHAIN.directory);
  const program = path.join(root, "bun");
  yield* provisioned(
    root,
    yield* identityOf(BUN_TOOLCHAIN),
    Effect.gen(function* () {
      const archive = yield* download(BUN, "Bun");
      yield* unpack(archive, root, "--strip-components=2", "package/bin/bun");
      yield* reports([program, "--version"], BUN.version);
    }),
  );
  return {
    runtimeId: "bun",
    root,
    env: {},
    envPaths: { BAYMA_BUN_BIN: "bun" },
    pathEnvPrepend: { PATH: ["."] },
    pins: { version: BUN.version, sha256: BUN.sha256, url: BUN.url },
  } satisfies Provisioned;
});
