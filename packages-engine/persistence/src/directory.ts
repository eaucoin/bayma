/** The state directory, which one server at a time has. */
import { Context, Effect, FileSystem, Layer, Path, Schema } from "effect";

import { lockFile } from "./lock.ts";

const LOCK = ".bayma-state-lease.sqlite";

/** Another server has the state directory. */
export class StateDirectoryInUse extends Schema.TaggedError<StateDirectoryInUse>()(
  "StateDirectoryInUse",
  { directory: Schema.String },
) {
  override get message(): string {
    return `Bayma state directory is already in use: ${this.directory}`;
  }
}

/** The state directory could not be locked. */
export class StateDirectoryNotLocked extends Schema.TaggedError<StateDirectoryNotLocked>()(
  "StateDirectoryNotLocked",
  { directory: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Bayma state directory could not be locked: ${this.directory}`;
  }
}

/** The state directory of this server. */
export class StateDirectory extends Context.Service<
  StateDirectory,
  {
    readonly directory: string;
    /** The file it is locked by. */
    readonly lock: string;
  }
>()("@bayma/persistence/StateDirectory") {}

/** The directory at `requested`, made where there is none, for as long as its scope lasts. */
export const layer = (requested: string) =>
  Layer.effect(
    StateDirectory,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* fs.makeDirectory(requested, { recursive: true, mode: 0o700 });
      const directory = yield* fs.realPath(requested);
      // What is kept can hold a user's code and private data. This is the one boundary of it all,
      // whatever mode a file beneath it is made with.
      yield* fs.chmod(directory, 0o700);
      const file = path.join(directory, LOCK);
      yield* lockFile(file).pipe(
        Effect.catchTags({
          FileLocked: () => new StateDirectoryInUse({ directory }),
          FileNotLocked: ({ cause }) =>
            new StateDirectoryNotLocked({ directory, cause }),
        }),
      );
      return StateDirectory.of({ directory, lock: file });
    }),
  );
