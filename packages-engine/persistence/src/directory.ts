/** The state directory, which one server at a time has. */
// eslint-disable-next-line no-restricted-imports -- this is where the lock that ends with its process is met
import { Database } from "bun:sqlite";

import {
  Context,
  Effect,
  FileSystem,
  Layer,
  Path,
  Predicate,
  Schema,
} from "effect";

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

const contended = (error: unknown): boolean =>
  Predicate.hasProperty(error, "code") &&
  (error.code === "SQLITE_BUSY" || error.code === "SQLITE_LOCKED");

/**
 * SQLite's write lock on `file`, for as long as its scope lasts. It is the open connection's, and the
 * system releases it if the process dies: unlike a file that says the directory is taken, or a
 * socket's path, it needs no guess at how old is stale, nor a race to reclaim it. Under gVisor the
 * lock is the sandbox's own: it holds across a restore of the sandbox, but excludes no server in
 * another sandbox on the same directory, so a host that runs bayma in sandboxes runs one per state
 * directory.
 *
 * The lock is a transaction's, which writes nothing. On disk, its rollback journal would be a file
 * beside the database for exactly as long as the lock is held, open all the while: a host that saves
 * the sandbox while the server runs and leaves it running, then restores that save once the server
 * is gone, would find the journal gone with it, and gVisor refuses to restore a sandbox whose open
 * files are missing. In memory, the lock is the database file's alone, which stays.
 */
const lock = (directory: string, file: string) =>
  Effect.acquireRelease(
    Effect.try({
      try: () => {
        const database = new Database(file, { create: true, strict: true });
        return database;
      },
      catch: (cause) => new StateDirectoryNotLocked({ directory, cause }),
    }),
    (database) =>
      Effect.sync(() => {
        database.close();
      }),
  ).pipe(
    Effect.tap((database) =>
      Effect.try({
        try: () => {
          database.run("PRAGMA busy_timeout = 0");
          database.run("PRAGMA journal_mode = MEMORY");
          database.run("BEGIN EXCLUSIVE");
        },
        catch: (cause) =>
          contended(cause)
            ? new StateDirectoryInUse({ directory })
            : new StateDirectoryNotLocked({ directory, cause }),
      }),
    ),
  );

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
      yield* lock(directory, file);
      return StateDirectory.of({ directory, lock: file });
    }),
  );
