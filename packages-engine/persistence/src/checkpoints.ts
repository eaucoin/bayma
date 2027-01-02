/**
 * What each session comes back from, where its live state is gone: a manifest, and the payload in
 * it, or in a file beside it, whose digest it holds.
 */
import {
  Checkpoint,
  type CheckpointCommit,
  freshId,
  JSON_CODEC,
  LEGACY,
  MAX_CHECKPOINT_BYTES,
  Millis,
  PersistedId,
} from "@bayma/model";
import {
  Clock,
  Context,
  Effect,
  FileSystem,
  Layer,
  Option,
  Path,
  Predicate,
  Schema,
  Stream,
} from "effect";

import { StateDirectory } from "./directory.ts";
import { asText, readIfThere, reading, replaceFile } from "./files.ts";

const SCHEMA_VERSION = 1;
const MANIFEST = "manifest.json";
const PAYLOAD = "payload-";

/** A manifest, as its file holds it: those from before its version was said say none. */
export const ManifestFile = Schema.Union(
  Checkpoint.members.map((member) =>
    Schema.Struct({
      ...member.fields,
      schemaVersion: Schema.Literal(SCHEMA_VERSION).pipe(
        Schema.withDecodingDefaultKey(Effect.succeed(SCHEMA_VERSION)),
      ),
    }),
  ),
);

/** What a checkpoint was before it had a manifest. */
const LegacyFile = Schema.Struct({
  revision: PersistedId,
  updatedAtMs: Millis,
  value: Schema.Json,
});

/** A checkpoint is there, and cannot be read. */
export class CheckpointUnreadable extends Schema.TaggedError<CheckpointUnreadable>()(
  "CheckpointUnreadable",
  { reason: Schema.String },
) {
  override get message(): string {
    return `checkpoint is unreadable: ${this.reason}`;
  }
}

/** A checkpoint was not committed: the one before it stays. */
export class CheckpointNotCommitted extends Schema.TaggedError<CheckpointNotCommitted>()(
  "CheckpointNotCommitted",
  { reason: Schema.String },
) {
  override get message(): string {
    return this.reason;
  }
}

/** A session's checkpoint, and where its payload is, where that is a file of its own. */
export interface Committed {
  readonly manifest: Checkpoint;
  readonly payload: Option.Option<string>;
}

export class Checkpoints extends Context.Service<
  Checkpoints,
  {
    /** What `sessionId` last committed, its payload as it was then. */
    readonly read: (
      sessionId: string,
    ) => Effect.Effect<Option.Option<Committed>, CheckpointUnreadable>;
    /**
     * Commits what a runtime wrote, which takes the place of what was committed before once its
     * manifest does: a commit that fails leaves that as it was, and one over a checkpoint that
     * cannot be read is refused.
     */
    readonly commit: (
      sessionId: string,
      commit: CheckpointCommit,
    ) => Effect.Effect<
      Committed,
      CheckpointNotCommitted | CheckpointUnreadable
    >;
    readonly remove: (
      sessionId: string,
    ) => Effect.Effect<void, CheckpointNotCommitted>;
  }
>()("@bayma/persistence/Checkpoints") {}

/** What a payload is checked by. */
interface Digest {
  readonly byteLength: number;
  readonly sha256: string;
}

const digestOf = (text: string): Digest => ({
  byteLength: new TextEncoder().encode(text).length,
  sha256: new Bun.CryptoHasher("sha256").update(text).digest("hex"),
});

const sameDigest = (one: Digest, other: Digest): boolean =>
  one.byteLength === other.byteLength &&
  one.sha256.toLowerCase() === other.sha256.toLowerCase();

const refuse = (reason: string) =>
  Effect.fail(new CheckpointNotCommitted({ reason }));

const TOO_LARGE = `checkpoint payload exceeds ${MAX_CHECKPOINT_BYTES} bytes`;

