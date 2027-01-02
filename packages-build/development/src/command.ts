/** A development command, which everything else it records is under. */
import { ATTRIBUTE } from "./names.ts";
import { failureMessage } from "@bayma/core/failure";
import { logEvent } from "@bayma/telemetry";
import { Cause, Duration, Effect, Exit, Predicate } from "effect";
import { Command } from "effect/cli";

import { commandTook } from "./measures.ts";

/** What `cause` is an error of, by its name. */
const failedOf = (cause: Cause.Cause<unknown>): string => {
  const failure = Cause.squash(cause);
  return Predicate.isError(failure) ? failure.name : "Error";
};

/**
 * `work` as the development command `name`: in the span every other one it records is under, how
 * long it took and how it ended recorded, a failure as an error log too.
 */
export const asCommand =
  (name: string) =>
  <A, E, R>(work: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    Effect.gen(function* () {
      const [took, exit] = yield* work.pipe(
        Effect.tapCause((cause) =>
          logEvent(
            "Error",
            `${name} failed: ${failureMessage(Cause.squash(cause))}`,
            {
              [ATTRIBUTE.command]: name,
              [ATTRIBUTE.errorType]: failedOf(cause),
            },
          ),
        ),
        Effect.withSpan(name, { attributes: { [ATTRIBUTE.command]: name } }),
        Effect.exit,
        Effect.timed,
      );
      yield* commandTook(
        name,
        Duration.toSeconds(took),
        Exit.isFailure(exit) ? failedOf(exit.cause) : undefined,
      );
      return yield* exit;
    });

/** The command `name` of development's command line, recorded as it runs (see `asCommand`). */
export const developmentCommand = <
  const Name extends string,
  const Config extends Command.Command.Config,
  E,
  R,
>(
  name: Name,
  description: string,
  config: Config,
  work: (
    given: Command.Command.Config.Infer<Config>,
  ) => Effect.Effect<void, E, R>,
) =>
  Command.make(name, config, (given) => asCommand(name)(work(given))).pipe(
    Command.withDescription(description),
  );
