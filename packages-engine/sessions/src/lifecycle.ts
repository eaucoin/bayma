/** How a session's runtime starts, comes back, is attended to, and ends. */
import { lostPids, type ProcessSnapshot } from "@bayma/criu";
import { type Exec, type ExecNotice, type Restart } from "@bayma/model";
import { ranOutOf } from "@bayma/process";
import { Sandbox } from "@bayma/sandbox";
import {
  Cause,
  Clock,
  Duration,
  Effect,
  Exit,
  Latch,
  Option,
  Predicate,
  Scope,
  Result,
  Stream,
  type Tracer,
} from "effect";

import { budgetOf, mebibytes } from "./budget.ts";
import { Measures } from "./clients.ts";
import { type Containment } from "./containment.ts";
import { type Directories } from "./directories.ts";
import { type SessionFailed } from "./errors.ts";
import { type Execs } from "./execs.ts";
import { type Ledger } from "./ledger.ts";
import { makeMeasured } from "./measuring.ts";
import { HostMemory } from "./memory.ts";
import {
  type LiveRuntime,
  type RuntimeFailed,
  type RuntimeLost,
  type SessionRuntime,
} from "./runtime.ts";
import {
  asFailed,
  attributesOf,
  execOf,
  failing,
  has,
  type Live,
  release,
  type Session,
  stop,
} from "./session.ts";
import { type Settings } from "./settings.ts";
import {
  andThen,
  finished,
  hosted,
  nextOf,
  recovered,
  recovering,
  recycled,
  runtimeLost,
  spent,
  telling,
  unchanged,
} from "./state.ts";

/**
 * How long after the kernel killed a session's runtime for its memory one it kills again is not
 * started again, its session quarantined instead, and the same of one that ended otherwise with no
 * exec running: a runtime that ends as it comes back, or at once after, would otherwise be started
 * again without end. One that an exec ends is started again however often, as each takes a client to
 * ask for it.
 */
export const ENDS_APART = Duration.minutes(1);

const restartedFrom = ({ from }: Pick<Restart, "from">): string =>
  from === "fresh"
    ? "afresh, the session having no checkpoint"
    : "from the session's checkpoint";

const reasonIn = (cause: Cause.Cause<unknown>): string => {
  const failure = Cause.squash(cause);
  return Predicate.isError(failure) ? failure.message : String(failure);
};

