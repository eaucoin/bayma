/** What a save of the sandbox the server runs in asks of it, and the restore from one. */
import { type ExecNotice } from "@bayma/model";
import { Generation } from "@bayma/persistence";
import { Duration, Effect, FileSystem, Option } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { type Containment } from "./containment.ts";
import { type Directories } from "./directories.ts";
import { SaveOutlived } from "./errors.ts";
import { type Ledger } from "./ledger.ts";
import { type Roster } from "./roster.ts";
import { pendingOf, restoredWithin as restored } from "./state.ts";

/** How long a runtime has to collect its garbage as a save that ends the sandbox is taken. */
const GARBAGE_WITHIN = Duration.seconds(5);

export const makeSaves = Effect.fnUntraced(function* (
  { sessions, goneIdleSinceMs }: Roster,
  ledger: Ledger,
  { report }: Containment,
  directories: Directories,
) {
  const fs = yield* FileSystem.FileSystem;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const generation = yield* Generation;

  const activity = Effect.gen(function* () {
    const pending = [...sessions.values()].map(({ state }) => ({
      sessionId: state.sessionId,
      execs: pendingOf(state),
      // Those that have not ended are its last.
      idleSinceMs:
        state.history.at(-1 - pendingOf(state).length)?.finishedAtMs ?? 0,
    }));
    const running = pending.flatMap(({ sessionId, execs: each }) =>
      each.flatMap(({ status, execId }) =>
        status === "running" ? [{ sessionId, execId }] : [],
      ),
    );
    const count = pending.reduce(
      (sum, { execs: each }) => sum + each.length,
      0,
    );
    return {
      execsRunning: running.length,
      execsQueued: count - running.length,
      running,
      idleSinceMs:
        count > 0
          ? null
          : Math.max(
              yield* goneIdleSinceMs,
              ...pending.map(({ idleSinceMs }) => idleSinceMs),
            ),
      generation: yield* generation.current,
    };
  });

  const collectGarbage = Effect.suspend(() =>
    Effect.forEach(
      [...sessions.values()],
      (session) => {
        const collect = Option.flatMap(
          Option.filter(
            session.live,
            ({ spent, running }) =>
              session.state.status === "live_idle" &&
              !spent &&
              Option.isNone(running),
          ),
          ({ runtime }) => runtime.collectGarbage,
        );
        return Option.match(collect, {
          onNone: () => Effect.succeed(0),
          onSome: (within) =>
            within(GARBAGE_WITHIN).pipe(
              Effect.as(1),
              Effect.catch(({ message }) =>
                Effect.as(
                  report(
                    session,
                    `session ${session.sessionId}'s ${Option.getOrElse(session.state.runtimeId, () => "")} runtime did not collect its garbage before the save: ${message}`,
                  ),
                  0,
                ),
              ),
            ),
        });
      },
      { concurrency: "unbounded" },
    ).pipe(Effect.map((each) => each.reduce((sum, count) => sum + count, 0))),
  );

  const sync = Effect.gen(function* () {
    const wanted = [
      directories.root,
      ...new Set([...sessions.values()].map(({ state }) => state.cwd)),
    ];
    const there = yield* Effect.filter(wanted, (directory) =>
      Effect.orElseSucceed(fs.exists(directory), () => false),
    );
    yield* spawner.exitCode(
      ChildProcess.make("sync", ["--file-system", ...there]),
    );
  });

  const saving = ledger.exclusively(
    Effect.gen(function* () {
      // A server whose generation is stale says nothing of a save over what is newer.
      yield* generation.assertCurrent;
      const { running } = yield* activity;
      const caught = { generation: yield* generation.current, running };
      yield* generation.writeLastSave(caught);
      return caught;
    }),
  );

  const assertRestorable = Effect.gen(function* () {
    const caught = yield* generation.current;
    const onDisk = yield* Effect.mapError(
      generation.onDisk,
      ({ message }) =>
        new SaveOutlived({
          reason: `the state generation cannot be read, so this save may be one the state directory has moved on from: ${message}`,
        }),
    );
    yield* onDisk === caught
      ? Effect.void
      : Effect.fail(
          new SaveOutlived({
            reason: `the state directory has moved on since this save: its generation is ${onDisk}, and was ${caught} as the sandbox was saved`,
          }),
        );
  });

  const restoredWithin = Effect.fnUntraced(function* (
    snapshotAtMs: number,
    stopReason?: string,
  ) {
    const from = { returnedFrom: "sandbox_snapshot", snapshotAtMs } as const;
    const notice: ExecNotice =
      stopReason === undefined ? from : { ...from, stopReason };
    const live = [...sessions.values()].filter((session) =>
      Option.isSome(session.live),
    );
    // Each is told, whatever comes of the others.
    const [, failures] = yield* Effect.partition(live, (session) =>
      (pendingOf(session.state).length > 0 ? ledger.commit : ledger.show)(
        session,
        (state) => restored(state, notice),
      ),
    );
    for (const failure of failures) {
      return yield* Effect.fail(failure);
    }
    return undefined;
  });

  return {
    activity,
    collectGarbage,
    sync,
    saving,
    assertRestorable,
    restoredWithin,
  };
});
