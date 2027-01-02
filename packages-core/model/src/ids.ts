/** What names a session, an exec or a checkpoint. */
import { Effect, Schema } from "effect";

/** An ID that is a file's name as it is, whatever file system keeps it. */
export const PersistedId = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u, {
    expected: "an ID of letters, digits, _ and -",
  }),
);

/** Whether `name` is one. */
export const isPersistedId = Schema.is(PersistedId);

/** What an ID begins with, which says what it names. */
export type IdKind = "ckpt" | "exec" | "sess";

/** An ID no one else has, of a `kind`. */
export const freshId = (kind: IdKind): Effect.Effect<string> =>
  Effect.sync(() => `${kind}_${crypto.randomUUID().replaceAll("-", "")}`);
