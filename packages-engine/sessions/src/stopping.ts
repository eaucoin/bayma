/** How a server leaves its sessions to the one after it. */
import { Operator } from "@bayma/core/operator";
import { incompatible } from "@bayma/model";
import { Checkpoints } from "@bayma/persistence";
import { Effect, Option, Result } from "effect";

import { type Admission } from "./admission.ts";
import { type Containment } from "./containment.ts";
import { type Directories } from "./directories.ts";
import { ShutdownFailed } from "./errors.ts";
import { type Ledger } from "./ledger.ts";
import { lostWith } from "./loading.ts";
import { type Removal } from "./removal.ts";
import { type Roster } from "./roster.ts";
import {
  attributesOf,
  leave,
  type Live,
  put,
  type Session,
  stop,
} from "./session.ts";
import { andThen, pendingOf, suspended, unchanged, unrun } from "./state.ts";

/** Stops every session's runtime, once, those that can be dumped to come back whole. */
export const makeShutdown = Effect.fnUntraced(function* (
  roster: Roster,
  ledger: Ledger,
  { detached, report, runtimeOf }: Containment,
  { forget }: Removal,
  admission: Admission,
  directories: Directories,
) {
  const checkpoints = yield* Checkpoints;
  const { tell } = yield* Operator;
  const { sessions } = roster;
  let toldUnsnapshottable = false;

  /** Dumps the runtime of a session that waits at its prompt, for it to come back whole: whether it did. */
  const dump = Effect.fnUntraced(function* (session: Session, live: Live) {
    const { sessionId, state } = session;
    if (
      state.durabilityMode === "ephemeral" ||
      state.status !== "live_idle" ||
      live.spent ||
      Option.isSome(live.running) ||
      pendingOf(state).length > 0
    ) {
      return false;
    }
    const runtime = yield* runtimeOf(session);
    const unsnapshottable = yield* runtime.unsnapshottable;
    if (Option.isSome(unsnapshottable)) {
      yield* Option.match(
        Option.filter(unsnapshottable.value.told, () => !toldUnsnapshottable),
        {
          onNone: () => Effect.void,
          onSome: (reason) =>
            tell(
              `bayma: sessions will come back from their checkpoints, as no process snapshot can be taken here: ${reason}`,
            ),
        },
      );
      toldUnsnapshottable ||= Option.isSome(unsnapshottable.value.told);
      return false;
    }
    // It is written into the state directory.
    const moved = yield* Effect.result(ledger.move);
    if (Result.isFailure(moved)) {
      yield* report(
        session,
        `session ${sessionId}'s processes are not dumped: ${moved.failure.message}`,
      );
      return false;
    }
    // The dump ends the runtime, which is no failure of it.
    yield* leave(live);
    const dumped = yield* Effect.result(
      live.runtime.snapshot(directories.snapshotOf(sessionId)).pipe(
        Effect.withSpan("bayma.runtime.snapshot", {
          attributes: attributesOf(session),
        }),
      ),
    );
    if (Result.isFailure(dumped)) {
      yield* report(
        session,
        `session ${sessionId} will come back from its checkpoint, not a process snapshot: ${dumped.failure.message}`,
      );
      return false;
    }
    yield* put(session, live);
    yield* ledger.show(session, (before) =>
      unchanged({
        ...before,
        snapshot: Option.some(dumped.success),
        unrestorable: Option.none(),
      }),
    );
    return true;
  });

  /** Ends what `session`, whose lock is held, has of this server. */
  const suspend = Effect.fnUntraced(function* (session: Session) {
    const { live, sessionId } = session;
    yield* ledger.show(session, (state) =>
      unchanged({ ...state, controller: Option.none(), observers: [] }),
    );
    // One whose runtime does not end goes as the rest do, and says so last.
    const ended = yield* Effect.result(
      Option.isSome(live) && !(yield* dump(session, live.value))
        ? stop(session)
        : Effect.void,
    );
    if (session.state.durabilityMode === "ephemeral") {
      // Before its files go: a save the generation still matches maps them.
      yield* ledger.move;
      sessions.delete(sessionId);
      yield* forget(session.state);
      return yield* Effect.fromResult(ended);
    }
    if (Option.isNone(live)) {
      return undefined;
    }
    const runtime = yield* runtimeOf(session);
    const found = yield* Effect.result(checkpoints.read(sessionId));
    const manifest = Option.map(
      Option.flatten(Result.getSuccess(found)),
      (each) => each.manifest,
    );
    yield* ledger.commit(session, (state, atMs) =>
      andThen(unrun(state, "server_restart", atMs), (next) =>
        unchanged(
          next.status === "quarantined"
            ? next
            : suspended(
                next,
                lostWith(
                  {
                    checkpoint: Result.mapBoth(found, {
                      onSuccess: () => manifest,
                      onFailure: ({ message }) => message,
                    }),
                    incompatible: Option.flatMap(manifest, (each) =>
                      incompatible(
                        each,
                        runtime.runtimeId,
                        runtime.checkpointCodecs,
                      ),
                    ),
                  },
                  {
                    committed: Option.isSome(next.checkpoint),
                    snapshot: Option.isSome(next.snapshot),
                  },
                ),
                atMs,
              ),
        ),
      ),
    );
    return yield* Effect.fromResult(ended);
  });

  const shutdown = yield* Effect.cached(
    Effect.gen(function* () {
      yield* roster.stop;
      // Those asked for before it go first.
      yield* admission.settled;
      const [, failures] = yield* Effect.partition(
        [...sessions.values()],
        (session) => session.lock.withPermit(suspend(session)),
      );
      yield* failures.length === 0
        ? Effect.void
        : Effect.fail(
            new ShutdownFailed({
              reasons: failures.map(({ message }) => message),
            }),
          );
    }),
  );

  return detached(shutdown);
});