/** Whether `value` holds a zero below zero, which JSON would make a zero of. */
const holdsNegativeZero = (value: Schema.Json): boolean =>
  typeof value === "object" && value !== null
    ? Object.values(value).some((each: Schema.Json) => holdsNegativeZero(each))
    : Object.is(value, -0);

const fromLegacy = ({
  revision,
  updatedAtMs,
  value,
}: typeof LegacyFile.Type): Checkpoint => ({
  schemaVersion: SCHEMA_VERSION,
  revision,
  updatedAtMs,
  runtimeId: LEGACY,
  ...JSON_CODEC,
  inlineJson: value,
  ...digestOf(JSON.stringify(value)),
  compatibility: {},
});

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { directory } = yield* StateDirectory;
  const root = path.join(directory, "checkpoints");
  yield* fs.makeDirectory(root, { recursive: true });
  const own = (sessionId: string, ...names: ReadonlyArray<string>) =>
    path.join(root, sessionId, ...names);
  const legacyOf = (sessionId: string) => path.join(root, `${sessionId}.json`);

  /** What `file` holds, as it is read, for `to` to take it too. */
  const digestOfFile = <E, R>(
    file: string,
    to: (
      bytes: Stream.Stream<Uint8Array, CheckpointNotCommitted>,
    ) => Effect.Effect<void, E, R>,
  ) =>
    Effect.gen(function* () {
      const { type, size } = yield* fs.stat(file);
      if (type !== "File") {
        return yield* refuse("checkpoint sidecar is not a regular file");
      }
      if (size > MAX_CHECKPOINT_BYTES) {
        return yield* refuse(TOO_LARGE);
      }
      const hash = new Bun.CryptoHasher("sha256");
      let byteLength = 0;
      yield* fs.stream(file).pipe(
        Stream.mapError(
          ({ message }) => new CheckpointNotCommitted({ reason: message }),
        ),
        Stream.tap((bytes) =>
          Effect.suspend(() => {
            byteLength += bytes.length;
            hash.update(bytes);
            return byteLength > MAX_CHECKPOINT_BYTES
              ? refuse(TOO_LARGE)
              : Effect.void;
          }),
        ),
        to,
      );
      return { byteLength, sha256: hash.digest("hex") };
    });

  const checked = Effect.fnUntraced(function* (
    sessionId: string,
    manifest: Checkpoint,
  ) {
    if (manifest.payloadKind === "json-inline") {
      return yield* sameDigest(
        manifest,
        digestOf(JSON.stringify(manifest.inlineJson)),
      )
        ? Effect.succeed({ manifest, payload: Option.none<string>() })
        : refuse("checkpoint inline JSON checksum mismatch");
    }
    const payload = own(sessionId, manifest.payloadPath);
    if (!(yield* fs.exists(payload))) {
      return yield* refuse("checkpoint sidecar payload is missing");
    }
    return yield* sameDigest(
      manifest,
      yield* digestOfFile(payload, Stream.runDrain),
    )
      ? Effect.succeed({ manifest, payload: Option.some(payload) })
      : refuse("checkpoint sidecar checksum mismatch");
  });

  const read = (
    sessionId: string,
  ): Effect.Effect<Option.Option<Committed>, CheckpointUnreadable> =>
    Effect.gen(function* () {
      // A manifest that cannot be read is never passed over for what was committed before it.
      const manifest = yield* readIfThere(own(sessionId, MANIFEST));
      if (Option.isSome(manifest)) {
        return Option.some(
          yield* checked(
            sessionId,
            yield* reading(ManifestFile)(manifest.value),
          ),
        );
      }
      const legacy = yield* readIfThere(legacyOf(sessionId));
      return Option.isNone(legacy)
        ? Option.none()
        : Option.some({
            manifest: fromLegacy(yield* reading(LegacyFile)(legacy.value)),
            payload: Option.none(),
          });
    }).pipe(
      Effect.mapError(
        ({ message }) => new CheckpointUnreadable({ reason: message }),
      ),
      Effect.provideService(FileSystem.FileSystem, fs),
    );

  /** Removes what was committed before `kept`, which once that is committed is only in the way. */
  const retire = (sessionId: string, kept: string) =>
    Effect.gen(function* () {
      yield* Effect.ignore(fs.remove(legacyOf(sessionId), { force: true }));
      for (const name of yield* fs.readDirectory(own(sessionId))) {
        yield* name.startsWith(PAYLOAD) && name !== kept
          ? Effect.ignore(fs.remove(own(sessionId, name), { force: true }))
          : Effect.void;
      }
    }).pipe(Effect.ignore);

  /** Keeps what `commit` says is the checkpoint's, and says what it is. */
  const keep = Effect.fnUntraced(function* (
    sessionId: string,
    commit: CheckpointCommit,
  ) {
    if (commit.payloadKind === "json-inline") {
      const inlineJson = yield* Schema.decodeUnknownEffect(Schema.Json)(
        commit.inlineJson ?? null,
      );
      const digest = digestOf(JSON.stringify(inlineJson));
      if (holdsNegativeZero(inlineJson)) {
        return yield* refuse("checkpoint JSON contains a non-canonical number");
      }
      return yield* digest.byteLength > MAX_CHECKPOINT_BYTES
        ? refuse(TOO_LARGE)
        : Effect.succeed({
            payloadKind: commit.payloadKind,
            inlineJson,
            ...digest,
          });
    }
    const extension = commit.payloadKind === "text-sidecar" ? ".txt" : ".bin";
    const name = `${PAYLOAD}${crypto.randomUUID()}${extension}`;
    const file = own(sessionId, name);
    const digest = yield* digestOfFile(
      commit.payloadPath,
      Stream.run(fs.sink(file, { flag: "wx" })),
    ).pipe(
      Effect.tapCause(() => Effect.ignore(fs.remove(file, { force: true }))),
    );
    return { payloadKind: commit.payloadKind, payloadPath: name, ...digest };
  });

  const commit = (sessionId: string, written: CheckpointCommit) =>
    Effect.gen(function* () {
      const before = yield* read(sessionId);
      yield* fs.makeDirectory(own(sessionId), { recursive: true });
      const { runtimeId, codecId, codecVersion, compatibility = {} } = written;
      const payload = yield* keep(sessionId, written);
      const manifest: Checkpoint = {
        schemaVersion: SCHEMA_VERSION,
        revision: yield* freshId("ckpt"),
        // Never before the one it takes the place of, whatever the clock says.
        updatedAtMs: Math.max(
          yield* Clock.currentTimeMillis,
          Option.match(before, {
            onNone: () => 0,
            onSome: ({ manifest: { updatedAtMs } }) => updatedAtMs,
          }),
        ),
        runtimeId,
        codecId,
        codecVersion,
        compatibility,
        ...payload,
      };
      const file =
        payload.payloadKind === "json-inline" ? "" : payload.payloadPath;
      yield* replaceFile(own(sessionId, MANIFEST), asText(manifest)).pipe(
        Effect.tapCause(() =>
          file === ""
            ? Effect.void
            : Effect.ignore(fs.remove(own(sessionId, file), { force: true })),
        ),
      );
      yield* retire(sessionId, file);
      return {
        manifest,
        payload:
          file === "" ? Option.none() : Option.some(own(sessionId, file)),
      };
    }).pipe(
      Effect.mapError((error) =>
        Predicate.isTagged(error, "CheckpointUnreadable")
          ? error
          : new CheckpointNotCommitted({ reason: error.message }),
      ),
      Effect.provideService(FileSystem.FileSystem, fs),
    );

  return Checkpoints.of({
    read,
    commit,
    remove: (sessionId) =>
      Effect.andThen(
        fs.remove(legacyOf(sessionId), { force: true }),
        fs.remove(own(sessionId), { recursive: true, force: true }),
      ).pipe(
        Effect.mapError(
          ({ message }) => new CheckpointNotCommitted({ reason: message }),
        ),
      ),
  });
});

export const layer = Layer.effect(Checkpoints, make);
