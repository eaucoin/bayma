/** A session: what its clients are told of it. */
import { Schema } from "effect";

import { type RuntimeId } from "./runtime.ts";

export const SessionStatus = Schema.Literals([
  "live_idle",
  "live_busy",
  "suspended",
  "recovering",
  "quarantined",
  "closed",
]);
export type SessionStatus = typeof SessionStatus.Type;

/** Whether a session keeps what it checkpoints, and comes back from it. */
export const DurabilityMode = Schema.Literals(["ephemeral", "checkpointed"]);
export type DurabilityMode = typeof DurabilityMode.Type;

/** What an actor, one client's connection, may do with a session. */
export const SessionRole = Schema.Literals(["controller", "observer"]);
export type SessionRole = typeof SessionRole.Type;

export interface SessionSummary {
  readonly sessionId: string;
  /** None of one whose catalog entry cannot be read. */
  readonly runtimeId?: RuntimeId | undefined;
  readonly title: string;
  readonly cwd: string;
  readonly status: SessionStatus;
  readonly quarantineReason?: string | undefined;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
  readonly controllerActorId?: string | undefined;
  readonly observerActorIds: ReadonlyArray<string>;
  readonly historyLength: number;
}

export interface SessionDetail extends SessionSummary {
  readonly activeExecId?: string | undefined;
  readonly queuedExecIds: ReadonlyArray<string>;
  readonly latestExecId?: string | undefined;
  readonly execCount: number;
}

/** An exec that runs, by its session's and its own ID. */
export const RunningExec = Schema.Struct({
  sessionId: Schema.String,
  execId: Schema.String,
});
export type RunningExec = typeof RunningExec.Type;

/**
 * The execs clients submitted that have not ended, across every session: what a host that runs bayma
 * releases it on, once none is left.
 */
export interface ExecActivity {
  readonly execsRunning: number;
  readonly execsQueued: number;
  readonly running: ReadonlyArray<RunningExec>;
  /**
   * When the last exec ended, or the server started if none has since; null while any is running or
   * queued.
   */
  readonly idleSinceMs: number | null;
  /** The state directory's generation: a save of the sandbox that caught another may no longer be restored. */
  readonly generation: number;
}

/**
 * What a save of the sandbox caught: the state generation, which it may be restored at only while it
 * is the one on the disk, and the execs that ran.
 */
export const SandboxSave = Schema.Struct({
  generation: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  running: Schema.Array(RunningExec),
});
export type SandboxSave = typeof SandboxSave.Type;