export const makeLifecycle = Effect.fnUntraced(function* (
  ledger: Ledger,
  execs: Execs,
  containment: Containment,
  directories: Directories,
  settings: Settings,
) {
  const memory = yield* HostMemory;
  const sandbox = yield* Sandbox;
  const measures = yield* Measures;
  const measured = yield* makeMeasured;
  const { detached, report, removeLeft, putDown, quarantine, contain } =
    containment;
  const scope = yield* Effect.scope;
  /** The trace each exec yet to run was submitted in, for it to run in. */
  const submissions = new Map<string, Tracer.AnySpan>();

  const memoryBudgetOf = ({ runtimeId, keepsOfEachCell }: SessionRuntime) =>
    budgetOf(settings.memoryBudget, runtimeId, keepsOfEachCell);

  /** What `pid` holds of its own, where its runtime has a budget to count it against. */
  const heldBy = (runtime: SessionRuntime, pid: number) =>
    memoryBudgetOf(runtime) === 0
      ? Effect.succeed(Option.none<number>())
      : memory.heldBy(pid);

  /** Says, once for each runtime, that the budget cannot hold it, rather than holding it silently to nothing. */
  const reportUntold = (
    session: Session,
    runtime: SessionRuntime,
    live: Live,
  ) =>
    Effect.suspend(() => {
      if (memoryBudgetOf(runtime) === 0 || live.untold) {
        return Effect.void;
      }
      live.untold = true;
      return report(
        session,
        `session ${session.sessionId}'s ${runtime.runtimeId} host, pid ${live.runtime.pid}, says nothing of its memory the runtime memory budget can count, in its /proc smaps_rollup, status or smaps: the budget does not hold it`,
      );
    });

  /** What a runtime started again comes back from: the session's checkpoint, or nothing where it has none. */
  const restartOf = (
    session: Session,
    runtime: SessionRuntime,
  ): Effect.Effect<Restart> =>
    session.state.durabilityMode === "ephemeral"
      ? Effect.succeed({ from: "fresh" })
      : execs.checkpointOf(session, runtime).pipe(
          Effect.map(
            Option.match({
              onNone: (): Restart => ({ from: "fresh" }),
              onSome: ({ manifest }): Restart => ({
                from: "checkpoint",
                checkpointAtMs: manifest.updatedAtMs,
              }),
            }),
          ),
          // The restart finds so itself, and quarantines the session.
          Effect.orElseSucceed((): Restart => ({ from: "fresh" })),
        );

  const startingOf = ({ sessionId, state }: Session) => ({
    sessionId,
    cwd: state.cwd,
    scratchDir: directories.scratchOf(sessionId),
  });

  /** `session` has the runtime that `starting` starts, which nothing attends to yet. */
  const host = (
    session: Session,
    runtime: SessionRuntime,
    starting: Effect.Effect<LiveRuntime, RuntimeFailed, Scope.Scope>,
  ) =>
    Effect.gen(function* () {
      const own = yield* Scope.fork(scope);
      const started = yield* starting.pipe(
        Scope.provide(own),
        Effect.onError((cause) => Scope.close(own, Exit.failCause(cause))),
      );
      const live: Live = {
        runtime: started,
        scope: own,
        attending: yield* Scope.fork(own),
        wake: yield* Latch.make(false),
        startedHolding: yield* heldBy(runtime, started.pid),
        running: Option.none(),
        spent: false,
        untold: false,
      };
      session.live = Option.some(live);
      session.admitted = true;
      yield* ledger.show(session, hosted);
      yield* Option.isNone(live.startedHolding)
        ? reportUntold(session, runtime, live)
        : Effect.void;
      return live;
    });

  /** Starts a fresh runtime for `session`, in place of the one it has, if it has one. */
  const launch = (
    session: Session,
    runtime: SessionRuntime,
    why: "create" | "recovery" | "recycle",
  ) => {
    const attributes = { "bayma.runtime.start.reason": why };
    return measured(
      session,
      "runtime start",
      { name: "bayma.runtime.start", attributes },
      () => attributes,
      asFailed(
        session,
        Effect.gen(function* () {
          // It writes in the session's scratch.
          yield* ledger.move;
          yield* stop(session);
          session.admitted = true;
          yield* directories.makeScratch(session.sessionId);
          return yield* host(
            session,
            runtime,
            runtime.start(startingOf(session)),
          );
        }),
      ),
    );
  };

  /** Has `session`'s runtime started again, as `why` says, its lock held: one that cannot be quarantines it. */
  const recycle = (
    session: Session,
    runtime: SessionRuntime,
    why: string,
  ): Effect.Effect<void, SessionFailed> =>
    Effect.gen(function* () {
      yield* session.state.durabilityMode === "checkpointed"
        ? execs.checkpointOf(session, runtime)
        : Effect.void;
      const before = session.live;
      const live = yield* launch(session, runtime, "recycle");
      yield* ledger.commit(session, (state, atMs) =>
        recycled(state, why, atMs),
      );
      yield* Option.match(before, {
        onNone: () => Effect.void,
        onSome: ({ runtime: { pid } }) => removeLeft(session, pid),
      });
      yield* attend(session, runtime, live);
    }).pipe(
      Effect.tapError(({ message }) => quarantine(session, message)),
      (work) => asFailed(session, work),
    );

  /** A runtime of `session`'s has ended by itself: it is started again, unless one just did so before. */
  const comeBack = Effect.fnUntraced(function* (
    session: Session,
    runtime: SessionRuntime,
    live: Live,
    lost: RuntimeLost,
  ) {
    const { sessionId } = session;
    const reason = lost.message;
    // One that is given no more is being put down, or started again, by whoever said so.
    const taken = yield* ledger.exclusively(
      Effect.sync(() => {
        const ours = !live.spent && session.state.status !== "quarantined";
        live.spent ||= ours;
        return ours;
      }),
    );
    if (!taken) {
      return undefined;
    }
    const killed = Option.isSome(lost.kill);
    if (killed || Option.isNone(live.running)) {
      const at = yield* Clock.currentTimeNanos;
      const last = killed ? session.killedAt : session.endedIdleAt;
      if (killed) {
        session.killedAt = Option.some(at);
      } else {
        session.endedIdleAt = Option.some(at);
      }
      const apart = Duration.toNanosUnsafe(ENDS_APART);
      if (Option.exists(last, (before) => at - before < apart)) {
        const again = killed
          ? "the kernel killed it for its memory again"
          : "it ended with no exec running again";
        const why = `${reason}\n${again} within ${Duration.toSeconds(ENDS_APART)} s of the last time, so it is not started again`;
        return yield* contain(
          session,
          live,
          why,
          Option.map(execOf(live), (exec) => ({ exec, says: why })),
        );
      }
    }
    const restart = yield* restartOf(session, runtime);
    const from = restartedFrom(restart);
    const notice: ExecNotice = Option.match(lost.kill, {
      onNone: () => ({ returnedFrom: "runtime_exit", restart }),
      onSome: ({ limit }) => ({
        returnedFrom: "memory_kill",
        memoryKill: { limit: Option.getOrNull(limit), ...restart },
      }),
    });
    const unkept = yield* ledger.exclusively(
      Effect.gen(function* () {
        const settled = yield* ledger.within.settle(session, (state, atMs) =>
          andThen(
            Option.match(execOf(live), {
              onNone: () => unchanged(state),
              onSome: (exec) =>
                finished(
                  state,
                  exec,
                  {
                    how: "error",
                    error: `${reason}\nThe session's live state was lost: its runtime is started again ${from}.`,
                  },
                  atMs,
                ),
            }),
            (next) =>
              andThen(telling(next, notice), (told) =>
                runtimeLost(told, reason, atMs),
              ),
          ),
        );
        yield* Option.match(live.running, {
          onNone: () => Effect.void,
          onSome: (running) => release(live, running),
        });
        return settled;
      }),
    );
    yield* Option.match(unkept, {
      onNone: () => Effect.void,
      onSome: ({ reason: why }) =>
        report(
          session,
          `session ${sessionId}'s exec its runtime ended in was not persisted: ${why}`,
        ),
    });
    yield* report(
      session,
      `session ${sessionId}'s ${runtime.runtimeId} runtime ${Option.match(
        lost.kill,
        {
          onNone: () => `ended (${reason})`,
          onSome: (kill) => `${ranOutOf(kill)} and was killed by the kernel`,
        },
      )}: it is started again ${from}`,
    );
    return yield* detached(
      session.lock
        .withPermit(
          Effect.gen(function* () {
            if (!has(session, live)) {
              return;
            }
            // None is started again while the sandbox is saved.
            yield* sandbox.running;
            yield* recycle(
              session,
              runtime,
              killed ? "memory kill" : "runtime exit",
            );
          }),
        )
        .pipe(
          Effect.catch(({ message }) =>
            report(
              session,
              `session ${sessionId}'s runtime was not started again after it ended: ${message}`,
            ),
          ),
        ),
    );
  });

  /** Hears what `live` prints, until it is no more. */
  const listen = (session: Session, runtime: SessionRuntime, live: Live) =>
    live.runtime.output.pipe(
      Stream.runForEach((bytes) =>
        Effect.gen(function* () {
          if (Option.isNone(live.running)) {
            return;
          }
          const running = live.running.value;
          if (!(yield* execs.hear(session, runtime, live, running, bytes))) {
            return;
          }
          yield* execs.ending(session, runtime, live, running);
          if (session.state.status === "quarantined") {
            yield* detached(
              session.lock.withPermit(
                Effect.suspend(() =>
                  has(session, live) ? putDown(session, true) : Effect.void,
                ),
              ),
            );
          }
        }).pipe(
          Effect.catchCause((cause) => {
            const says = `runtime output processing failed: ${reasonIn(cause)}`;
            return Cause.hasInterruptsOnly(cause)
              ? Effect.interrupt
              : Effect.andThen(
                  contain(
                    session,
                    live,
                    says,
                    Option.map(execOf(live), (exec) => ({ exec, says })),
                  ),
                  Effect.never,
                );
          }),
        ),
      ),
      Effect.catch((error) => comeBack(session, runtime, live, error)),
    );

  /**
   * Has `session`'s runtime started again where it has come to hold more of its own than the budget
   * past what it held as it started, once an exec has ended: whether it goes on as it is.
   */
  const keepWithinBudget = Effect.fnUntraced(function* (
    session: Session,
    runtime: SessionRuntime,
    live: Live,
  ) {
    const budgetBytes = memoryBudgetOf(runtime);
    if (
      budgetBytes === 0 ||
      live.spent ||
      session.budget === "stands down" ||
      Option.isNone(live.startedHolding)
    ) {
      return true;
    }
    const holding = yield* heldBy(runtime, live.runtime.pid);
    if (Option.isNone(holding)) {
      yield* (yield* live.runtime.isGone)
        ? Effect.void
        : reportUntold(session, runtime, live);
      return true;
    }
    const { sessionId } = session;
    const grewBytes = holding.value - live.startedHolding.value;
    const restarted = session.budget === "restarted";
    session.budget = "counts";
    if (grewBytes <= budgetBytes) {
      return true;
    }
    if (restarted) {
      session.budget = "stands down";
      yield* report(
        session,
        `session ${sessionId}'s host, restored from its checkpoint, already holds ${mebibytes(grewBytes)} more than it started with, past the runtime memory budget: the budget stands down for the session until it is closed`,
      );
      return true;
    }
    return yield* detached(
      session.lock
        .withPermit(
          Effect.gen(function* () {
            if (!has(session, live) || live.spent || (yield* sandbox.isSaved)) {
              return true;
            }
            const { from } = yield* restartOf(session, runtime);
            const keeps = runtime.keepsOfEachCell;
            const grown = { grewBytes, budgetBytes, from };
            const notice: ExecNotice = {
              returnedFrom: "memory_budget",
              memory: Option.match(keeps, {
                onNone: () => grown,
                onSome: (keepsOfEachCell) => ({ ...grown, keepsOfEachCell }),
              }),
            };
            yield* ledger.show(session, (state) => telling(state, notice));
            yield* report(
              session,
              `session ${sessionId}'s ${runtime.runtimeId} host has come to hold ${mebibytes(grewBytes)} more than it started with, past the runtime memory budget of ${mebibytes(budgetBytes)}${Option.match(
                keeps,
                { onNone: () => "", onSome: (what) => `, as it keeps ${what}` },
              )}: it is started again ${restartedFrom({ from })}`,
            );
            yield* recycle(session, runtime, "memory budget");
            session.budget = from === "checkpoint" ? "restarted" : "counts";
            return false;
          }),
        )
        .pipe(
          Effect.catch(({ message }) =>
            Effect.as(
              report(
                session,
                `session ${sessionId}'s host was not started again within the runtime memory budget: ${message}`,
              ),
              false,
            ),
          ),
        ),
    );
  });

  /** Has `live` run `exec`, in the trace it was submitted in: whether it goes on to another. */
  const run = (
    session: Session,
    runtime: SessionRuntime,
    live: Live,
    exec: Exec,
  ) => {
    const { execId } = exec;
    const statusNow = () =>
      session.state.history.findLast((each) => each.execId === execId)
        ?.status ?? "error";
    const parent = submissions.get(execId);
    return measured(
      session,
      "exec",
      {
        name: "bayma.exec",
        attributes: { "bayma.exec.id": execId },
        parent,
      },
      () => ({ "bayma.exec.status": statusNow() }),
      Effect.tap(execs.perform(session, runtime, live, exec), () => {
        submissions.delete(execId);
        return Effect.annotateCurrentSpan("bayma.exec.status", statusNow());
      }),
    ).pipe(
      Effect.catch(({ message }) =>
        Effect.as(
          contain(
            session,
            live,
            `exec startup failed: ${message}`,
            Option.some({
              exec: Option.getOrElse(execOf(live), () => exec),
              says: message,
            }),
          ),
          false,
        ),
      ),
    );
  };

  /** Has `live` run what `session` is to run, one exec after another. */
  const work = Effect.fnUntraced(function* (
    session: Session,
    runtime: SessionRuntime,
    live: Live,
  ) {
    let goesOn = true;
    while (goesOn) {
      live.wake.closeUnsafe();
      const next = nextOf(session.state);
      if (Option.isNone(next)) {
        yield* live.wake.await;
      } else {
        yield* sandbox.running;
        goesOn =
          (yield* run(session, runtime, live, next.value)) &&
          (yield* keepWithinBudget(session, runtime, live));
      }
    }
  });

  /** From now on `live` is heard, and is given what there is to run. */
  const attend = (session: Session, runtime: SessionRuntime, live: Live) =>
    Effect.gen(function* () {
      yield* Effect.forkIn(listen(session, runtime, live), live.attending);
      yield* Effect.forkIn(work(session, runtime, live), live.attending);
    });

  /**
   * Restores `session`'s runtime whole from `snapshot`, and checks that it answers: none where it
   * could not, and why. The snapshot is spent either way.
   */
  const restore = (
    session: Session,
    runtime: SessionRuntime,
    snapshot: ProcessSnapshot,
  ) => {
    const { sessionId } = session;
    const directory = directories.snapshotOf(sessionId);
    return Effect.gen(function* () {
      yield* Option.match(session.state.unrestorable, {
        onNone: () => Effect.void,
        onSome: (reason) => Effect.fail(failing(session, reason)),
      });
      session.admitted = true;
      yield* directories.makeScratch(sessionId);
      const live = yield* host(
        session,
        runtime,
        runtime.restore(startingOf(session), snapshot, directory),
      );
      yield* execs.probe(session, runtime, live.runtime);
      yield* measures.restored("restored");
      return live;
    }).pipe(
      Effect.tapError(({ message }) =>
        Effect.gen(function* () {
          const taken = lostPids(message);
          yield* measures.restored(taken ? "pids_taken" : "failed");
          yield* report(
            session,
            taken
              ? `session ${sessionId}'s process snapshot did not restore, as a PID its tree needs is held by a process started since it was dumped: ${message}`
              : `session ${sessionId}'s process snapshot did not restore: ${message}`,
          );
          yield* stop(session);
        }),
      ),
      Effect.withSpan("bayma.runtime.restore", {
        attributes: attributesOf(session),
      }),
      Effect.ensuring(
        Effect.andThen(
          ledger.show(session, spent),
          directories.remove(
            directory,
            `session ${sessionId}'s spent process snapshot`,
          ),
        ),
      ),
      Effect.result,
    );
  };

  /** Brings `session` back, its lock held, whole or else from its checkpoint: one that cannot be is quarantined. */
  const recover = (session: Session, runtime: SessionRuntime) =>
    measured(
      session,
      "recovery",
      { name: "bayma.session.recover" },
      (exit) =>
        Exit.match(exit, {
          onFailure: () => ({}),
          onSuccess: (source) => ({ "bayma.session.recovery.source": source }),
        }),
      Effect.gen(function* () {
        const { snapshot } = session.state;
        yield* Option.isNone(snapshot)
          ? execs.checkpointOf(session, runtime)
          : Effect.void;
        yield* ledger.commit(session, recovering);
        const whole = yield* Option.match(snapshot, {
          onNone: () => Effect.succeedNone,
          onSome: (each) => Effect.asSome(restore(session, runtime, each)),
        });
        const back = Option.flatMap(whole, Result.getSuccess);
        const source = Option.isSome(back) ? "process_snapshot" : "checkpoint";
        if (Option.isNone(back)) {
          const unrestored = Option.flatMap(whole, Result.getFailure);
          yield* execs.checkpointOf(session, runtime).pipe(
            Effect.mapError((error) =>
              Option.match(unrestored, {
                onNone: () => error,
                onSome: ({ message }) =>
                  failing(
                    session,
                    `the session came back from neither its process snapshot (${message}) nor its checkpoint (${error.message})`,
                  ),
              }),
            ),
          );
        }
        const live = Option.isSome(back)
          ? back.value
          : yield* launch(session, runtime, "recovery");
        yield* ledger.commit(session, (state, atMs) =>
          recovered(state, source, atMs),
        );
        yield* attend(session, runtime, live);
        yield* Effect.annotateCurrentSpan(
          "bayma.session.recovery.source",
          source,
        );
        return source;
      }),
    ).pipe(
      Effect.tapError(({ message }) => quarantine(session, message)),
      (back) => asFailed(session, Effect.asVoid(back)),
    );

  return {
    submissions,
    restartOf,
    launch,
    recycle,
    recover,
    attend,
  };
});

export type Lifecycle = Effect.Success<ReturnType<typeof makeLifecycle>>;
