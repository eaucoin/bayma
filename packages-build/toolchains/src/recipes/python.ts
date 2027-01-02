/** A CPython that runs wherever it is put: python-build-standalone's, which unpacks to `python/`. */
import { Effect, Path } from "effect";

import { download } from "../download.ts";
import { PYTHON } from "../pins.ts";
import { identityOf, type Provisioned, type Toolchain } from "../recipe.ts";
import { provisioned, reports, unpack, Workshop } from "../workshop.ts";

export const PYTHON_TOOLCHAIN: Toolchain = {
  name: "python",
  directory: "python",
  alongside: [],
  pins: PYTHON,
  sources: [],
  module: import.meta.url,
};

export const provisionPython = Effect.gen(function* () {
  const path = yield* Path.Path;
  const { work } = yield* Workshop;
  const directory = path.join(work, PYTHON_TOOLCHAIN.directory);
  const root = path.join(directory, "python");
  yield* provisioned(
    directory,
    yield* identityOf(PYTHON_TOOLCHAIN),
    Effect.gen(function* () {
      yield* unpack(yield* download(PYTHON, "portable Python"), directory);
      yield* reports(
        [path.join(root, "bin", "python3"), "--version"],
        `Python ${PYTHON.version}`,
      );
    }),
  );
  return {
    runtimeId: "python",
    root,
    // The interpreter finds its own prefix and libraries, so that nothing but where it is reaches what
    // every session runs with: PYTHONHOME or LD_LIBRARY_PATH there would have any other Python a
    // session starts use this one's standard library.
    env: {},
    envPaths: { BAYMA_PYTHON_BIN: "bin/python3" },
    pathEnvPrepend: { PATH: ["bin"] },
    pins: { version: PYTHON.version, sha256: PYTHON.sha256, url: PYTHON.url },
  } satisfies Provisioned;
});
