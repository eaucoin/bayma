/** A checkpoint: what a session comes back from, where its live state is gone. */
import { Option, Schema } from "effect";

import { Millis } from "./exec.ts";
import { PersistedId } from "./ids.ts";
import { type RuntimeId } from "./runtime.ts";

/** The most a checkpoint's payload may hold. */
export const MAX_CHECKPOINT_BYTES = 64 * 1024 * 1024;

const Version = Schema.Int.check(Schema.isGreaterThan(0));
const ByteLength = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const Sha256 = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/iu));

/** What made a checkpoint, for what restores it to compare itself with. */
export const Compatibility = Schema.Struct({
  runtimeVersion: Schema.optionalKey(Schema.String),
  languageVersion: Schema.optionalKey(Schema.String),
  adapterVersion: Schema.optionalKey(Schema.String),
  platform: Schema.optionalKey(Schema.String),
  arch: Schema.optionalKey(Schema.String),
});
export type Compatibility = typeof Compatibility.Type;

/** How a checkpoint is encoded, and whether its payload is JSON beside it or a file of its own. */
const Encoding = {
  codecId: Schema.NonEmptyString,
  codecVersion: Version,
};
const Sidecar = Schema.Literals(["binary-sidecar", "text-sidecar"]);

export interface CheckpointCodec {
  readonly codecId: string;
  readonly codecVersion: number;
  readonly payloadKind: "json-inline" | typeof Sidecar.Type;
}

/** What every checkpoint that is JSON is encoded with. */
export const JSON_CODEC = {
  codecId: "json-v1",
  codecVersion: 1,
  payloadKind: "json-inline",
} as const satisfies CheckpointCodec;

const CommitFields = {
  runtimeId: Schema.NonEmptyString,
  ...Encoding,
  byteLength: Schema.optionalKey(ByteLength),
  sha256: Schema.optionalKey(Sha256),
  compatibility: Schema.optionalKey(Compatibility),
};

/** A checkpoint as a runtime says it wrote it, to commit. */
export const CheckpointCommit = Schema.Union([
  Schema.Struct({
    ...CommitFields,
    payloadKind: Schema.Literal("json-inline"),
    inlineJson: Schema.Unknown,
  }),
  Schema.Struct({
    ...CommitFields,
    payloadKind: Sidecar,
    /** Where the runtime wrote it. */
    payloadPath: Schema.NonEmptyString,
  }),
]);
export type CheckpointCommit = typeof CheckpointCommit.Type;

const ManifestFields = {
  schemaVersion: Schema.Literal(1),
  revision: PersistedId,
  updatedAtMs: Millis,
  runtimeId: Schema.NonEmptyString,
  ...Encoding,
  byteLength: ByteLength.check(
    Schema.isLessThanOrEqualTo(MAX_CHECKPOINT_BYTES),
  ),
  sha256: Sha256,
  compatibility: Compatibility,
};

/** A session's committed checkpoint, as its manifest says it. */
export const Checkpoint = Schema.Union([
  Schema.Struct({
    ...ManifestFields,
    payloadKind: Schema.Literal("json-inline"),
    inlineJson: Schema.Json,
  }),
  Schema.Struct({
    ...ManifestFields,
    payloadKind: Sidecar,
    /** A file beside the manifest. */
    payloadPath: Schema.NonEmptyString.check(
      Schema.isPattern(/^(?!\.{1,2}$)[^/]+$/u, {
        expected:
          "a file's name: checkpoint sidecar payload path must be a filename",
      }),
    ),
  }),
]);
export type Checkpoint = typeof Checkpoint.Type;

/** The runtime of checkpoints from before they said which they are of. */
export const LEGACY = "legacy";

/** Why `checkpoint` is not one that the runtime `runtimeId`, which has `codecs`, can restore, if it is not. */
export const incompatible = (
  checkpoint: CheckpointCodec & { readonly runtimeId: string },
  runtimeId: RuntimeId,
  codecs: ReadonlyArray<CheckpointCodec>,
): Option.Option<string> => {
  const { codecId, codecVersion, payloadKind } = checkpoint;
  const legacy = checkpoint.runtimeId === LEGACY;
  if (!legacy && checkpoint.runtimeId !== runtimeId) {
    return Option.some(
      `checkpoint runtime ${checkpoint.runtimeId} is incompatible with ${runtimeId}`,
    );
  }
  const readable = codecs.some(
    (codec) =>
      codec.codecId === codecId &&
      codec.codecVersion === codecVersion &&
      codec.payloadKind === payloadKind &&
      (!legacy || codecId === JSON_CODEC.codecId),
  );
  return readable
    ? Option.none()
    : Option.some(
        `checkpoint codec ${codecId}@${codecVersion}/${payloadKind} is incompatible with ${runtimeId}`,
      );
};
