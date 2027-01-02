/** What a toolchain is made of, which is what its image is known by. */
import { RUNTIME_IDS } from "@bayma/model";
import { Effect, FileSystem, Path, Schema } from "effect";

import { digestOf, digestOfFile } from "./digest.ts";
import { filesIn, Workshop } from "./workshop.ts";

const Variables = Schema.Record(Schema.String, Schema.String);

/**
 * A runtime as it was provisioned: a directory the payload holds as it is, and what its programs are
 * run with. Each path of `envPaths` and `pathEnvPrepend` is in `root`; the payload's manifest has
 * them, and bayma finds them from it.
 */
export const Provisioned = Schema.Struct({
  runtimeId: Schema.Literals(RUNTIME_IDS),
  root: Schema.String,
  /** The payload's directory `root` is copied to, where that is not named for the runtime. */
  payloadDirectory: Schema.optionalKey(Schema.String),
  env: Variables,
  envPaths: Variables,
  pathEnvPrepend: Schema.Record(Schema.String, Schema.Array(Schema.String)),
  /** What was pinned: versions and digests. */
  pins: Variables,
});
export type Provisioned = typeof Provisioned.Type;

/** What the work directory is left with of a toolchain, and what that is made of. */
export interface Toolchain {
  readonly name: string;
  /** The directory it is, in the work directory. */
  readonly directory: string;
  /** Others it leaves, which tests build with, kept along with it. */
  readonly alongside: ReadonlyArray<string>;
  /** The pinned inputs it is made of. */
  readonly pins: Schema.Json;
  /** The files and directories of this repository it is made of. */
  readonly sources: ReadonlyArray<string>;
  /** The module that makes it. */
  readonly module: string;
}

/**
 * The modules of this package `module` runs, itself among them: every one its imports of this
 * package's reach. What the pins say is the toolchain's own to name, as it uses few of them. What
 * other packages do for it, as running a program, changes nothing it makes.
 */
export const modulesOf = Effect.fnUntraced(function* (module: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const transpiler = new Bun.Transpiler({ loader: "ts" });
  const first = yield* path.fromFileUrl(new URL(module));
  const pins = path.join(path.dirname(first), "..", "pins.ts");
  const found = new Set([first]);
  // What is added while the set is read is read too.
  for (const each of found) {
    const imports = transpiler.scanImports(yield* fs.readFileString(each));
    for (const { path: name } of imports) {
      const imported = path.resolve(path.dirname(each), name);
      if (name.startsWith(".") && imported !== pins) {
        found.add(imported);
      }
    }
  }
  return [...found].toSorted();
});

/** What `module` does, without what it says of it: a comment or a line's breaks change nothing made. */
const recipeIn = Effect.fnUntraced(function* (module: string) {
  const fs = yield* FileSystem.FileSystem;
  const transpiler = new Bun.Transpiler({
    loader: "ts",
    minifyWhitespace: true,
  });
  return transpiler.transformSync(yield* fs.readFileString(module));
});

/**
 * The digest of all that says what `toolchain` is: its pins, its sources, and how it is made. Two
 * of one digest are the same toolchain, wherever each was made.
 */
export const identityOf = Effect.fnUntraced(function* ({
  name,
  pins,
  sources,
  module,
}: Toolchain) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { repository } = yield* Workshop;
  const files = yield* Effect.forEach(sources, (source) => {
    const at = path.join(repository, source);
    return Effect.flatMap(fs.stat(at), ({ type }) =>
      type === "Directory" ? filesIn(at) : Effect.succeed([at]),
    );
  });
  const digested = yield* Effect.forEach(
    files.flat(),
    (file) =>
      Effect.map(digestOfFile(file), (digest) => [
        path.relative(repository, file),
        digest,
      ]),
    { concurrency: 16 },
  );
  const recipe = yield* Effect.flatMap(modulesOf(module), (modules) =>
    Effect.forEach(modules, recipeIn),
  );
  return digestOf(JSON.stringify([name, pins, digested, recipe]));
});
