/** What is asked of sessions by the clients that control and observe them. */
import { type DurabilityMode, freshId, type SessionRole } from "@bayma/model";
import { Sandbox } from "@bayma/sandbox";
import { Clock, Duration, Effect, Option, Result } from "effect";

import { type Admission } from "./admission.ts";
import { Clients } from "./clients.ts";
import { type Containment } from "./containment.ts";
import { Refused, type SessionFailed } from "./errors.ts";
import { type Ledger } from "./ledger.ts";
import { type Lifecycle } from "./lifecycle.ts";
import { type Removal } from "./removal.ts";
import { controlledBy, type Roster } from "./roster.ts";
import {
  asFailed,
  execOf,
  failing,
  type Live,
  makeSession,
  release,
  type Session,
  stop,
} from "./session.ts";
import { type Settings } from "./settings.ts";
import {
  andThen,
  type Asked,
  asked,
  created,
  finished,
  idle,
  joined,
  left,
  nextOf,
  submitted,
  summaryOf,
  telling,
  unchanged,
} from "./state.ts";

/** What a session is asked for with. */
export interface Creating extends Pick<Asked, "cwd" | "runtimeId" | "title"> {
  readonly actorId: string;
  readonly role: SessionRole;
  readonly durabilityMode: DurabilityMode;
}

/** How long an interrupt waits for a runtime to have taken what it is to interrupt. */
const GIVEN_WITHIN = Duration.seconds(1);

/** Refuses what was asked of `session`, for what it is quarantined for. */
const quarantinedFor = (session: Session) =>
  Effect.fail(
    failing(
      session,
      Option.getOrElse(
        session.state.quarantineReason,
        () => "session is quarantined",
      ),
    ),
  );

