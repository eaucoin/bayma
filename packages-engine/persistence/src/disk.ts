/** What is on the disk once it is written, and not only in the system's memory. */
// eslint-disable-next-line no-restricted-imports -- Effect's file system syncs a file's data only with its times, which costs each move of the generation another write
import { type FileHandle, open } from "node:fs/promises";

import { failureMessage } from "@bayma/core/failure";
import { Context, Effect, Layer, Predicate, Schema } from "effect";

/** The disk failed, or has none of what was asked. */
export class DiskFailed extends Schema.TaggedError<DiskFailed>()("DiskFailed", {
  /** The system's code for it, where it has one. */
  code: Schema.String,
  reason: Schema.String,
}) {
  override get message(): string {
    return this.reason;
  }
}

const failed = (cause: unknown): DiskFailed =>
  new DiskFailed({
    code:
      Predicate.hasProperty(cause, "code") && typeof cause.code === "string"
        ? cause.code
        : "",
    reason: failureMessage(cause),
  });

const attempt = <A>(use: () => Promise<A>) =>
  Effect.tryPromise({ try: use, catch: failed });

const opened = <A, E>(
  path: string,
  flags: string,
  use: (file: FileHandle) => Effect.Effect<A, E>,
) =>
  Effect.acquireUseRelease(
    attempt(async () => open(path, flags, 0o600)),
    use,
    (file) => Effect.orDie(attempt(async () => file.close())),
  );

export class Disk extends Context.Service<
  Disk,
  {
    /** Writes `bytes` at the start of `file`, which is there, or is `made` now. */
    readonly write: (
      file: string,
      bytes: Uint8Array,
      made?: boolean,
    ) => Effect.Effect<void, DiskFailed>;
    /** Has what `file` holds on the disk. */
    readonly syncFile: (file: string) => Effect.Effect<void, DiskFailed>;
    /** Has the names `directory` holds on the disk. */
    readonly syncDirectory: (
      directory: string,
    ) => Effect.Effect<void, DiskFailed>;
  }
>()("@bayma/persistence/Disk") {}

export const layer: Layer.Layer<Disk> = Layer.succeed(
  Disk,
  Disk.of({
    write: (file, bytes, made = false) =>
      opened(file, made ? "wx" : "r+", (handle) =>
        attempt(async () => {
          const { bytesWritten } = await handle.write(
            bytes,
            0,
            bytes.length,
            0,
          );
          return bytesWritten;
        }).pipe(
          Effect.filterOrFail(
            (written) => written === bytes.length,
            () =>
              new DiskFailed({ code: "", reason: `${file} was written short` }),
          ),
          Effect.andThen(attempt(async () => handle.datasync())),
        ),
      ),
    syncFile: (file) =>
      opened(file, "r", (handle) => attempt(async () => handle.datasync())),
    syncDirectory: (directory) =>
      opened(directory, "r", (handle) => attempt(async () => handle.sync())),
  }),
);
