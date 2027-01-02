/** The payload, assembled of what provisioning left. */
import { BAYMA_VERSION } from "@bayma/core/version";
import {
  answerOf,
  produced,
  Recorded,
  repository,
  runToSuccess,
} from "@bayma/development";
import { RUNTIME_IDS, type RuntimeId } from "@bayma/model";
import {
  digestOfFiles,
  PAYLOAD_MANIFEST,
  PayloadManifestFile,
} from "@bayma/payload";
import { bindToolbelt, TOOLBELT_DIR } from "@bayma/toolbelt";
import { copyTree, PLATFORM, type ProvisionRecord } from "@bayma/toolchains";
import { Effect, FileSystem, Path, Schema } from "effect";

/** The payload's directory in what is built. */
export const PAYLOAD = "payload";

/**
 * Lets anyone read what is in `directory`, and use its directories and programs: bayma's image runs
 * as whoever starts it.
 */
const openToEveryone = (directory: string) =>
  runToSuccess(["chmod", "--recursive", "a+rX", directory]);

/** The package of each runtime whose package is not named for it. */
const PACKAGES: Readonly<Partial<Record<RuntimeId, string>>> = { c: "cpp" };

/**
 * All that has to be the same for a runtime's process snapshot to be restored: its files in the
 * payload, at `root`; the sources of its package, which have its host's program or speak with it;
 * and those of what every language's output is read by.
 */
export const neededToRestore = Effect.fnUntraced(function* (
  id: RuntimeId,
  root: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const here = yield* repository;
  const own = path.join(here, "packages-runtimes", PACKAGES[id] ?? id);
  const sources = yield* Effect.filter(
    ["src", "session"].map((part) => path.join(own, part)),
    (directory) => fs.exists(directory),
  );
  return [root, ...sources, path.join(here, "packages-engine/languages/src")];
});

/** Assembles the payload in `dist` of what `provisioned` says: where it is. */
export const assemblePayload = Effect.fn("assemblePayload")(function* (
  dist: string,
  { payloads, toolbelt }: ProvisionRecord,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = path.join(dist, PAYLOAD);
  yield* fs.remove(directory, { recursive: true, force: true });
  yield* fs.makeDirectory(directory, { recursive: true });

  const runtimes = RUNTIME_IDS.map((id) => {
    const { root, payloadDirectory = id, ...made } = payloads[id];
    return { ...made, from: root, id, root: payloadDirectory };
  });
  // C and C++ are one directory.
  const placed = new Map(runtimes.map(({ root, from }) => [root, from]));
  placed.set(TOOLBELT_DIR, toolbelt);
  for (const [name, from] of placed) {
    yield* copyTree(from, path.join(directory, name));
    yield* fs.remove(path.join(directory, name, ".provisioned"), {
      force: true,
    });
  }
  yield* openToEveryone(directory);

  // Digested as the image has them.
  const described = yield* Effect.forEach(
    runtimes,
    Effect.fnUntraced(function* ({ id, root, ...made }) {
      const { env, envPaths, pathEnvPrepend, pins } = made;
      const digest = yield* Effect.flatMap(
        neededToRestore(id, path.join(directory, root)),
        digestOfFiles,
      );
      return [
        id,
        { root, env, envPaths, pathEnvPrepend, pins, digest },
      ] as const;
    }),
  );
  // Bound here, so that this directory is a payload where it is.
  yield* bindToolbelt(directory);
  const manifest = JSON.stringify(
    {
      schemaVersion: 1,
      version: BAYMA_VERSION,
      platform: PLATFORM,
      runtimes: Object.fromEntries(described),
    },
    null,
    2,
  );
  yield* Schema.decodeUnknownEffect(PayloadManifestFile)(manifest);
  yield* fs.writeFileString(
    path.join(directory, PAYLOAD_MANIFEST),
    `${manifest}\n`,
  );
  yield* openToEveryone(directory);

  if (yield* Recorded) {
    yield* Effect.forEach(placed.keys(), (name) =>
      Effect.flatMap(
        answerOf(["du", "--bytes", "--summarize", path.join(directory, name)]),
        (said) => produced(`payload/${name}`, Number.parseInt(said, 10)),
      ),
    );
  }
  return directory;
});
