/**
 * A server saved and resumed. The clocks of a sandbox restored after an hour saved jump on by the
 * hour: here, they are turned past every wait begun before the save.
 */
import { expect, live, test } from "@bayma/testing";
import { Deferred, Effect, Fiber, FileSystem } from "effect";
import { TestClock } from "effect/testing";

import { layer, Sandbox } from "../src/index.ts";

/** A test of a server's sandbox. */
const sandboxed = <E>(
  name: string,
  body: (sandbox: Sandbox["Service"]) => Effect.Effect<void, E>,
): void => {
  test(name, Effect.provide(Effect.flatMap(Sandbox, body), layer));
};

/** Whether `fiber` has ended, once what is to run now has. */
const ended = <A, E>(fiber: Fiber.Fiber<A, E>) =>
  Effect.gen(function* () {
    // What waits for the event loop to have polled waits for a turn of it.
    yield* Effect.promise(
      () =>
        new Promise((resolve) => {
          setImmediate(resolve);
        }),
    );
    return fiber.pollUnsafe() !== undefined;
  });

sandboxed("a wait is as long as it says while the server runs", ({ sleep }) =>
  Effect.gen(function* () {
    const waiting = yield* Effect.forkChild(sleep("1 second"));
    yield* TestClock.adjust("999 millis");
    expect(yield* ended(waiting)).toBe(false);
    yield* TestClock.adjust("1 millis");
    expect(yield* ended(waiting)).toBe(true);
  }),
);

sandboxed(
  "a wait that would end while the server is saved begins again, whole, once it resumes",
  ({ sleep, save, resume, isSaved }) =>
    Effect.gen(function* () {
      const waiting = yield* Effect.forkChild(sleep("1 second"));
      yield* TestClock.adjust("400 millis");
      yield* save;
      expect(yield* isSaved).toBe(true);
      // Restored an hour later, before the server hears of it.
      yield* TestClock.adjust("1 hour");
      expect(yield* ended(waiting)).toBe(false);
      yield* resume;
      expect(yield* isSaved).toBe(false);
      yield* TestClock.adjust("999 millis");
      expect(yield* ended(waiting)).toBe(false);
      yield* TestClock.adjust("1 millis");
      expect(yield* ended(waiting)).toBe(true);
    }),
);

/**
 * Has a wait come due while the server does not run, as one restored waits for its pages, and what
 * `heard` does come meanwhile.
 */
const overdue = (
  { sleep }: Sandbox["Service"],
  heard: Effect.Effect<unknown>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const waiting = yield* Effect.forkChild(sleep("5 millis"));
    yield* Effect.forkChild(
      Effect.andThen(Effect.orDie(fs.readFileString("/dev/null")), heard),
    );
    yield* Effect.yieldNow;
    Bun.sleepSync(20);
    return waiting;
  });

live(
  "a wait ends only once the server has read what came by then",
  Effect.gen(function* () {
    const heard = yield* Deferred.make<void>();
    const waiting = yield* overdue(
      yield* Sandbox,
      Deferred.succeed(heard, undefined),
    );
    expect(
      yield* Effect.raceFirst(
        Effect.as(Fiber.join(waiting), "waited"),
        Effect.as(Deferred.await(heard), "heard"),
      ),
    ).toBe("heard");
  }).pipe(Effect.provide(layer)),
);

live(
  "a wait that came due as the server was saved, by what it read then, begins again too",
  Effect.gen(function* () {
    const sandbox = yield* Sandbox;
    const waiting = yield* overdue(sandbox, sandbox.save);
    yield* Effect.sleep("10 millis");
    expect(yield* ended(waiting)).toBe(false);
    yield* sandbox.resume;
    yield* Fiber.join(waiting);
  }).pipe(Effect.provide(layer)),
);

sandboxed(
  "a saved server resumes within a time it runs, or does not",
  ({ resumesWithin, save, resume }) =>
    Effect.gen(function* () {
      expect(yield* resumesWithin(1)).toBe(true);
      yield* save;
      const resumed = yield* Effect.forkChild(resumesWithin(3));
      yield* TestClock.adjust("2 seconds");
      yield* resume;
      expect(yield* Fiber.join(resumed)).toBe(true);
      yield* save;
      const given = yield* Effect.forkChild(resumesWithin(3));
      yield* TestClock.adjust("3 seconds");
      expect(yield* Fiber.join(given)).toBe(false);
    }),
);

sandboxed(
  "a save waits for what holds files open to end, and none starts until the server resumes",
  ({ holdingFiles, filesClosed, save, saving, resume }) =>
    Effect.gen(function* () {
      const done: Array<string> = [];
      const finish = yield* Deferred.make<void>();
      const say = (what: string) =>
        Effect.sync(() => {
          done.push(what);
        });
      const first = yield* Effect.forkChild(
        holdingFiles(Effect.andThen(Deferred.await(finish), say("first"))),
      );
      const stopped = yield* Effect.forkChild(
        holdingFiles(Effect.andThen(saving, say("stopped"))),
      );
      expect(yield* ended(stopped)).toBe(false);
      yield* save;
      expect(yield* ended(stopped)).toBe(true);

      const closed = yield* Effect.forkChild(filesClosed);
      const second = yield* Effect.forkChild(holdingFiles(say("second")));
      expect(yield* ended(closed)).toBe(false);
      yield* Deferred.succeed(finish, undefined);
      yield* Fiber.join(first);
      yield* Fiber.join(closed);
      expect(done).toEqual(["stopped", "first"]);
      yield* resume;
      yield* Fiber.join(second);
      yield* filesClosed;
      expect(done).toEqual(["stopped", "first", "second"]);
    }),
);
