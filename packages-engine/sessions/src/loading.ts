/** What a server that starts makes of what the one before it kept of a session. */
import { type Unrestorable } from "@bayma/criu";
import { type Checkpoint, type ExecHistory, interrupted } from "@bayma/model";
import { type CatalogEntry, type UnreadableEntry } from "@bayma/persistence";
import { Duration, Option, Result } from "effect";

import { type SessionState } from "./state.ts";

/** How long a process snapshot that only another version of bayma can restore is kept for it. */
const UNRESTORABLE_KEPT = Duration.toMillis(Duration.weeks(1));

/** What was read of a session, or why it could not be. */
export interface Found {
  readonly entry: CatalogEntry;
  readonly history: Result.Result<ExecHistory, string>;
  readonly checkpoint: Result.Result<Option.Option<Checkpoint>, string>;
  /** Why its runtime does not restore that, if it does not. */
  readonly incompatible: Option.Option<string>;
  /** Why this server does not restore its process snapshot, if it does not. */
  readonly unrestorable: Option.Option<Unrestorable>;
}

/**
 * Why one that is to be suspended does not come back, if it does not. One that has a process snapshot
 * needs its checkpoint only where that does not restore, and finds then that it cannot be read.
 */
export const lostWith = (
  { checkpoint, incompatible }: Pick<Found, "checkpoint" | "incompatible">,
  {
    committed,
    snapshot,
  }: {
    /** Whether it ever committed a checkpoint. */
    readonly committed: boolean;
    readonly snapshot: boolean;
  },
): Option.Option<string> => {
  if (snapshot) {
    return Option.none();
  }
  return Result.match(checkpoint, {
    onFailure: Option.some,
    onSuccess: (found) =>
      Option.isNone(found) && committed
        ? Option.some("checkpoint is missing")
        : incompatible,
  });
};

/** The session it comes back as, at `atMs`: none of one that was closed, or ended with its server. */
export const loaded = (
  { entry, history, checkpoint, incompatible, unrestorable }: Found,
  atMs: number,
): Option.Option<SessionState> => {
  if (entry.closed || entry.durabilityMode === "ephemeral") {
    return Option.none();
  }
  const before = Option.fromNullishOr(entry.processSnapshot);
  // One that another version of bayma restores is kept for it, where that takes this one's place
  // again, until its session next runs, or for so long after it was taken.
  const kept = Option.filter(before, ({ createdAtMs }) =>
    Option.match(unrestorable, {
      onNone: () => true,
      onSome: ({ elsewhere }) =>
        elsewhere && atMs - createdAtMs < UNRESTORABLE_KEPT,
    }),
  );
  const committed = Option.flatMap(Result.getSuccess(checkpoint), (found) =>
    Option.map(found, ({ revision, updatedAtMs }) => ({
      revision,
      updatedAtMs,
    })),
  );
  const reason = Result.match(history, {
    onFailure: (why) => Option.some(`session history is unreadable: ${why}`),
    onSuccess: () =>
      entry.status === "quarantined"
        ? Option.fromNullishOr(entry.quarantineReason)
        : lostWith(
            { checkpoint, incompatible },
            {
              committed: entry.checkpointRevision !== undefined,
              snapshot: Option.isSome(kept),
            },
          ),
  });
  return Option.some({
    sessionId: entry.sessionId,
    runtimeId: Option.some(entry.runtimeId),
    title: entry.title,
    cwd: entry.cwd,
    status: Option.isSome(reason) ? "quarantined" : "suspended",
    quarantineReason: reason,
    durabilityMode: entry.durabilityMode,
    createdAtMs: entry.createdAtMs,
    updatedAtMs: Math.max(
      entry.updatedAtMs,
      Option.match(committed, {
        onNone: () => 0,
        onSome: ({ updatedAtMs }) => updatedAtMs,
      }),
    ),
    cols: entry.cols,
    rows: entry.rows,
    runtimeGeneration: entry.runtimeGeneration,
    checkpoint: committed,
    // A quarantined session comes back from nothing.
    snapshot: Option.isSome(reason) ? Option.none() : kept,
    unrestorable: Option.map(unrestorable, ({ reason: why }) => why),
    controller: Option.none(),
    observers: [],
    history: interrupted(
      Result.getOrElse(history, () => []),
      "server_restart",
      atMs,
    ),
    notice: Option.none(),
    kept: Result.isSuccess(history),
    unreadable: Option.none(),
  });
};

/** One whose catalog entry cannot be read, which can only be looked at, and closed. */
export const unloadable = (
  entry: UnreadableEntry,
  of: Pick<SessionState, "cols" | "cwd" | "rows">,
  atMs: number,
): SessionState => ({
  ...of,
  sessionId: entry.sessionId,
  runtimeId: Option.none(),
  title: `Unreadable session ${entry.sessionId}`,
  status: "quarantined",
  quarantineReason: Option.some(
    `session catalog is unreadable: ${entry.reason}`,
  ),
  durabilityMode: "checkpointed",
  createdAtMs: atMs,
  updatedAtMs: atMs,
  runtimeGeneration: 0,
  checkpoint: Option.none(),
  snapshot: Option.none(),
  unrestorable: Option.none(),
  controller: Option.none(),
  observers: [],
  history: [],
  notice: Option.none(),
  kept: false,
  unreadable: Option.some(entry),
});
