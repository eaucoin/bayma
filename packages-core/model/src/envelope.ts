/** What a runtime says of the exec it runs, a line of JSON for each. */
import { Schema } from "effect";

import { CheckpointCommit } from "./checkpoint.ts";

/** The most bytes of a message that are kept, by a runtime that says it and by its server. */
export const MESSAGE_BYTES = 65_536;

/** What stands in a message for its middle, where there was more of it. */
export const LEFT_OUT = "…Bayma truncated runtime message…";

export const Envelope = Schema.Union([
  Schema.Struct({
    kind: Schema.Literals(["stdout", "stderr", "result", "error"]),
    text: Schema.String,
  }),
  /** An image's file, which stays in place until its exec ends: it is copied as this is read. */
  Schema.Struct({
    kind: Schema.Literal("image"),
    payloadPath: Schema.NonEmptyString,
  }),
  /** What the exec commits as the session's checkpoint: as the runtime wrote it, or its JSON. */
  Schema.Struct({
    kind: Schema.Literal("checkpoint"),
    checkpoint: CheckpointCommit,
  }),
  Schema.Struct({ kind: Schema.Literal("checkpoint"), text: Schema.String }),
  /** The committed checkpoint stays: as the exec failed, or as it left it as it was. */
  Schema.Struct({
    kind: Schema.Literals(["checkpoint-preserved", "checkpoint-unchanged"]),
  }),
  Schema.Struct({ kind: Schema.Literal("done") }),
]);
export type Envelope = typeof Envelope.Type;
