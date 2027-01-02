/** The sessions a server has, and whether it takes what is asked of them. */
import { type Exec } from "@bayma/model";
import { Clock, Effect, Option } from "effect";

import { Clients } from "./clients.ts";
import { type Containment } from "./containment.ts";
import {
  Refused,
  ServerStopping,
  UnknownExec,
  UnknownSession,
} from "./errors.ts";
import { type Session } from "./session.ts";

/** Refuses what only the actor that controls `session` may ask. */
export const controlledBy = ({ state }: Session, actorId: string) =>
  Option.contains(state.controller, actorId)
    ? Effect.void
    : Effect.fail(
        new Refused({
          why: "not-controller",
          reason: "write action requires controller lease",
        }),
      );

export const makeRoster = Effect.fnUntraced(function* ({
  detached,
}: Containment) {
  const clients = yield* Clients;
  const sessions = new Map<string, Session>();
  let stopHeldFor = Option.none<string>();
  let stopping = false;
  /** When the server started, or the last exec of a session since gone ended. */
  let goneIdleSinceMs = yield* Clock.currentTimeMillis;

  const sessionOf = (sessionId: string) =>
    Effect.suspend(() => {
      const session = sessions.get(sessionId);
      return session === undefined
        ? Effect.fail(new UnknownSession({ sessionId }))
        : Effect.succeed(session);
    });

  const execIn = (
    sessionId: string,
    execId: string,
  ): Effect.Effect<Exec, UnknownExec | UnknownSession> =>
    Effect.flatMap(sessionOf(sessionId), ({ state }) => {
      const exec = state.history.find((each) => each.execId === execId);
      return exec === undefined
        ? Effect.fail(new UnknownExec({ execId }))
        : Effect.succeed(exec);
    });

  const accepting = Effect.suspend(() =>
    stopping
      ? Effect.fail(
          new Refused({
            why: "shutting-down",
            reason: "session manager is shutting down",
          }),
        )
      : Effect.void,
  );

  const stopNotHeld = Effect.suspend(() =>
    Option.match(stopHeldFor, {
      onNone: () => Effect.void,
      onSome: (reason) => Effect.fail(new ServerStopping({ reason })),
    }),
  );

  /** Does `work` with the session's lock held, to its end, whoever waits for it. */
  const withSession = <A, E>(
    sessionId: string,
    work: (session: Session) => Effect.Effect<A, E>,
    { closedToo = false }: { readonly closedToo?: boolean } = {},
  ) =>
    Effect.gen(function* () {
      yield* accepting;
      const session = yield* sessionOf(sessionId);
      return yield* detached(
        session.lock.withPermit(
          Effect.gen(function* () {
            if (sessions.get(sessionId) !== session) {
              return yield* new UnknownSession({ sessionId });
            }
            if (session.state.status === "closed" && !closedToo) {
              return yield* new Refused({
                why: "session-closed",
                reason: `session ${sessionId} is closed`,
              });
            }
            return yield* work(session);
          }),
        ),
      );
    });

  /** Who controls `session`, unless their client is gone. */
  const liveController = ({ state }: Session) =>
    Option.match(state.controller, {
      onNone: () => Effect.succeedNone,
      onSome: (actorId) =>
        Effect.map(clients.isLive(actorId), (live) =>
          live ? Option.some(actorId) : Option.none<string>(),
        ),
    });

  return {
    sessions,
    sessionOf,
    execIn,
    accepting,
    stopNotHeld,
    withSession,
    liveController,
    /** The last exec of a session that is no more ended at `atMs`. */
    gone: (atMs: number) =>
      Effect.sync(() => {
        goneIdleSinceMs = Math.max(goneIdleSinceMs, atMs);
      }),
    goneIdleSinceMs: Effect.sync(() => goneIdleSinceMs),
    /** The server holds its stop, for `reason`: those execs it has carry on, and it takes no more. */
    holdStop: (reason: string) =>
      Effect.sync(() => {
        stopHeldFor = Option.some(reason);
      }),
    releaseStop: Effect.sync(() => {
      stopHeldFor = Option.none();
    }),
    /** From now on it takes nothing. */
    stop: Effect.sync(() => {
      stopping = true;
    }),
  };
});

export type Roster = Effect.Success<ReturnType<typeof makeRoster>>;
