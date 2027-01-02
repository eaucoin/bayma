/** A language's runtime, as sessions have it: how one starts, is given code, and says what comes of it. */
import { type ProcessSnapshot, type Unrestorable } from "@bayma/criu";
import {
  type CheckpointCodec,
  type DurabilityMode,
  type Envelope,
  type Exec,
  type RuntimeId,
} from "@bayma/model";
import { type Committed as Checkpoint } from "@bayma/persistence";
import { type Starting } from "@bayma/runtime-host";
import {
  Context,
  type Duration,
  type Effect,
  type Option,
  Schema,
  type Scope,
  type Stream,
} from "effect";

/** A runtime did not do what was asked of it. */
export class RuntimeFailed extends Schema.TaggedError<RuntimeFailed>()(
  "RuntimeFailed",
  { reason: Schema.String },
) {
  override get message(): string {
    return this.reason;
  }
}

/** A runtime is no more, which nothing of bayma's asked for. */
export class RuntimeLost extends Schema.TaggedError<RuntimeLost>()(
  "RuntimeLost",
  {
    reason: Schema.String,
    /** The limit its cgroup ran out of, where it has one, where the kernel killed it for its memory. */
    kill: Schema.Option(Schema.Struct({ limit: Schema.Option(Schema.String) })),
  },
) {
  override get message(): string {
    return `runtime process exited: ${this.reason}`;
  }
}

/** A session's runtime, at its prompt or running what it was given. */
export interface LiveRuntime {
  /** The PID of its root. */
  readonly pid: number;
  /** What it prints that none has taken yet, for one to take at a time, until it is no more. */
  readonly output: Stream.Stream<Uint8Array, RuntimeLost>;
  readonly write: (text: string) => Effect.Effect<void, RuntimeFailed>;
  /** Whether it is no more, or is about to be said to be. */
  readonly isGone: Effect.Effect<boolean>;
  /** Interrupts what it runs: softly, or not at all, for it to be started again. */
  readonly interrupt: Effect.Effect<"recycle" | "soft", RuntimeFailed>;
  readonly terminate: Effect.Effect<void, RuntimeFailed>;
  /** Dumps its process tree into `directory`, which ends it. */
  readonly snapshot: (
    directory: string,
  ) => Effect.Effect<ProcessSnapshot, RuntimeFailed>;
  /** Has it collect its garbage, where that takes much off what a save of the sandbox holds of it. */
  readonly collectGarbage: Option.Option<
    (within: Duration.Input) => Effect.Effect<void, RuntimeFailed>
  >;
}

/** What a runtime is to run. */
export interface Running {
  readonly sessionId: string;
  readonly execId: string;
  readonly code: string;
  readonly durabilityMode: DurabilityMode;
  readonly checkpoint: Option.Option<Checkpoint>;
  /**
   * Whether it reads the checkpoint only as the exec does, and commits none where the exec left it as
   * it was.
   */
  readonly checkpointReuse: boolean;
}

/** What was made of it, for as long as the scope it was made in lasts. */
export interface Prepared {
  /** What the runtime is written. */
  readonly input: string;
  /** Reads what it printed next: what it said in that, and whether the exec is over. */
  readonly hear: (text: string) => {
    readonly done: boolean;
    readonly envelopes: ReadonlyArray<Envelope>;
  };
}

export interface SessionRuntime {
  readonly runtimeId: RuntimeId;
  /** What it keeps of every cell it runs, where it keeps something, worded to follow "as it keeps". */
  readonly keepsOfEachCell: Option.Option<string>;
  readonly checkpointCodecs: ReadonlyArray<CheckpointCodec>;
  /** Starts one, which ends with its scope: it is at its first prompt once this succeeds. */
  readonly start: (
    starting: Starting,
  ) => Effect.Effect<LiveRuntime, RuntimeFailed, Scope.Scope>;
  /** Restores one dumped, at the prompt it was dumped at. */
  readonly restore: (
    starting: Starting,
    snapshot: ProcessSnapshot,
    directory: string,
  ) => Effect.Effect<LiveRuntime, RuntimeFailed, Scope.Scope>;
  /** That none can be dumped here, where none can, and what the operator is told of it, if anything. */
  readonly unsnapshottable: Effect.Effect<
    Option.Option<{ readonly told: Option.Option<string> }>
  >;
  /** Why one dumped into `directory` cannot be restored here, if it cannot. */
  readonly unrestorable: (
    snapshot: ProcessSnapshot,
    directory: string,
  ) => Effect.Effect<Option.Option<Unrestorable>>;
  readonly prepare: (
    running: Running,
  ) => Effect.Effect<Prepared, RuntimeFailed, Scope.Scope>;
  /** Code that shows whether one works, and why what came of it says it does not, if it does not. */
  readonly probe: {
    readonly code: string;
    readonly wrong: (exec: Exec) => Option.Option<string>;
  };
  /** What one of `pid`, which has ended, left in `scratchDir` that a save of the sandbox may map. */
  readonly leftBehind: (
    scratchDir: string,
    pid: number,
  ) => Effect.Effect<ReadonlyArray<string>>;
}

/** The runtimes the server hosts, in the order they are listed in. */
export class Runtimes extends Context.Service<
  Runtimes,
  ReadonlyMap<RuntimeId, SessionRuntime>
>()("@bayma/sessions/Runtimes") {}
