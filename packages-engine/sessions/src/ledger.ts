/**
 * Where what happens to sessions is kept, and told: the state directory's generation is moved on, the
 * history and the catalog entry are written, and only then is the session what it has become, and its
 * clients told. One thing at a time, over all sessions, so that what a save of the sandbox catches is
 * a moment between two of them, and each to its end.
 */
import { type SessionEvent } from "@bayma/model";
import {
  Catalog,
  Generation,
  type GenerationNotMoved,
  Histories,
} from "@bayma/persistence";
import {
  Clock,
  Effect,
  Option,
  type PlatformError,
  Result,
  Semaphore,
} from "effect";

import { Clients, Measures } from "./clients.ts";
import { makeEventLog } from "./event-log.ts";
import { type Session } from "./session.ts";
import { actorsOf, type Change, entryOf, type SessionState } from "./state.ts";

export type NotKept = GenerationNotMoved | PlatformError.PlatformError;

/** What happens to a session as it is, at `atMs`. */
type Deciding = (state: SessionState, atMs: number) => Change;

export const makeLedger = Effect.gen(function* () {
  const generation = yield* Generation;
  const catalog = yield* Catalog;
  const histories = yield* Histories;
  const clients = yield* Clients;
  const measures = yield* Measures;
  const oneAtATime = yield* Semaphore.make(1);
  const events = makeEventLog();

  /** Runs `work` with nothing kept or told meanwhile but what it keeps and tells. */
  const exclusively = <A, E, R>(work: Effect.Effect<A, E, R>) =>
    oneAtATime.withPermit(Effect.uninterruptible(work));

  const tellTo = Effect.fnUntraced(function* (
    actorIds: ReadonlyArray<string>,
    event: SessionEvent,
    session?: Session,
  ) {
    const atMs = yield* Clock.currentTimeMillis;
    events.add(event, atMs);
    session?.events.add(event, atMs);
    yield* measures.happened(
      event,
      session === undefined
        ? undefined
        : {
            sessionId: session.sessionId,
            runtimeId: Option.getOrUndefined(session.state.runtimeId),
          },
    );
    yield* clients.tell(actorIds, event);
  });

  const write = Effect.fnUntraced(function* (
    session: Session,
    state: SessionState,
  ) {
    const entry = Option.filter(entryOf(state), () => state.kept);
    if (Option.isNone(entry)) {
      return;
    }
    // The history first: where the entry is then not written, all that is left behind is execs that
    // have ended.
    if (state.history !== session.written) {
      yield* histories.write(session.sessionId, state.history);
      session.written = state.history;
    }
    yield* catalog.write(entry.value);
  });

  // What follows is done while nothing else is: each is to be run by `exclusively`.

  /** What changes nothing that a restored server would not have again from its clients, or its runtimes. */
  const show = Effect.fnUntraced(function* (
    session: Session,
    decide: Deciding,
  ) {
    const change = decide(session.state, yield* Clock.currentTimeMillis);
    session.state = change.state;
    for (const event of change.events) {
      yield* tellTo(actorsOf(change.state), event, session);
    }
  });

  /** What is so only once it is kept: where it is not, the session is as it was. */
  const commit = Effect.fnUntraced(function* (
    session: Session,
    decide: Deciding,
  ) {
    const change = decide(session.state, yield* Clock.currentTimeMillis);
    yield* generation.move;
    yield* write(session, change.state);
    yield* show(session, () => change);
  });

  /**
   * What has happened whether it is kept or not. `decide` is asked again where it is not, with why
   * not, which is given. It is told only where the generation moved on.
   */
  const settle = Effect.fnUntraced(function* (
    session: Session,
    decide: (
      state: SessionState,
      atMs: number,
      unkept: Option.Option<string>,
    ) => Change,
  ) {
    const atMs = yield* Clock.currentTimeMillis;
    const before = session.state;
    const change = decide(before, atMs, Option.none());
    const moved = yield* Effect.result(generation.move);
    const kept: Result.Result<void, NotKept> = Result.isFailure(moved)
      ? moved
      : yield* Effect.result(write(session, change.state));
    const unkept = Option.map(Result.getFailure(kept), ({ message }) => ({
      reason: message,
      told: Result.isSuccess(moved),
    }));
    const settled = Option.match(unkept, {
      onNone: () => change,
      onSome: ({ reason }) => decide(before, atMs, Option.some(reason)),
    });
    yield* show(session, () =>
      Result.isSuccess(moved) ? settled : { ...settled, events: [] },
    );
    return unkept;
  });

  return {
    exclusively,
    /** Writes `session` as `state` says it is, without counting that: what calls it has. */
    write,
    within: { show, commit, settle, move: generation.move },
    show: (session: Session, decide: Deciding) =>
      exclusively(show(session, decide)),
    commit: (session: Session, decide: Deciding) =>
      exclusively(commit(session, decide)),
    settle: (session: Session, decide: Parameters<typeof settle>[1]) =>
      exclusively(settle(session, decide)),
    /** Counts what is about to change the state directory besides what is kept of a session. */
    move: exclusively(generation.move),
    /** Tells `actorIds` of what is of no one session. */
    tell: (actorIds: ReadonlyArray<string>, event: SessionEvent) =>
      exclusively(tellTo(actorIds, event)),
    /** What was told of late, of every session. */
    events,
  };
});

export type Ledger = Effect.Success<typeof makeLedger>;
