/** How a session goes, and what is kept of it with it. */
import { Operator } from "@bayma/core/operator";
import { Catalog, Checkpoints, Histories } from "@bayma/persistence";
import { Clock, Effect, Option, Result } from "effect";

import { type Directories } from "./directories.ts";
import { type Ledger } from "./ledger.ts";
import { type Roster } from "./roster.ts";
import { asFailed, failing, type Session } from "./session.ts";
import { closed, summaryOf } from "./state.ts";

/** `work`, failing with what its failure says. */
const said = <A>(
  work: Effect.Effect<A, { readonly message: string }>,
): Effect.Effect<A, string> => Effect.mapError(work, ({ message }) => message);

export const makeRemoval = Effect.fnUntraced(function* (
  roster: Roster,
  ledger: Ledger,
  directories: Directories,
) {
  const catalog = yield* Catalog;
  const histories = yield* Histories;
  const checkpoints = yield* Checkpoints;
  const { tell } = yield* Operator;

  /**
   * Removes what is kept of a session: the catalog's entry first, as what is then left of it is of a
   * session no server finds, and is only said where it could not be removed.
   */
  const forget = Effect.fnUntraced(function* ({
    sessionId,
    unreadable,
  }: Pick<Session["state"], "sessionId" | "unreadable">) {
    yield* Option.match(unreadable, {
      onNone: () => catalog.remove(sessionId),
      onSome: catalog.removeUnreadable,
    });
    if (Option.exists(unreadable, ({ named }) => !named)) {
      return;
    }
    for (const [what, remove] of [
      ["history", said(histories.remove(sessionId))],
      ["checkpoint", said(checkpoints.remove(sessionId))],
    ] as const) {
      yield* Effect.catch(remove, (reason) =>
        tell(
          `bayma: could not remove the ${what} of session ${sessionId}: ${reason}`,
        ),
      );
    }
    yield* directories.remove(
      directories.scratchOf(sessionId),
      `the scratch directory of session ${sessionId}`,
    );
    yield* directories.remove(
      directories.snapshotOf(sessionId),
      `the snapshot directory of session ${sessionId}`,
    );
  });

  /** `session`, which has no runtime any more, is closed, or goes for another: nothing is kept of it. */
  const remove = (session: Session, reason: "closed" | "evicted") =>
    ledger.exclusively(
      Effect.gen(function* () {
        const { sessionId, state } = session;
        const change = closed(state, reason, yield* Clock.currentTimeMillis);
        // Its files stay, and it is not told closed, until the generation moves on: a save that it
        // still matches maps them.
        yield* asFailed(session, ledger.within.move);
        // Said closed first, so that a server that starts finds it so where not all of it goes.
        const marked = yield* Effect.result(
          ledger.write(session, change.state),
        );
        session.state = change.state;
        const gone = yield* Effect.result(forget(change.state));
        if (Result.isFailure(gone)) {
          const reasons = [
            ...Option.toArray(Result.getFailure(marked)),
            gone.failure,
          ].map(({ message }) => message);
          return yield* failing(
            session,
            `failed to remove persisted session ${sessionId}: ${reasons.join("; ")}`,
          );
        }
        roster.sessions.delete(sessionId);
        yield* roster.gone(change.state.history.at(-1)?.finishedAtMs ?? 0);
        yield* ledger.within.show(session, () => change);
        return summaryOf(change.state);
      }),
    );

  return { forget, remove };
});

export type Removal = Effect.Success<ReturnType<typeof makeRemoval>>;
