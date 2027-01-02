/**
 * The state directory's generation: a count, on the disk, of the changes the server persists or
 * tells its clients of as state, moved on before either. It is the contract by which a host that
 * saves the sandbox live, leaving it running, knows whether that save may still be restored: only
 * while the generation on the disk is the one the save caught, as nothing has changed since.
 * Restored later, the sandbox would show its clients a state they had moved past, and run again what
 * they saw end.
 *
 * Its file is JSON, `{ "schemaVersion": 1, "generation": <count> }`, padded with spaces to a size of
 * its own, and rewritten in place, so that each move is one write of less than a sector, and a sync
 * of the file alone.
 */
import { Operator } from "@bayma/core/operator";
import { SandboxSave } from "@bayma/model";
import {
  Context,
  Effect,
  FileSystem,
  Layer,
  Option,
  Path,
  type PlatformError,
  Random,
  Schema,
  Semaphore,
} from "effect";

import { StateDirectory } from "./directory.ts";
import { Disk, type DiskFailed } from "./disk.ts";
import { reading } from "./files.ts";

export const GENERATION_FILE = "generation.json";
/**
 * Where the server says what its last save caught, for a host that saves the sandbox, as it cannot
 * read what `sandbox-hook save` printed in it.
 */
export const LAST_SAVE_FILE = "last-save.json";
const SCHEMA_VERSION = 1;

/** The size of the generation's file, a write of which no disk tears. */
const FILE_BYTES = 128;

/**
 * Where a generation written anew starts: far past any a server counts to, as each starts at 0, and
 * with room for its own moves below 2^53.
 */
const FRESH_EPOCH = 2 ** 52;
const EPOCHS = 2 ** 47;

const GenerationFile = Schema.Struct({
  schemaVersion: Schema.Literal(SCHEMA_VERSION),
  generation: SandboxSave.fields.generation,
});

/** The generation's file holds none that can be read: of another schema, or none JSON. */
export class GenerationUnreadable extends Schema.TaggedError<GenerationUnreadable>()(
  "GenerationUnreadable",
  { file: Schema.String, reason: Schema.String },
) {
  override get message(): string {
    return `${this.file} holds no state generation of schema ${SCHEMA_VERSION}: ${this.reason}`;
  }
}

/** The generation could not be moved on, so the change it would have counted must not be told. */
export class GenerationNotMoved extends Schema.TaggedError<GenerationNotMoved>()(
  "GenerationNotMoved",
  {
    what: Schema.Literals([
      "could not be moved on",
      "could not be read",
      "is stale",
    ]),
    reason: Schema.String,
  },
) {
  override get message(): string {
    return `the state generation ${this.what}: ${this.reason}`;
  }
}

/** The state directory's generation, which is this server's to move on. */
export class Generation extends Context.Service<
  Generation,
  {
    /** As it was last moved on: the one on the disk. */
    readonly current: Effect.Effect<number>;
    /**
     * Starts afresh, after which no save from before may be restored: a file that holds no
     * generation it can read is written anew, said so, at one no save caught, as one would that the
     * file was lost under, so that nothing stops the start. A restore still refuses such a file.
     */
    readonly startAfresh: Effect.Effect<
      void,
      DiskFailed | PlatformError.PlatformError
    >;
    /**
     * Moves it on, on the disk once this succeeds: before the change it counts is persisted or
     * told. It is moved on from the one on the disk, which must be this server's last: one another
     * wrote since, as a sandbox saved live that ran on wrote before this one was restored from its
     * save, makes this server's stale, and this move, and every later one, fails. A write or a sync
     * that fails leaves it where it was.
     */
    readonly move: Effect.Effect<void, GenerationNotMoved>;
    /**
     * Fails unless the one on the disk is this server's last, as a move does: for what writes into
     * the state directory without moving it on, as a save's own file.
     */
    readonly assertCurrent: Effect.Effect<void, GenerationNotMoved>;
    /** The one on the disk, whosever it is. */
    readonly onDisk: Effect.Effect<
      number,
      GenerationUnreadable | PlatformError.PlatformError
    >;
    /**
     * Says what a save of the sandbox caught where a host reads it, whole, the file and its
     * directory synced: a host reads it once the save it took is on its own disk.
     */
    readonly writeLastSave: (
      caught: SandboxSave,
    ) => Effect.Effect<void, DiskFailed | PlatformError.PlatformError>;
  }
