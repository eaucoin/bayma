/** A session, as the server that runs it has it: what it is, and the runtime it has, if it has one. */
import { type Exec, type ExecHistory } from "@bayma/model";
import {
  Deferred,
  Effect,
  Exit,
  type Latch,
  Option,
  Scope,
  Semaphore,
} from "effect";

import { type EventLog, makeEventLog } from "./event-log.ts";
import { type Identity } from "./clients.ts";
import { SessionFailed } from "./errors.ts";
import { type Output } from "./output.ts";
import { type LiveRuntime, type Prepared } from "./runtime.ts";
import { type SessionState } from "./state.ts";

/** The exec a runtime runs. */
export interface Running {
  readonly prepared: Prepared;
  readonly decoder: TextDecoder;
  /** Open once its runtime was written it. */
  readonly given: Latch.Latch;
  /** Done once it has ended, however it did. */
  readonly over: Deferred.Deferred<void>;
  output: Output;
  /** How many pieces of what the runtime printed its clients were told. */
  pieces: number;
  /** Whether it is being interrupted: it has been, then, even where it ends by itself meanwhile. */
  interrupting: boolean;
}

/** A session's runtime. */
export interface Live {
  readonly runtime: LiveRuntime;
  /** It ends with this. */
  readonly scope: Scope.Closeable;
  /** What listens to it, and what gives it execs to run, which end before it does. */
  readonly attending: Scope.Closeable;
  /** Open where there may be an exec for it to run. */
  readonly wake: Latch.Latch;
  /**
   * What it held of its own as it started or was restored, which the runtime memory budget counts
   * from: nothing where that cannot be told, or there is no budget for it.
   */
  readonly startedHolding: Option.Option<number>;
  running: Option.Option<Running>;
  /** Whether it is given nothing more to run, as another is to take its place. */
  spent: boolean;
  /** Whether the operator was told that what it holds cannot be told. */
  untold: boolean;
}

export interface Session {
  readonly sessionId: string;
  /** Held by what starts, stops or changes it, one at a time. */
  readonly lock: Semaphore.Semaphore;
  readonly events: EventLog;
  /** Changed by the ledger alone. */
  state: SessionState;
  /** The history its file holds. */
  written: ExecHistory;
  /** Changed only with the lock held. */
  live: Option.Option<Live>;
  /** Whether it counts as live, as it does once it is let in, before its runtime has started. */
  admitted: boolean;
  /**
   * When the kernel last killed its runtime for its memory, and when one last ended otherwise with no
   * exec running: in nanoseconds of a clock nobody sets.
   */
  killedAt: Option.Option<bigint>;
  endedIdleAt: Option.Option<bigint>;
  /**
   * Whether the runtime memory budget counts for it: no more, once the first exec after it was started
   * again from its checkpoint for that brought it past the budget again, as every one would.
   */
  budget: "counts" | "restarted" | "stands down";
}

export const makeSession = (
  state: SessionState,
  written: ExecHistory = [],
): Session => ({
  sessionId: state.sessionId,
  lock: Semaphore.makeUnsafe(1),
  events: makeEventLog(),
  state,
  written,
  live: Option.none(),
  admitted: false,
  killedAt: Option.none(),
  endedIdleAt: Option.none(),
  budget: "counts",
});

/** Whether `live` runs `running`, which something else may have ended. */
export const isRunning = (live: Live, running: Running): boolean =>
  Option.getOrUndefined(live.running) === running;

/** `live` runs `running` no more, which has ended. */
export const release = (live: Live, running: Running): Effect.Effect<void> =>
  Effect.suspend(() => {
    live.running = Option.none();
    return Effect.asVoid(Deferred.succeed(running.over, undefined));
  });

/** Whether `live` is the runtime that `session` has. */
export const has = (session: Session, live: Live): boolean =>
  Option.getOrUndefined(session.live) === live;

/** What `live` runs. */
export const execOf = ({ running }: Live): Option.Option<Exec> =>
  Option.map(running, ({ output }) => output.exec);

/** `session` has no runtime any more. */
export const put = (session: Session, live: Live) =>
  Effect.gen(function* () {
    yield* Scope.close(live.scope, Exit.void);
    session.live = Option.none();
    session.admitted = false;
    yield* Option.match(live.running, {
      onNone: () => Effect.void,
      onSome: (running) => release(live, running),
    });
  });

/** Nothing attends to `live` any more, whose end is then nobody's to come back from. */
export const leave = (live: Live) =>
  Effect.suspend(() => {
    live.spent = true;
    return Scope.close(live.attending, Exit.void);
  });

/** What an operator is told `session` is, beside what happened to it. */
export const attributesOf = ({
  sessionId,
  state,
}: Session): Readonly<Record<string, string>> => ({
  "bayma.session.id": sessionId,
  ...Option.match(state.runtimeId, {
    onNone: () => ({}),
    onSome: (runtimeId) => ({ "bayma.runtime": runtimeId }),
  }),
});

export const identityOf = ({ sessionId, state }: Session): Identity => ({
  sessionId,
  runtimeId: Option.getOrUndefined(state.runtimeId),
});

/** What `session` did not do, for `reason`. */
export const failing = (session: Session, reason: string) =>
  new SessionFailed({ sessionId: session.sessionId, reason });

/** `work`, whose failure is the session's. */
export const asFailed = <A, R>(
  session: Session,
  work: Effect.Effect<A, { readonly message: string }, R>,
): Effect.Effect<A, SessionFailed, R> =>
  Effect.mapError(work, ({ message }) => failing(session, message));

/** Ends the runtime `session` has, if it has one. One that does not end stays its, to be ended again. */
export const stop = (session: Session): Effect.Effect<void, SessionFailed> =>
  Option.match(session.live, {
    onNone: () =>
      Effect.sync(() => {
        session.admitted = false;
      }),
    onSome: (live) =>
      Effect.gen(function* () {
        yield* leave(live);
        yield* live.runtime.terminate;
        yield* put(session, live);
      }).pipe(
        Effect.mapError(({ message }) =>
          failing(
            session,
            `failed to stop runtime for ${session.sessionId}: ${message}`,
          ),
        ),
      ),
  });
