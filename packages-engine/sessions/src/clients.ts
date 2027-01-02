/** Whom the sessions' clients are: actors, one for each, which come and go. */
import { type SessionEvent } from "@bayma/model";
import { Context, Duration, Effect } from "effect";

/** Which session something is of, as its telemetry says. */
export interface Identity {
  readonly sessionId: string;
  readonly runtimeId?: string | undefined;
}

export class Clients extends Context.Reference<{
  /** Tells `actorIds` what happened. */
  readonly tell: (
    actorIds: ReadonlyArray<string>,
    event: SessionEvent,
  ) => Effect.Effect<void>;
  /** Whether an actor's client is still there: what one that is not has control of may be taken over. */
  readonly isLive: (actorId: string) => Effect.Effect<boolean>;
  /**
   * For how long an actor whose client has lost its connections may yet come back: nothing for one
   * that is connected, or gone.
   */
  readonly returnsWithin: (actorId: string) => Effect.Effect<Duration.Duration>;
}>("@bayma/sessions/Clients", {
  defaultValue: () => ({
    tell: () => Effect.void,
    isLive: () => Effect.succeed(true),
    returnsWithin: () => Effect.succeed(Duration.zero),
  }),
}) {}

/** What is measured of sessions, besides the spans of what they do. */
export class Measures extends Context.Reference<{
  /** Something happened to a session, or to none of them. */
  readonly happened: (
    event: SessionEvent,
    of: Identity | undefined,
  ) => Effect.Effect<void>;
  /** Something a session did `took` so many seconds. */
  readonly took: (
    what: "exec" | "recovery" | "runtime start",
    seconds: number,
    of: Identity,
    labels: Readonly<Record<string, string>>,
  ) => Effect.Effect<void>;
  /** A runtime was restored, or why not. */
  readonly restored: (
    outcome: "failed" | "pids_taken" | "restored",
  ) => Effect.Effect<void>;
}>("@bayma/sessions/Measures", {
  defaultValue: () => ({
    happened: () => Effect.void,
    took: () => Effect.void,
    restored: () => Effect.void,
  }),
}) {}
