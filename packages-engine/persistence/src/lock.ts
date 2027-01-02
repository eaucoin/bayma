/** A lock on a file, which one process at a time has, and which ends with it. */
import { failureMessage } from "@bayma/core/failure";
// eslint-disable-next-line no-restricted-imports -- this is where the lock that ends with its process is met
import { Database } from "bun:sqlite";
import { Effect, Predicate, Schema } from "effect";

/** Another has the lock. */
export class FileLocked extends Schema.TaggedError<FileLocked>()("FileLocked", {
  file: Schema.String,
}) {
  override get message(): string {
    return `${this.file} is locked by another`;
  }
}

/** The file could not be locked. */
export class FileNotLocked extends Schema.TaggedError<FileNotLocked>()(
  "FileNotLocked",
  { file: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return failureMessage(this.cause);
  }
}

const contended = (error: unknown): boolean =>
  Predicate.hasProperty(error, "code") &&
  (error.code === "SQLITE_BUSY" || error.code === "SQLITE_LOCKED");

/**
 * SQLite's write lock on `file`, for as long as its scope lasts. It is the open connection's, and the
 * system releases it if the process dies: unlike a file that says something is taken, or a socket's
 * path, it needs no guess at how old is stale, nor a race to reclaim it. Under gVisor the lock is the
 * sandbox's own: it holds across a restore of the sandbox, but excludes nothing in another sandbox
 * with the same file, so a host that runs bayma in sandboxes runs one per state directory.
 *
 * The lock is a transaction's, which writes nothing. On disk, its rollback journal would be a file
 * beside the database for exactly as long as the lock is held, open all the while: a host that saves
 * the sandbox while the server runs and leaves it running, then restores that save once the server
 * is gone, would find the journal gone with it, and gVisor refuses to restore a sandbox whose open
 * files are missing. In memory, the lock is the database file's alone, which stays.
 */
export const lockFile = (file: string) =>
  Effect.acquireRelease(
    Effect.try({
      try: () => {
        const database = new Database(file, { create: true, strict: true });
        return database;
      },
      catch: (cause) => new FileNotLocked({ file, cause }),
    }),
    (database) =>
      Effect.sync(() => {
        database.close();
      }),
  ).pipe(
    Effect.flatMap((database) =>
      Effect.try({
        try: () => {
          database.run("PRAGMA busy_timeout = 0");
          database.run("PRAGMA journal_mode = MEMORY");
          database.run("BEGIN EXCLUSIVE");
        },
        catch: (cause) =>
          contended(cause)
            ? new FileLocked({ file })
            : new FileNotLocked({ file, cause }),
      }),
    ),
  );
