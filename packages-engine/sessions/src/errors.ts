/** Why a session did not do what it was asked. */
import { Schema } from "effect";

export class UnknownSession extends Schema.TaggedError<UnknownSession>()(
  "UnknownSession",
  { sessionId: Schema.String },
) {
  override get message(): string {
    return `unknown session ${this.sessionId}`;
  }
}

export class UnknownExec extends Schema.TaggedError<UnknownExec>()(
  "UnknownExec",
  { execId: Schema.String },
) {
  override get message(): string {
    return `unknown exec ${this.execId}`;
  }
}

/** An exec showed no image in its message `seq`, or that is not kept. */
export class NoImage extends Schema.TaggedError<NoImage>()("NoImage", {
  execId: Schema.String,
  seq: Schema.Finite,
}) {
  override get message(): string {
    return `exec ${this.execId} has no image at seq ${this.seq}`;
  }
}

/** What was asked is not to be had as the session, or the server, is. */
export class Refused extends Schema.TaggedError<Refused>()("Refused", {
  why: Schema.Literals([
    "capacity-exhausted",
    "controller-held",
    "controller-observes",
    "not-controller",
    "not-recoverable",
    "session-closed",
    "shutting-down",
    "unhosted-runtime",
  ]),
  reason: Schema.String,
}) {
  override get message(): string {
    return this.reason;
  }
}

/**
 * The server holds its stop for a save of its sandbox, and takes no new session and no new exec until
 * it lets the stop go.
 */
export class ServerStopping extends Schema.TaggedError<ServerStopping>()(
  "ServerStopping",
  { reason: Schema.String },
) {
  override get message(): string {
    return this.reason;
  }
}

/** The session, or what was asked of it, failed: most often it is quarantined, for `reason`. */
export class SessionFailed extends Schema.TaggedError<SessionFailed>()(
  "SessionFailed",
  { sessionId: Schema.String, reason: Schema.String },
) {
  override get message(): string {
    return this.reason;
  }
}

/** The sandbox was saved, and its state directory has moved on since: the save may not run on. */
export class SaveOutlived extends Schema.TaggedError<SaveOutlived>()(
  "SaveOutlived",
  { reason: Schema.String },
) {
  override get message(): string {
    return this.reason;
  }
}

/** Not all of what stops with the server did as it should. */
export class ShutdownFailed extends Schema.TaggedError<ShutdownFailed>()(
  "ShutdownFailed",
  { reasons: Schema.Array(Schema.String) },
) {
  override get message(): string {
    return `session manager shutdown failed: ${this.reasons.join("; ")}`;
  }
}
