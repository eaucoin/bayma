/** A stop the server holds for a save of its sandbox. */
import { Sandbox } from "@bayma/sandbox";
import { type Sessions } from "@bayma/sessions";
import { report } from "@bayma/telemetry";
import {
  Clock,
  Duration,
  Effect,
  FiberHandle,
  Option,
  Ref,
  type Scope,
} from "effect";

/**
 * A host that ends the sandbox's pod gives the server the time to be saved first. SIGTERM begins the
 * stop, and for as long as it is held the server takes no new exec and no new session, those running
 * or queued carrying on, for its host to save the sandbox whole, which ends it before the stop goes
 * on. The save catches the stop in what it saves, so a restore from it lets the stop go, the server's
 * old pod's and not the restored one's; a resume, after a save that failed or left the sandbox
 * running, goes on with it at once, as does `sandbox-hook stop`, and the wait's end. Going on is the
 * server's ordinary stop, which persists its sessions.
 *
 * A `sandbox-hook stop` asked before SIGTERM, as a host asks it as it ends the pod itself, which
 * saves nothing first, has the SIGTERM that follows within the wait go on at once. A restore or a
 * resume spends it, as one asked before the save was the old pod's.
 */
export interface HeldStop {
  /** SIGTERM: holds the stop, or goes on with it at once where it waits for no save. */
  readonly begin: Effect.Effect<void>;
  /** The sandbox was restored: a stop held or asked before was its old pod's. */
  readonly restored: Effect.Effect<void>;
  /** The server runs on after a save, which failed or left the sandbox running. */
  readonly resumed: Effect.Effect<void>;
  /** Goes on with the held stop at once, for `reason`, or has the next SIGTERM do so. */
  readonly goOn: (reason: string) => Effect.Effect<void>;
}

/** A stop held for `wait`, none for zero, which goes on as `stop`. */
export const makeHeldStop = ({
  wait,
  sessions,
  stop,
}: {
  readonly wait: Duration.Duration;
  readonly sessions: Pick<Sessions["Service"], "holdStop" | "releaseStop">;
  readonly stop: Effect.Effect<void>;
}): Effect.Effect<HeldStop, never, Sandbox | Scope.Scope> =>
  Effect.gen(function* () {
    const sandbox = yield* Sandbox;
    const waiting = yield* FiberHandle.make();
    const held = yield* Ref.make(false);
    // When a stop was asked before SIGTERM, on the clock no change of the wall's moves.
    const askedAt = yield* Ref.make(Option.none<bigint>());
    const seconds = Duration.toSeconds(wait);
    const isNone = Duration.isZero(wait);

    const forget = Ref.set(askedAt, Option.none());
    const isAsked = Effect.zipWith(
      Ref.getAndSet(askedAt, Option.none()),
      Clock.monotonicTimeNanos,
      (asked, now) =>
        Option.exists(asked, (at) =>
          Duration.isLessThanOrEqualTo(Duration.nanos(now - at), wait),
        ),
    );

    const goOn = (reason: string): Effect.Effect<void> =>
      Effect.gen(function* () {
        if (yield* Ref.get(held)) {
          yield* Ref.set(held, false);
          yield* report(`bayma: the held stop goes on, as ${reason}`);
          yield* stop;
        } else if (!isNone) {
          yield* Ref.set(askedAt, Option.some(yield* Clock.monotonicTimeNanos));
        }
      });

    // A save under way as the wait ends decides what comes of the stop, which may be let go already.
    const waited = Effect.gen(function* () {
      if ((yield* Ref.get(held)) && !(yield* sandbox.isSaved)) {
        yield* goOn(`no save of the sandbox came within ${seconds} s`);
      }
    });

    return {
      begin: Effect.gen(function* () {
        if (yield* Ref.get(held)) {
          return;
        }
        if (yield* isAsked) {
          yield* report(
            "bayma: stopping at once, as sandbox-hook stop asked before SIGTERM",
          );
          yield* stop;
          return;
        }
        if (isNone) {
          yield* stop;
          return;
        }
        yield* Ref.set(held, true);
        yield* sessions.holdStop(
          `the server is stopping: it holds its stop for up to ${seconds} s for a save of its sandbox, and takes no new session or exec meanwhile`,
        );
        yield* report(
          `bayma: stopping, held for up to ${seconds} s for a save of the sandbox; sandbox-hook stop goes on with it at once`,
        );
        yield* FiberHandle.run(
          waiting,
          Effect.andThen(Effect.sleep(wait), waited),
        );
      }),
      restored: Effect.gen(function* () {
        yield* forget;
        if (yield* Ref.get(held)) {
          yield* Ref.set(held, false);
          yield* sessions.releaseStop;
          yield* report(
            "bayma: the stop held as the sandbox was saved was its old pod's; the restored server runs on",
          );
        }
      }),
      resumed: Effect.gen(function* () {
        yield* forget;
        if (yield* Ref.get(held)) {
          yield* goOn("the sandbox was not saved whole");
        }
      }),
      goOn,
    };
  });
