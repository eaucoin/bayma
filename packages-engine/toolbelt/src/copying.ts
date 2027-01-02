/** Copying a directory tree, many operations at once. */
import {
  Effect,
  FileSystem,
  Path,
  type PlatformError,
  Schema,
  Semaphore,
} from "effect";

// How many of the file system's operations a copy runs at once.
const AT_ONCE = 32;

/** What is in the tree is nothing a copy of it can hold. */
export class NotCopied extends Schema.TaggedError<NotCopied>()("NotCopied", {
  path: Schema.String,
}) {
  override get message(): string {
    return `${this.path} is not a file, a directory, or a link`;
  }
}

/**
 * Copies what the directory `source` holds into the directory `target`: each file's contents and
 * mode, each directory's mode, and each link as it reads. Many operations run at once, since on a
 * file system slow with metadata each one's latency, not its work, is what a copy waits on. One
 * that fails, or an interruption, starts no more of them, and ends once those that run have, so
 * that nothing is being written for whoever then removes the copy. `copied` is told of each file,
 * directory, and link copied.
 */
export const copyTree = Effect.fnUntraced(function* (
  source: string,
  target: string,
  copied: Effect.Effect<void>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const slots = yield* Semaphore.make(AT_ONCE);
  const one = <A, E>(operation: Effect.Effect<A, E>) =>
    slots.withPermits(1)(Effect.uninterruptible(operation));

  const copyEntry = (
    { name, type }: FileSystem.DirectoryEntry,
    from: string,
    to: string,
  ): Effect.Effect<void, NotCopied | PlatformError.PlatformError> => {
    const at = path.join(from, name);
    const copy = path.join(to, name);
    if (type === "Directory") {
      return Effect.andThen(one(fs.makeDirectory(copy)), copyInto(at, copy));
    }
    if (type === "SymbolicLink") {
      return Effect.flatMap(one(fs.readLink(at)), (link) =>
        one(fs.symlink(link, copy)),
      );
    }
    return type === "File"
      ? one(fs.copyFile(at, copy))
      : Effect.fail(new NotCopied({ path: at }));
  };

  const copyInto = (
    from: string,
    to: string,
  ): Effect.Effect<void, NotCopied | PlatformError.PlatformError> =>
    Effect.gen(function* () {
      yield* Effect.forEach(
        yield* one(fs.readDirectoryEntries(from)),
        (entry) => Effect.andThen(copyEntry(entry, from, to), copied),
        { concurrency: "unbounded", discard: true },
      );
      // Last, so a directory whose mode forbids writing is filled first.
      const { mode } = yield* one(fs.stat(from));
      yield* one(fs.chmod(to, mode & 0o7777));
    });

  yield* copyInto(source, target);
});
