/** Why a session's runtime did not do what it was asked, or is no more. */
import { ranOutOf } from "@bayma/process";
import { Option, Schema } from "effect";

const Ended = {
  session: Schema.String,
  /** What it exited with, or the signal it was killed by. */
  code: Schema.Option(Schema.Int),
  signal: Schema.Option(Schema.String),
};

const ending = ({
  code,
  signal,
}: {
  readonly code: Option.Option<number>;
  readonly signal: Option.Option<string>;
}): string =>
  `(code=${Option.getOrElse(code, () => "null")}, signal=${Option.getOrElse(signal, () => "none")})`;

/** It exited, or was killed, when nothing asked it to. */
export class RuntimeEnded extends Schema.TaggedError<RuntimeEnded>()(
  "RuntimeEnded",
  Ended,
) {
  override get message(): string {
    return `transport session ${this.session} exited unexpectedly ${ending(this)}`;
  }
}

/** The kernel killed it for its memory, which its session comes back from. */
export class RuntimeKilledForMemory extends Schema.TaggedError<RuntimeKilledForMemory>()(
  "RuntimeKilledForMemory",
  {
    ...Ended,
    /** The limit its cgroup ran out of, where it has one. */
    limit: Schema.Option(Schema.String),
  },
) {
  override get message(): string {
    return `transport session ${this.session} ${ranOutOf(this)} and was killed by the kernel ${ending(this)}`;
  }
}

/** It could not be started. */
export class RuntimeNotStarted extends Schema.TaggedError<RuntimeNotStarted>()(
  "RuntimeNotStarted",
  { session: Schema.String, code: Schema.String, reason: Schema.String },
) {
  override get message(): string {
    return `transport session ${this.session} failed to start: ${this.reason}`;
  }
}

/** It can be read from, or written to, no more. */
export class StreamFailed extends Schema.TaggedError<StreamFailed>()(
  "StreamFailed",
  {
    session: Schema.String,
    stream: Schema.Literals(["stdin", "stdout", "stderr"]),
    reason: Schema.String,
  },
) {
  override get message(): string {
    return `transport session ${this.session} ${this.stream} failed: ${this.reason}`;
  }
}

/** Why a runtime is no more. */
export const RuntimeGone = Schema.Union([
  RuntimeEnded,
  RuntimeKilledForMemory,
  StreamFailed,
]);
export type RuntimeGone = typeof RuntimeGone.Type;

/** It ended before it prompted, having said this. */
export class RuntimeNeverPrompted extends Schema.TaggedError<RuntimeNeverPrompted>()(
  "RuntimeNeverPrompted",
  { gone: RuntimeGone, said: Schema.String },
) {
  override get message(): string {
    return this.said === ""
      ? this.gone.message
      : `${this.gone.message}\n${this.said}`;
  }
}

/** It did not prompt in the time it had. */
export class PromptTimedOut extends Schema.TaggedError<PromptTimedOut>()(
  "PromptTimedOut",
  { session: Schema.String, millis: Schema.Finite },
) {
  override get message(): string {
    return `timed out waiting for prompt for ${this.session} after ${this.millis} ms`;
  }
}

/** It did not answer a probe in the time it had. */
export class ProbeTimedOut extends Schema.TaggedError<ProbeTimedOut>()(
  "ProbeTimedOut",
  { session: Schema.String },
) {
  override get message(): string {
    return `timed out waiting for the runtime of ${this.session} to answer its probe`;
  }
}

/** It lives on, though it was killed. */
export class NotTerminated extends Schema.TaggedError<NotTerminated>()(
  "NotTerminated",
  { session: Schema.String, millis: Schema.Finite },
) {
  override get message(): string {
    return `transport session ${this.session} did not exit within ${this.millis} ms of forced termination`;
  }
}

/** It was not dumped, or was and lives on. */
export class SnapshotFailed extends Schema.TaggedError<SnapshotFailed>()(
  "SnapshotFailed",
  { session: Schema.String, reason: Schema.String },
) {
  override get message(): string {
    return this.reason;
  }
}

/** It was not restored. */
export class RestoreFailed extends Schema.TaggedError<RestoreFailed>()(
  "RestoreFailed",
  { session: Schema.String, reason: Schema.String },
) {
  override get message(): string {
    return `restoring session ${this.session} failed:\n${this.reason}`;
  }
}
