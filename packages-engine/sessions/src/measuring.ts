/** How long what is done to sessions takes, and the spans it is done in. */
import {
  Cause,
  Clock,
  Effect,
  Exit,
  Option,
  Predicate,
  type Tracer,
} from "effect";

import { Measures } from "./clients.ts";
import { attributesOf, identityOf, type Session } from "./session.ts";

export const makeMeasured = Effect.gen(function* () {
  const measures = yield* Measures;

  /** Runs `work` as the span `name`, and measures how long it took. */
  return <A, E, R>(
    session: Session,
    what: Parameters<typeof measures.took>[0],
    span: {
      readonly name: string;
      readonly attributes?: Readonly<Record<string, string>>;
      readonly parent?: Tracer.AnySpan | undefined;
    },
    labels: (exit: Exit.Exit<A, E>) => Readonly<Record<string, string>>,
    work: Effect.Effect<A, E, R>,
  ) =>
    Effect.gen(function* () {
      const from = yield* Clock.currentTimeNanos;
      return yield* work.pipe(
        Effect.withSpan(span.name, {
          attributes: { ...attributesOf(session), ...span.attributes },
          parent: span.parent,
        }),
        Effect.onExit((exit) =>
          Effect.gen(function* () {
            const nanos = (yield* Clock.currentTimeNanos) - from;
            const error = Exit.isFailure(exit)
              ? Option.some(Cause.squash(exit.cause))
              : Option.none();
            yield* measures.took(
              what,
              Number(nanos) / 1e9,
              identityOf(session),
              Option.match(error, {
                onNone: () => labels(exit),
                onSome: (failure) => ({
                  ...labels(exit),
                  "error.type": Predicate.isError(failure)
                    ? failure.name
                    : "Error",
                }),
              }),
            );
          }),
        ),
      );
    });
});
