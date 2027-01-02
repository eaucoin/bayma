/** bayma's server, a program by itself. */
import { BAYMA_VERSION } from "@bayma/core/version";
import { produced, repository } from "@bayma/development";
import { Effect, FileSystem, Path } from "effect";

import { compile, isOfVersion, shipsNoneOfDevelopment } from "./compile.ts";

/** Where the server is in what is built, in a directory of its own, the image's /opt/bayma. */
export const SERVER = "bayma/bayma";

/** Compiles the server into `dist`: where it is. */
export const buildServer = Effect.fn("buildServer")(function* (dist: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const program = path.join(dist, SERVER);
  const directory = path.dirname(program);
  yield* fs.remove(directory, { recursive: true, force: true });
  yield* fs.makeDirectory(directory, { recursive: true });
  const modules = yield* compile(
    path.join(yield* repository, "packages-entrypoints/server/src/main.ts"),
    program,
  );
  yield* shipsNoneOfDevelopment(modules);
  yield* isOfVersion(program, BAYMA_VERSION);
  const { size } = yield* fs.stat(program);
  yield* produced(path.basename(directory), Number(size));
  return program;
});
