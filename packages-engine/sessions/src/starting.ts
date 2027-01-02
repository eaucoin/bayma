/** How a server takes up the sessions the one before it left. */
import { Operator } from "@bayma/core/operator";
import {
  Criu,
  PID_ADVANCE_BUDGET,
  pidReservation,
  type Unrestorable,
} from "@bayma/criu";
import { incompatible, type RuntimeId } from "@bayma/model";
import {
  Catalog,
  type CatalogEntry,
  Checkpoints,
  Generation,
  Histories,
} from "@bayma/persistence";
import { Clock, Effect, Option, Result } from "effect";

import { type Directories } from "./directories.ts";
import { type Ledger } from "./ledger.ts";
import { loaded, unloadable } from "./loading.ts";
import { type Removal } from "./removal.ts";
import { type Roster } from "./roster.ts";
import { Runtimes } from "./runtime.ts";
import { makeSession } from "./session.ts";
import { type Settings } from "./settings.ts";

const unhosted = (runtimeId: RuntimeId): string =>
  `runtime is unavailable: ${runtimeId}`;

/** Takes up what the server before this one kept, once, before anything is asked. */
export const makeLoad = Effect.fnUntraced(function* (
  { sessions }: Roster,
  ledger: Ledger,
  { forget }: Removal,
  directories: Directories,
  settings: Settings,
) {
  const catalog = yield* Catalog;
  const histories = yield* Histories;
  const checkpoints = yield* Checkpoints;
  const generation = yield* Generation;
  const runtimes = yield* Runtimes;
  const criu = yield* Effect.serviceOption(Criu);
  const { tell } = yield* Operator;

  /** Why this server does not restore the process snapshot `entry` has, if it does not, which is said. */
  const unrestorableOf = Effect.fnUntraced(function* (entry: CatalogEntry) {
    const { sessionId, runtimeId, processSnapshot } = entry;
    if (processSnapshot === undefined) {
      return Option.none<Unrestorable>();
    }
    const runtime = runtimes.get(runtimeId);
    const unrestorable =
      runtime === undefined
        ? Option.some({ reason: unhosted(runtimeId), elsewhere: false })
        : yield* runtime.unrestorable(
            processSnapshot,
            directories.snapshotOf(sessionId),
          );
    yield* Option.match(unrestorable, {
      onNone: () => Effect.void,
      onSome: ({ reason }) =>
        tell(
          `bayma: session ${sessionId}'s process snapshot cannot be restored: ${reason}`,
          { "bayma.session.id": sessionId, "bayma.runtime": runtimeId },
        ),
    });
    return unrestorable;
  });

  const take = Effect.fnUntraced(function* (entry: CatalogEntry) {
    const { sessionId, runtimeId } = entry;
    const atMs = yield* Clock.currentTimeMillis;
    const ephemeral = entry.closed || entry.durabilityMode === "ephemeral";
    const history = yield* Effect.result(
      Effect.mapError(histories.read(sessionId), ({ message }) => message),
    );
    const checkpoint = yield* checkpoints.read(sessionId).pipe(
      Effect.map(Option.map(({ manifest }) => manifest)),
      Effect.mapError(({ message }) => message),
      Effect.result,
    );
    const runtime = runtimes.get(runtimeId);
    const state = loaded(
      {
        entry,
        history,
        checkpoint,
        incompatible: Option.flatMap(
          Option.flatten(Result.getSuccess(checkpoint)),
          (manifest) =>
            runtime === undefined
              ? Option.some(unhosted(runtimeId))
              : incompatible(manifest, runtimeId, runtime.checkpointCodecs),
        ),
        unrestorable: ephemeral ? Option.none() : yield* unrestorableOf(entry),
      },
      atMs,
    );
    if (Option.isNone(state)) {
      // One whose entry cannot be removed stays for the next start, and stops nothing.
      return yield* forget({ sessionId, unreadable: Option.none() }).pipe(
        Effect.catch(({ message }) =>
          tell(
            `bayma: could not remove closed session ${sessionId}'s catalog entry, which the next start removes: ${message}`,
          ),
        ),
      );
    }
    const session = makeSession(
      state.value,
      Result.getOrElse(history, () => []),
    );
    yield* ledger.exclusively(ledger.write(session, state.value));
    sessions.set(sessionId, session);
    return undefined;
  });

  /**
   * A snapshot restores its tree at the PIDs it had, so before this server starts anything, the PID
   * counter moves past those of the snapshots it is near: nothing started from now on can take one of
   * them. Those further ahead are left, as no start waits that long.
   */
  const reservePids = Effect.gen(function* () {
    const snapshots = [...sessions.values()].flatMap(({ state }) =>
      Option.isNone(state.unrestorable) ? Option.toArray(state.snapshot) : [],
    );
    if (snapshots.length === 0 || Option.isNone(criu)) {
      return;
    }
    const counter = yield* criu.value.counter;
    if (Option.isNone(counter)) {
      yield* tell(
        "bayma: process snapshots may not restore: this PID namespace's PID counter cannot be read, so it is moved past none of their PIDs",
      );
      return;
    }
    const { advance, beyond } = pidReservation(counter.value, snapshots);
    yield* Option.match(beyond, {
      onNone: () => Effect.void,
      onSome: ({ count, nearest }) =>
        tell(
          `bayma: ${count} process snapshot(s) lie further ahead of the PID counter than a start moves it, ${PID_ADVANCE_BUDGET} PIDs, the nearest ${nearest} PIDs ahead: each restores while its PIDs stay free, and else from its checkpoint`,
        ),
    });
    yield* Option.match(advance, {
      onNone: () => Effect.void,
      onSome: ({ past, wrapping }) =>
        Effect.catch(
          criu.value.advancePast(past, { wrapping }),
          // A restore that then finds a PID taken fails, and its session comes back otherwise.
          ({ message }) =>
            tell(`bayma: process snapshots may not restore: ${message}`),
        ),
    });
  });

  const dumped = (sessionId: string) =>
    Option.exists(Option.fromNullishOr(sessions.get(sessionId)), ({ state }) =>
      Option.isSome(state.snapshot),
    );

  return Effect.gen(function* () {
    // A start that is no restore: no save from before it may be restored.
    yield* generation.startAfresh;
    yield* ledger.move;
    const { entries, unreadable } = yield* catalog.list;
    const atMs = yield* Clock.currentTimeMillis;
    const { cols, rows } = settings;
    for (const entry of unreadable) {
      sessions.set(
        entry.sessionId,
        makeSession(
          unloadable(entry, { cwd: directories.root, cols, rows }, atMs),
        ),
      );
    }
    for (const entry of entries) {
      yield* take(entry);
    }
    yield* directories.sweep((sessionId) => sessions.has(sessionId), dumped);
    yield* reservePids;
    yield* directories.emptyScratch((sessionId) => !dumped(sessionId));
  });
});
