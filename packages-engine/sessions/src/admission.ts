/** How many sessions are live at once, and which goes for another. */
import { Effect, Option, Semaphore } from "effect";

import { Refused } from "./errors.ts";
import { type Ledger } from "./ledger.ts";
import { type Removal } from "./removal.ts";
import { firstToGo, warnsAt } from "./retention.ts";
import { type Roster } from "./roster.ts";
import { asFailed, type Session, stop } from "./session.ts";
import { type Settings } from "./settings.ts";
import { actorsOf } from "./state.ts";

export const makeAdmission = Effect.fnUntraced(function* (
  { sessions, liveController }: Roster,
  ledger: Ledger,
  { remove }: Removal,
  settings: Settings,
) {
  /** Held while room is made for a session that is to be live. */
  const admission = yield* Semaphore.make(1);

  /** Makes `session` go, for another, if it still may: whether it did. */
  const evict = (session: Session) =>
    Effect.gen(function* () {
      if (
        session.state.status !== "live_idle" ||
        Option.isNone(session.live) ||
        Option.isSome(yield* liveController(session))
      ) {
        return false;
      }
      yield* asFailed(
        session,
        ledger.commit(session, (state) => ({
          state,
          events: [
            {
              type: "session/evictionScheduled",
              sessionId: session.sessionId,
              reason: "max sessions reached",
            },
          ],
        })),
      );
      yield* stop(session);
      yield* remove(session, "evicted");
      return true;
    }).pipe(
      // One that is being started, stopped or changed is not waited for, as it may itself wait for room.
      session.lock.withPermitsIfAvailable(1),
      Effect.map(Option.getOrElse(() => false)),
    );

  /** Lets `session` in among the live ones, once there is room for it. */
  const admit = (session: Session) =>
    admission.withPermit(
      Effect.gen(function* () {
        const others = () =>
          [...sessions.values()].filter(
            (each) => each.admitted && each !== session,
          );
        const wanted = others().length + 1;
        if (warnsAt(settings, wanted)) {
          yield* ledger.tell(
            [...new Set(others().flatMap(({ state }) => actorsOf(state)))],
            {
              type: "session/pressureWarning",
              liveSessions: wanted,
              maxSessions: settings.maxSessions,
            },
          );
        }
        const kept = new Set<Session>();
        while (others().length + 1 > settings.maxSessions) {
          const first = firstToGo(
            yield* Effect.forEach(
              others().filter((each) => !kept.has(each)),
              (each) =>
                Effect.map(liveController(each), (controller) => ({
                  session: each,
                  createdAtMs: each.state.createdAtMs,
                  idle:
                    each.state.status === "live_idle" &&
                    Option.isNone(controller),
                })),
            ),
          );
          if (Option.isNone(first)) {
            return yield* new Refused({
              why: "capacity-exhausted",
              reason: "session capacity exhausted",
            });
          }
          if (!(yield* evict(first.value.session))) {
            kept.add(first.value.session);
          }
        }
        session.admitted = true;
        return undefined;
      }),
    );

  return {
    admit,
    /** Waits for those being let in, or not. */
    settled: admission.withPermit(Effect.void),
  };
});

export type Admission = Effect.Success<ReturnType<typeof makeAdmission>>;
