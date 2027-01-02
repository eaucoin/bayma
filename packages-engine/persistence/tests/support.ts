/** A state directory of a test's own, and what it holds. */
import { Operator } from "@bayma/core/operator";
import { Effect, FileSystem, Layer, Path, Schema } from "effect";

import { type Disk, layer, StateDirectory, stores } from "../src/index.ts";

/** What a test does with the files of its state directory. */
export const files = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { directory } = yield* StateDirectory;
  const at = (...names: ReadonlyArray<string>) =>
    path.join(directory, ...names);
  return {
    directory,
    at,
    read: (...names: ReadonlyArray<string>) => fs.readFileString(at(...names)),
    write: (text: string, ...names: ReadonlyArray<string>) =>
      fs.writeFileString(at(...names), text),
    exists: (...names: ReadonlyArray<string>) => fs.exists(at(...names)),
    names: (...names: ReadonlyArray<string>) => fs.readDirectory(at(...names)),
  };
});

/** What JSON `text` is. */
export const parsed = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Json),
);

/** What a test's server tells its operator, kept. */
export const telling = (told: Array<string>) =>
  Layer.succeed(Operator, {
    tell: (line) => Effect.sync(() => void told.push(line)),
  });

/** A server's stores, in a directory that ends with the test. */
export const kept = <A, E, R>(use: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped();
    return yield* Effect.provide(use, layer(directory));
  });

/** The same directory's stores as another server would have them, its disk as `disk` is. */
export const another = (disk: Layer.Layer<Disk>) =>
  Effect.map(StateDirectory, (directory) =>
    stores.pipe(
      Layer.provide(disk),
      Layer.provideMerge(Layer.succeed(StateDirectory, directory)),
    ),
  );
