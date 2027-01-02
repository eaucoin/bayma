/** A payload that carries a toolbelt, where it is installed, and what installing it tells. */
import { PAYLOAD_MANIFEST } from "@bayma/payload";
import { Array as Arr, Effect, FileSystem, Path } from "effect";
import { TestClock, TestConsole } from "effect/testing";

import {
  installToolbelt,
  TOOLBELT_DIR,
  TOOLBELT_INSTALL_LOCK,
  TOOLBELT_VERSION_FILE,
} from "../src/index.ts";

/** Files and where they are, for a test, in a directory that ends with it. */
export const given = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped();
  const target = path.join(root, "data", TOOLBELT_DIR);

  /** Writes a payload of `version` whose toolbelt holds one package, and `files` more files. */
  const payload = Effect.fnUntraced(function* (
    version: string,
    files: number = 0,
  ) {
    const at = path.join(root, "payloads", version);
    const directory = path.join(at, TOOLBELT_DIR, "node_modules", "package");
    yield* fs.makeDirectory(directory, { recursive: true });
    yield* fs.writeFileString(path.join(directory, "index.js"), version);
    yield* fs.writeFileString(
      path.join(at, PAYLOAD_MANIFEST),
      JSON.stringify({ version }),
    );
    yield* Effect.forEach(
      Arr.makeBy(files, String),
      (name) => fs.writeFileString(path.join(directory, name), ""),
      { concurrency: 32, discard: true },
    );
    return at;
  });

  /** Gives a payload's toolbelt a Python environment as the payload's build leaves it. */
  const environment = Effect.fnUntraced(function* (at: string) {
    const bin = path.join(at, TOOLBELT_DIR, ".venv", "bin");
    yield* fs.makeDirectory(bin, { recursive: true });
    yield* fs.symlink("../../../python/bin/python3", path.join(bin, "python"));
    yield* fs.writeFileString(
      path.join(at, TOOLBELT_DIR, ".venv", "pyvenv.cfg"),
      "home = /build/python/bin\nrelocatable = true\n",
    );
  });

  return {
    root,
    target,
    /** The directory the toolbelt is installed in, and what installs leave beside it. */
    parent: path.dirname(target),
    payload,
    environment,
    install: (at: string) => installToolbelt(at, target),
    at: (...names: ReadonlyArray<string>) => path.join(target, ...names),
    version: fs.readFileString(path.join(target, TOOLBELT_VERSION_FILE)),
    /** The names beside the toolbelt, its own and the lock's left out. */
    beside: Effect.map(fs.readDirectory(path.dirname(target)), (names) =>
      names
        .filter((name) => ![TOOLBELT_DIR, TOOLBELT_INSTALL_LOCK].includes(name))
        .toSorted(),
    ),
  };
});

/** What was told on stderr so far. */
export const told = Effect.map(TestConsole.errorLines, (lines) =>
  lines.map(String),
);

/** Waits until `line` is told, turn by turn of the event loop. */
export const telling = (start: string): Effect.Effect<void> =>
  Effect.flatMap(told, (lines) =>
    lines.some((line) => line.startsWith(start))
      ? Effect.void
      : Effect.andThen(
          TestClock.withLive(Effect.sleep("1 milli")),
          telling(start),
        ),
  );
