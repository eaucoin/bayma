/**
 * Lean: its release as it is, whose bin holds lean and lake, with bayma-lean-host built against it
 * from this repository's sources.
 */
import { runToSuccess } from "@bayma/development";
import { Effect, FileSystem, Path } from "effect";

import { download } from "../download.ts";
import { LEAN } from "../pins.ts";
import { identityOf, type Provisioned, type Toolchain } from "../recipe.ts";
import {
  NotProvisioned,
  pathWith,
  provisioned,
  reports,
  unpack,
  Workshop,
  ZSTD,
} from "../workshop.ts";

const NATIVE = "packages-runtimes/lean/native";
/** All that the host's build reads. */
const HOST_SOURCES = [
  "BaymaLeanBridge.lean",
  "BaymaLeanHost.lean",
  "lakefile.toml",
  "lean-toolchain",
];
const HOST = "bayma-lean-host";

export const LEAN_TOOLCHAIN: Toolchain = {
  name: "lean",
  directory: "lean/payload",
  alongside: [],
  pins: LEAN,
  sources: HOST_SOURCES.map((file) => `${NATIVE}/${file}`),
  module: import.meta.url,
};

/** Builds the host with the payload's own Lake, into the payload's bin. */
const buildHost = Effect.fnUntraced(function* (root: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { repository } = yield* Workshop;
  const native = path.join(repository, NATIVE);
  const named = (yield* fs.readFileString(
    path.join(native, "lean-toolchain"),
  )).trim();
  if (named !== `leanprover/lean4:v${LEAN.version}`) {
    yield* new NotProvisioned({
      reason: `${NATIVE}/lean-toolchain names ${named}, not the pinned Lean ${LEAN.version}`,
    });
  }
  const build = yield* fs.makeTempDirectoryScoped({ prefix: "bayma-lean-" });
  yield* Effect.forEach(HOST_SOURCES, (file) =>
    fs.copyFile(path.join(native, file), path.join(build, file)),
  );
  const bin = path.join(root, "bin");
  yield* runToSuccess([path.join(bin, "lake"), "build"], {
    cwd: build,
    env: { PATH: yield* pathWith(bin) },
  });
  const host = path.join(bin, HOST);
  yield* fs.copyFile(path.join(build, ".lake", "build", "bin", HOST), host);
  yield* fs.chmod(host, 0o755);
}, Effect.scoped);

export const provisionLean = Effect.gen(function* () {
  const path = yield* Path.Path;
  const { work } = yield* Workshop;
  const root = path.join(work, LEAN_TOOLCHAIN.directory);
  yield* provisioned(
    root,
    yield* identityOf(LEAN_TOOLCHAIN),
    Effect.gen(function* () {
      const archive = yield* download(LEAN, `Lean ${LEAN.version}`);
      yield* unpack(archive, root, "--strip-components=1", ZSTD);
      yield* reports(
        [path.join(root, "bin", "lean"), "--version"],
        `Lean (version ${LEAN.version}`,
      );
      yield* buildHost(root);
    }),
  );
  return {
    runtimeId: "lean",
    root,
    env: { BAYMA_LEAN_VERSION: LEAN.version },
    envPaths: {
      BAYMA_LEAN_HOST_BIN: `bin/${HOST}`,
      BAYMA_LAKE_BIN: "bin/lake",
    },
    pathEnvPrepend: { PATH: ["bin"] },
    pins: { version: LEAN.version, sha256: LEAN.sha256, url: LEAN.url },
  } satisfies Provisioned;
});