>()("@bayma/persistence/Generation") {}

const padded = (generation: number): Uint8Array =>
  new TextEncoder().encode(
    `${JSON.stringify({ schemaVersion: SCHEMA_VERSION, generation }).padEnd(FILE_BYTES - 1)}\n`,
  );

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { directory } = yield* StateDirectory;
  const { tell } = yield* Operator;
  const disk = yield* Disk;
  const file = path.join(directory, GENERATION_FILE);

  const onDisk = fs.readFileString(file).pipe(
    Effect.flatMap((text) =>
      Effect.mapError(
        reading(GenerationFile)(text),
        ({ message }) => new GenerationUnreadable({ file, reason: message }),
      ),
    ),
    Effect.map(({ generation }) => generation),
  );

  let value = 0;
  let stale = Option.none<string>();

  const write = (generation: number, made = false) =>
    Effect.map(disk.write(file, padded(generation), made), () => {
      value = generation;
    });
  // A filesystem that cannot sync a directory says so with EINVAL, borne alone: its names are then
  // as durable as that filesystem makes any.
  const syncDirectory = disk.syncDirectory(directory).pipe(
    Effect.catchIf(
      ({ code }) => code === "EINVAL",
      () => Effect.void,
    ),
  );

  const startAfresh = Effect.gen(function* () {
    if (!(yield* fs.exists(file))) {
      yield* write(0, true);
      yield* syncDirectory;
      return;
    }
    yield* Effect.catchTag(
      Effect.map(onDisk, (generation) => {
        value = generation;
      }),
      "GenerationUnreadable",
      Effect.fnUntraced(function* (error) {
        const epoch = FRESH_EPOCH + (yield* Random.nextIntBetween(0, EPOCHS));
        // A file longer than a generation's leaves none of what it held after it.
        yield* fs.truncate(file, FILE_BYTES);
        yield* write(epoch);
        yield* tell(
          `bayma: ${error.message}; it is written anew at generation ${epoch}, which no save caught, as this server starts afresh`,
        );
      }),
    );
  });

  const assertCurrent = Effect.gen(function* () {
    if (Option.isNone(stale)) {
      const found = yield* Effect.mapError(
        onDisk,
        ({ message }) =>
          new GenerationNotMoved({
            what: "could not be read",
            reason: message,
          }),
      );
      stale =
        found === value
          ? Option.none()
          : Option.some(
              `the state directory's generation is ${found} on the disk, where this server last wrote ${value}`,
            );
    }
    yield* Option.match(stale, {
      onNone: () => Effect.void,
      onSome: (reason) => new GenerationNotMoved({ what: "is stale", reason }),
    });
  });

  // One at a time, and each to its end: a write cut short would leave it unknown what the disk holds.
  const oneAtATime = yield* Semaphore.make(1);

  return Generation.of({
    current: Effect.sync(() => value),
    startAfresh: oneAtATime.withPermit(Effect.uninterruptible(startAfresh)),
    move: Effect.suspend(() =>
      Effect.andThen(
        assertCurrent,
        Effect.mapError(
          write(value + 1),
          ({ message }) =>
            new GenerationNotMoved({
              what: "could not be moved on",
              reason: message,
            }),
        ),
      ),
    ).pipe(Effect.uninterruptible, (move) => oneAtATime.withPermit(move)),
    assertCurrent,
    onDisk,
    writeLastSave: Effect.fnUntraced(function* (caught) {
      const last = path.join(directory, LAST_SAVE_FILE);
      const written = `${last}.tmp`;
      yield* fs.writeFileString(
        written,
        `${JSON.stringify({ schemaVersion: SCHEMA_VERSION, ...caught })}\n`,
        { mode: 0o600 },
      );
      yield* disk.syncFile(written);
      yield* fs.rename(written, last);
      yield* syncDirectory;
    }),
  });
});

export const layer = Layer.effect(Generation, make);