export const makeRequests = Effect.fnUntraced(function* (
  roster: Roster,
  ledger: Ledger,
  { detached, runtimeOf, quarantine }: Containment,
  lifecycle: Lifecycle,
  { forget, remove }: Removal,
  { admit }: Admission,
  settings: Settings,
) {
  const clients = yield* Clients;
  const sandbox = yield* Sandbox;
  const { sessions, sessionOf, withSession, liveController } = roster;
  const { accepting, stopNotHeld } = roster;

  const create = Effect.fnUntraced(function* ({
    actorId,
    role,
    ...creating
  }: Creating) {
    yield* stopNotHeld;
    yield* accepting;
    const sessionId = yield* freshId("sess");
    const atMs = yield* Clock.currentTimeMillis;
    const { cols, rows } = settings;
    const session = makeSession(
      asked({ ...creating, sessionId, cols, rows }, atMs),
    );
    const starting = Effect.gen(function* () {
      const runtime = yield* runtimeOf(session);
      const live = yield* lifecycle.launch(session, runtime, "create");
      yield* asFailed(
        session,
        ledger.commit(session, (state, now) =>
          created(state, actorId, role, now),
        ),
      );
      yield* lifecycle.attend(session, runtime, live);
      return summaryOf(session.state);
    });
    /** One that could not be started is kept to be looked at, where it would be kept at all. */
    const unstarted = (error: SessionFailed) =>
      Effect.gen(function* () {
        if (creating.durabilityMode === "checkpointed") {
          yield* quarantine(session, error.message);
          return;
        }
        const cleanups = [
          yield* Effect.result(asFailed(session, stop(session))),
          yield* Effect.result(asFailed(session, forget(session.state))),
        ];
        sessions.delete(sessionId);
        const reasons = cleanups.flatMap((each) =>
          Option.toArray(
            Option.map(Result.getFailure(each), ({ message }) => message),
          ),
        );
        yield* reasons.length === 0
          ? Effect.void
          : Effect.fail(
              failing(
                session,
                `failed to create and clean up session ${sessionId}: ${[error.message, ...reasons].join("; ")}`,
              ),
            );
      });
    return yield* detached(
      session.lock.withPermit(
        Effect.gen(function* () {
          yield* admit(session);
          sessions.set(sessionId, session);
          return yield* Effect.tapError(starting, unstarted);
        }),
      ),
    );
  });

  const attach = Effect.fnUntraced(function* (
    sessionId: string,
    actorId: string,
    role: SessionRole,
  ) {
    if (role === "controller") {
      // Outside the session's lock: one that comes back meanwhile keeps its lease.
      const { state } = yield* sessionOf(sessionId);
      const holder = Option.filter(
        state.controller,
        (each) => each !== actorId,
      );
      const within = yield* Option.match(holder, {
        onNone: () => Effect.succeed(Duration.zero),
        onSome: clients.returnsWithin,
      });
      yield* Duration.toMillis(within) > 0
        ? sandbox.sleep(within)
        : Effect.void;
    }
    return yield* withSession(sessionId, (session) =>
      Effect.gen(function* () {
        if (role === "controller") {
          const holder = yield* liveController(session);
          if (Option.exists(holder, (each) => each !== actorId)) {
            return yield* new Refused({
              why: "controller-held",
              reason: "controller lease already held",
            });
          }
        } else if (Option.contains(session.state.controller, actorId)) {
          return yield* new Refused({
            why: "controller-observes",
            reason: "controller actor cannot also attach as an observer",
          });
        }
        yield* ledger.show(session, (state, atMs) =>
          joined(state, actorId, role, atMs),
        );
        return summaryOf(session.state);
      }),
    );
  });

  /** Brings `session` back, its lock held, where it has no runtime. */
  const revive = Effect.fnUntraced(function* (session: Session) {
    const { status, durabilityMode } = session.state;
    if (status === "quarantined") {
      return yield* quarantinedFor(session);
    }
    if (Option.isSome(session.live)) {
      return undefined;
    }
    if (durabilityMode === "ephemeral") {
      return yield* new Refused({
        why: "not-recoverable",
        reason:
          "ephemeral sessions do not support recovery after process restart",
      });
    }
    const runtime = yield* runtimeOf(session);
    yield* admit(session);
    return yield* lifecycle.recover(session, runtime);
  });

  const submit = (sessionId: string, actorId: string, code: string) =>
    Effect.andThen(
      stopNotHeld,
      Effect.flatMap(Effect.option(Effect.currentParentSpan), (span) =>
        withSession(sessionId, (session) =>
          Effect.gen(function* () {
            yield* controlledBy(session, actorId);
            yield* revive(session);
            const execId = yield* freshId("exec");
            yield* Option.match(span, {
              onNone: () => Effect.void,
              onSome: (each) =>
                Effect.sync(() => lifecycle.submissions.set(execId, each)),
            });
            // What ends one of its execs may quarantine it meanwhile, which holds no lock of its.
            const kept = yield* ledger
              .exclusively(
                Effect.suspend(() =>
                  session.state.status === "quarantined"
                    ? Effect.succeed(false)
                    : Effect.as(
                        ledger.within.commit(session, (state, atMs) =>
                          submitted(state, execId, code, atMs),
                        ),
                        true,
                      ),
                ),
              )
              .pipe(
                Effect.tapError(({ message }) =>
                  quarantine(
                    session,
                    `exec submission persistence failed: ${message}`,
                  ),
                ),
                (work) => asFailed(session, work),
              );
            if (!kept) {
              lifecycle.submissions.delete(execId);
              return yield* quarantinedFor(session);
            }
            yield* Option.match(session.live, {
              onNone: () => Effect.void,
              onSome: ({ wake }) => wake.open,
            });
            return { sessionId, execId };
          }),
        ),
      ),
    );

  /** Ends the exec that `live` is about to run, which then never starts: whether there was one. */
  const forestalled = (session: Session, live: Live) =>
    ledger.exclusively(
      Effect.suspend(() =>
        Option.match(
          Option.filter(nextOf(session.state), () => !live.spent),
          {
            onNone: () => Effect.succeed(false),
            onSome: (exec) =>
              Effect.as(
                ledger.within.commit(session, (state, atMs) =>
                  finished(state, exec, { how: "controller_request" }, atMs),
                ),
                true,
              ),
          },
        ),
      ),
    );

  /** Interrupts the exec that `live` runs: the runtime is started again where nothing less stops it. */
  const interrupting = Effect.fnUntraced(function* (
    session: Session,
    live: Live,
  ) {
    const runtime = yield* runtimeOf(session);
    if (Option.isNone(live.running) && (yield* forestalled(session, live))) {
      return;
    }
    const running = live.running;
    if (Option.isNone(running)) {
      return;
    }
    running.value.interrupting = true;
    // One its runtime is yet to be written would run once the runtime had been interrupted.
    yield* Effect.raceFirst(
      running.value.given.await,
      sandbox.sleep(GIVEN_WITHIN),
    );
    const how = yield* live.runtime.interrupt;
    const restart = yield* lifecycle.restartOf(session, runtime);
    const over = yield* ledger.exclusively(
      Effect.gen(function* () {
        // It may have ended by itself meanwhile, or its runtime may have.
        const exec = Option.filter(
          execOf(live),
          () => Option.getOrUndefined(live.running) === running.value,
        );
        if (Option.isNone(exec)) {
          return true;
        }
        yield* ledger.within.commit(session, (state, atMs) =>
          andThen(
            finished(state, exec.value, { how: "controller_request" }, atMs),
            (next) =>
              how === "soft"
                ? idle(next, "interrupted")
                : telling(next, { returnedFrom: "interrupt", restart }),
          ),
        );
        live.spent = how === "recycle";
        yield* release(live, running.value);
        return how === "soft";
      }),
    );
    yield* over
      ? Effect.void
      : lifecycle.recycle(session, runtime, "interrupt");
  });

  const interrupt = (sessionId: string, actorId: string) =>
    withSession(sessionId, (session) =>
      Effect.gen(function* () {
        yield* controlledBy(session, actorId);
        yield* Option.match(session.live, {
          onNone: () => Effect.void,
          onSome: (live) =>
            interrupting(session, live).pipe(
              Effect.catch(({ message }) =>
                Effect.gen(function* () {
                  // One whose start again failed is quarantined for that.
                  yield* session.state.status === "quarantined"
                    ? Effect.void
                    : quarantine(
                        session,
                        `session interrupt failed: ${message}`,
                      );
                  return yield* failing(session, message);
                }),
              ),
            ),
        });
        return summaryOf(session.state);
      }),
    );

  const resize = (
    sessionId: string,
    actorId: string,
    cols: number,
    rows: number,
  ) =>
    withSession(sessionId, (session) =>
      Effect.gen(function* () {
        yield* controlledBy(session, actorId);
        yield* ledger
          .commit(session, (state, atMs) =>
            unchanged({
              ...state,
              cols,
              rows,
              updatedAtMs: Math.max(atMs, state.updatedAtMs),
            }),
          )
          .pipe(
            Effect.tapError(({ message }) =>
              quarantine(session, `session resize failed: ${message}`),
            ),
            (kept) => asFailed(session, kept),
          );
        return summaryOf(session.state);
      }),
    );

  const detach = (sessionId: string, actorId: string) =>
    withSession(sessionId, (session) =>
      Effect.map(
        ledger.show(session, (state, atMs) => left(state, actorId, true, atMs)),
        () => summaryOf(session.state),
      ),
    );

  const close = (sessionId: string, actorId: string) =>
    withSession(
      sessionId,
      (session) =>
        Effect.gen(function* () {
          yield* controlledBy(session, actorId);
          yield* stop(session);
          return yield* remove(session, "closed");
        }),
      { closedToo: true },
    );

  /** An actor's client is gone, from every session. */
  const releaseActor = (actorId: string) =>
    Effect.forEach(
      [...sessions.keys()],
      (sessionId) =>
        Effect.ignore(
          withSession(sessionId, (session) =>
            ledger.show(session, (state, atMs) =>
              left(state, actorId, false, atMs),
            ),
          ),
        ),
      { discard: true },
    );

  return {
    create,
    attach,
    detach,
    resize,
    submit,
    interrupt,
    close,
    releaseActor,
  };
});
