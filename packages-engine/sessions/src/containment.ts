/** How a session that failed is quarantined, and what it had of a runtime ends. */
import { Operator } from "@bayma/core/operator";
import { type Exec } from "@bayma/model";
import { Effect, Fiber, Option, Result } from "effect";

import { type Directories } from "./directories.ts";
import { because } from "./execs.ts";
import { type Ledger } from "./ledger.ts";
import { Runtimes } from "./runtime.ts";
import {
  attributesOf,
  failing,
  has,
  type Live,
  release,
  type Session,
  stop,
} from "./session.ts";
import {
  andThen,
  finished,
  quarantined,
  quarantinedMore,
  unchanged,
} from "./state.ts";

export const makeContainment = Effect.fnUntraced(function* (
  ledger: Ledger,
  directories: Directories,
) {
  const runtimes = yield* Runtimes;
  const { tell } = yield* Operator;
  const scope = yield* Effect.scope;

  /**
   * Runs `work` to its end, whoever waits for it: what changes sessions is never left half done as the
   * client that asked for it goes, nor as what heard of a runtime's end ends with it.
   */
  const detached = <A, E>(work: Effect.Effect<A, E>): Effect.Effect<A, E> =>
    Effect.flatMap(Effect.forkIn(work, scope), Fiber.join);

  const report = (session: Session, line: string) =>
    tell(`bayma: ${line}`, attributesOf(session));

  const runtimeOf = (session: Session) =>
    Option.match(session.state.runtimeId, {
      onNone: () =>
        Effect.fail(
          failing(session, `session ${session.sessionId} has no runtime`),
        ),
      onSome: (runtimeId) => {
        const runtime = runtimes.get(runtimeId);
        return runtime === undefined
          ? Effect.fail(
              failing(session, `runtime is unavailable: ${runtimeId}`),
            )
          : Effect.succeed(runtime);
      },
    });

  /** Removes what the runtime that ran as `pid` left in the session's scratch. */
  const removeLeft = (session: Session, pid: number) =>
    Effect.gen(function* () {
      const runtime = yield* Effect.option(runtimeOf(session));
      yield* directories.removeLeft(
        session.sessionId,
        yield* Option.match(runtime, {
          onNone: () => Effect.succeed([]),
          onSome: (each) =>
            each.leftBehind(directories.scratchOf(session.sessionId), pid),
        }),
      );
    });

  /** What `session`, which is quarantined, has of a runtime ends: what it left goes, where `told`. */
  const putDown = Effect.fnUntraced(function* (
    session: Session,
    told: boolean,
  ) {
    const before = session.live;
    const stopped = yield* Effect.result(stop(session));
    if (Result.isFailure(stopped)) {
      const { message } = stopped.failure;
      return yield* Effect.asVoid(
        ledger.settle(session, (state, _atMs, unkept) =>
          quarantinedMore(
            state,
            because(`runtime termination failed: ${message}`, unkept),
          ),
        ),
      );
    }
    return yield* Option.match(
      Option.filter(before, () => told),
      {
        onNone: () => Effect.void,
        onSome: ({ runtime: { pid } }) => removeLeft(session, pid),
      },
    );
  });

  /**
   * Quarantines `session` for `reason`: the exec its runtime runs ends with that, and it is given no
   * more. Whether its clients were told.
   */
  const settleQuarantined = (
    session: Session,
    reason: string,
    exec: Option.Option<{ readonly exec: Exec; readonly says: string }>,
  ) =>
    ledger.exclusively(
      Effect.gen(function* () {
        const live = Option.getOrUndefined(session.live);
        if (live !== undefined) {
          live.spent = true;
        }
        const unkept = yield* ledger.within.settle(
          session,
          (state, atMs, why) =>
            andThen(
              Option.match(exec, {
                onNone: () => unchanged(state),
                onSome: ({ exec: each, says }) =>
                  finished(state, each, { how: "error", error: says }, atMs),
              }),
              (next) => quarantined(next, because(reason, why), atMs),
            ),
        );
        const running = Option.flatMap(session.live, (each) => each.running);
        if (live !== undefined && Option.isSome(running)) {
          yield* release(live, running.value);
        }
        const untold = Option.filter(unkept, ({ told }) => !told);
        yield* Option.match(untold, {
          onNone: () => Effect.void,
          onSome: ({ reason: why }) =>
            report(
              session,
              `session ${session.sessionId} is quarantined untold: ${why}`,
            ),
        });
        return Option.isNone(untold);
      }),
    );

  /** Quarantines `session`, whose lock is held, and ends its runtime. */
  const quarantine = (session: Session, reason: string) =>
    Effect.flatMap(settleQuarantined(session, reason, Option.none()), (told) =>
      putDown(session, told),
    );

  /** Quarantines a session that failed as it was attended to, whose lock is not held. */
  const contain = (
    session: Session,
    live: Live,
    reason: string,
    exec: Option.Option<{ readonly exec: Exec; readonly says: string }>,
  ) =>
    detached(
      Effect.flatMap(settleQuarantined(session, reason, exec), (told) =>
        session.lock.withPermit(
          Effect.suspend(() =>
            has(session, live) ? putDown(session, told) : Effect.void,
          ),
        ),
      ),
    );

  return {
    detached,
    report,
    runtimeOf,
    removeLeft,
    putDown,
    quarantine,
    contain,
  };
});

export type Containment = Effect.Success<ReturnType<typeof makeContainment>>;
