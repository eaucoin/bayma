/** Removing what was written, whatever wrote it. */
import { Effect, FileSystem, Path, type PlatformError, Schedule } from "effect";

const RETRY_STEP = "50 millis";

/** Gives this user the right to write and search each directory under `path`, as far as it may. */
const makeWritable = (
  path: string,
): Effect.Effect<void, never, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const paths = yield* Path.Path;
    // A link is not followed: what it leads to is not of the tree.
    if (yield* Effect.isSuccess(fs.readLink(path))) {
      return;
    }
    const { type, mode } = yield* fs.stat(path);
    if (type !== "Directory") {
      return;
    }
    yield* (mode & 0o700) === 0o700
      ? Effect.void
      : Effect.ignore(fs.chmod(path, (mode & 0o7777) | 0o700));
    for (const name of yield* fs.readDirectory(path)) {
      yield* makeWritable(paths.join(path, name));
    }
  }).pipe(Effect.ignore);

/**
 * Removes the file or directory tree at `path`, as `rm -rf` does; nothing, where there is none.
 *
 * A directory whose mode denies the removal of what it holds is made writable first, as `go clean
 * -modcache` does: a Go module cache's directories are 0555. A directory whose mode this user may
 * not change stays, with what it holds: one another user owns, or an immutable one.
 *
 * It is tried again `retries` times, for one that a process still using the tree races.
 */
export const removeTree = (
  path: string,
  { retries = 0 }: { readonly retries?: number } = {},
): Effect.Effect<
  void,
  PlatformError.PlatformError,
  FileSystem.FileSystem | Path.Path
> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const remove = fs
      .remove(path, { recursive: true, force: true })
      .pipe(
        Effect.retry({ times: retries, schedule: Schedule.spaced(RETRY_STEP) }),
      );
    yield* remove.pipe(
      Effect.catchReason("PlatformError", "PermissionDenied", () =>
        Effect.andThen(makeWritable(path), remove),
      ),
    );
  });
