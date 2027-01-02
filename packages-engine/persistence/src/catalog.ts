/** The catalog: which sessions there are, and what each is, a file for each. */
import { ProcessSnapshot } from "@bayma/criu";
import {
  DurabilityMode,
  isPersistedId,
  Millis,
  PersistedId,
  RuntimeId,
  SessionStatus,
} from "@bayma/model";
import {
  Context,
  Effect,
  FileSystem,
  Layer,
  Path,
  type PlatformError,
  Schema,
} from "effect";

import { StateDirectory } from "./directory.ts";
import { asText, reading, replaceFile } from "./files.ts";

const SCHEMA_VERSION = 3;
const EXTENSION = ".json";

const Dimension = Schema.Int.check(
  Schema.isBetween({ minimum: 1, maximum: 65_535 }),
);

const Fields = Schema.Struct({
  /** Version 2 is version 3 without process snapshots, and entries from before either say none. */
  schemaVersion: Schema.Literals([2, SCHEMA_VERSION]).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(SCHEMA_VERSION)),
  ),
  sessionId: PersistedId,
  runtimeId: RuntimeId,
  title: Schema.String,
  cwd: Schema.NonEmptyString,
  status: SessionStatus,
  durabilityMode: DurabilityMode,
  bootstrapCode: Schema.optionalKey(Schema.String),
  checkpointRevision: Schema.optionalKey(Schema.String),
  checkpointUpdatedAtMs: Schema.optionalKey(Millis),
  runtimeGeneration: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  quarantineReason: Schema.optionalKey(Schema.NonEmptyString),
  createdAtMs: Millis,
  updatedAtMs: Millis,
  closed: Schema.Boolean,
  cols: Dimension,
  rows: Dimension,
  /** The session's process tree, dumped when its server stopped. */
  processSnapshot: Schema.optionalKey(ProcessSnapshot),
});

/** What of an entry disagrees with the rest of it. */
const disagreement = (entry: typeof Fields.Type): string | undefined => {
  const { status, checkpointRevision, checkpointUpdatedAtMs } = entry;
  if (entry.closed !== (status === "closed")) {
    return "catalog closed flag and status disagree";
  }
  if (
    (checkpointRevision === undefined) !==
    (checkpointUpdatedAtMs === undefined)
  ) {
    return "catalog checkpoint revision and timestamp must appear together";
  }
  if ((status === "quarantined") !== (entry.quarantineReason !== undefined)) {
    return status === "quarantined"
      ? "quarantined catalog entries require a reason"
      : "only quarantined catalog entries may carry a reason";
  }
  if (
    entry.durabilityMode === "ephemeral" &&
    checkpointRevision !== undefined
  ) {
    return "ephemeral catalog entries may not claim a checkpoint";
  }
  if (
    entry.durabilityMode === "ephemeral" &&
    entry.processSnapshot !== undefined
  ) {
    return "ephemeral catalog entries may not claim a process snapshot";
  }
  if (entry.updatedAtMs < entry.createdAtMs) {
    return "catalog update time precedes creation time";
  }
  return entry.updatedAtMs < (checkpointUpdatedAtMs ?? 0)
    ? "catalog update time precedes its checkpoint time"
    : undefined;
};

/** A session's entry, as its file holds it. */
export const CatalogFile = Fields.check(Schema.makeFilter(disagreement));

/** A session, as the catalog keeps it. */
export type CatalogEntry = Omit<typeof CatalogFile.Type, "schemaVersion">;

/** A file of the catalog's that holds no entry it can read. */
export interface UnreadableEntry {
  /** What its session is called here: what its file is, where that may be a session's. */
  readonly sessionId: string;
  readonly file: string;
  /** Whether its file is a session's, whose history and checkpoint are then its too. */
  readonly named: boolean;
  readonly reason: string;
}

export interface Listing {
  /** In the order the sessions were created. */
  readonly entries: ReadonlyArray<CatalogEntry>;
  readonly unreadable: ReadonlyArray<UnreadableEntry>;
}

export class Catalog extends Context.Service<
  Catalog,
  {
    readonly list: Effect.Effect<Listing, PlatformError.PlatformError>;
    readonly write: (
      entry: CatalogEntry,
    ) => Effect.Effect<void, PlatformError.PlatformError>;
    readonly remove: (
      sessionId: string,
    ) => Effect.Effect<void, PlatformError.PlatformError>;
    /** Removes one that could not be read. */
    readonly removeUnreadable: (
      entry: UnreadableEntry,
    ) => Effect.Effect<void, PlatformError.PlatformError>;
  }
>()("@bayma/persistence/Catalog") {}

const fileOf = (sessionId: string): string => `${sessionId}${EXTENSION}`;

/** What a session is called whose entry is in `file`, which names none. */
const unnamed = (file: string): string =>
  `corrupt_catalog_${new Bun.CryptoHasher("sha256").update(file).digest("hex")}`;

export const layer = Layer.effect(
  Catalog,
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { directory } = yield* StateDirectory;
    const sessions = path.join(directory, "sessions");
    yield* fs.makeDirectory(sessions, { recursive: true });
    const at = (file: string) => path.join(sessions, file);
    const remove = (file: string) => fs.remove(at(file), { force: true });

    const read = Effect.fnUntraced(function* (file: string) {
      const name = file.slice(0, -EXTENSION.length);
      const named = isPersistedId(name);
      const sessionId = named ? name : unnamed(file);
      const unreadable = (reason: string): UnreadableEntry => ({
        sessionId,
        file,
        named,
        reason,
      });
      if (!named) {
        return yield* Effect.fail(
          unreadable(
            `catalog filename ${JSON.stringify(file)} does not contain a safe persisted session ID`,
          ),
        );
      }
      const { schemaVersion: _version, ...entry } = yield* fs
        .readFileString(at(file))
        .pipe(
          Effect.flatMap(reading(CatalogFile)),
          Effect.mapError(({ message }) => unreadable(message)),
        );
      return yield* entry.sessionId === sessionId
        ? Effect.succeed(entry)
        : Effect.fail(
            unreadable(
              `catalog session id ${entry.sessionId} does not match filename ${sessionId}`,
            ),
          );
    });

    return Catalog.of({
      list: Effect.gen(function* () {
        const files = (yield* fs.readDirectory(sessions))
          .filter((file) => file.endsWith(EXTENSION))
          .toSorted();
        const [entries, unreadable] = yield* Effect.partition(files, read);
        return {
          entries: entries.toSorted(
            (one, other) => one.createdAtMs - other.createdAtMs,
          ),
          unreadable,
        };
      }),
      write: (entry) =>
        replaceFile(
          at(fileOf(entry.sessionId)),
          asText({ schemaVersion: SCHEMA_VERSION, ...entry }),
        ).pipe(Effect.provideService(FileSystem.FileSystem, fs)),
      remove: (sessionId) => remove(fileOf(sessionId)),
      removeUnreadable: ({ file }) => remove(file),
    });
  }),
);
