/** How a stop is held for a save of the sandbox, and what lets it go or goes on with it. */
import { Sandbox, layer as sandboxLayer } from "@bayma/sandbox";
import { expect, test } from "@bayma/testing";
import { Duration, Effect } from "effect";
import { TestClock, TestConsole } from "effect/testing";

import { type HeldStop, makeHeldStop } from "../src/index.ts";

/** A stop held for `seconds`, and what came of it. */
const held = (
  seconds: number,
  body: (
    stop: HeldStop,
    came: () => ReadonlyArray<string>,
  ) => Effect.Effect<void, never, Sandbox>,
) =>
  Effect.gen(function* () {
    const calls: Array<string> = [];
    const call = (what: string) => Effect.sync(() => void calls.push(what));
    const stop = yield* makeHeldStop({
      wait: Duration.seconds(seconds),
      sessions: { holdStop: call, releaseStop: call("released") },
      stop: call("stopped"),
    });
    yield* body(stop, () => calls.splice(0));
  }).pipe(Effect.provide(sandboxLayer));

const HELD =
  "the server is stopping: it holds its stop for up to 20 s for a save of its sandbox, and takes no new session or exec meanwhile";

test(
  "a stop that is held for nothing goes on at once",
  held(0, (stop, came) =>
    Effect.gen(function* () {
      yield* stop.goOn("asked");
      yield* stop.begin;
      expect(came()).toEqual(["stopped"]);
    }),
  ),
);

test(
  "a held stop goes on as its wait ends, once",
  held(20, (stop, came) =>
    Effect.gen(function* () {
      yield* stop.begin;
      yield* stop.begin;
      expect(came()).toEqual([HELD]);
      yield* TestClock.adjust("19 seconds");
      expect(came()).toEqual([]);
      yield* TestClock.adjust("1 second");
      expect(came()).toEqual(["stopped"]);
      yield* TestClock.adjust("1 minute");
      expect(came()).toEqual([]);
    }),
  ).pipe(
    Effect.andThen(TestConsole.errorLines),
    Effect.map((lines) => {
      expect(lines).toEqual([
        "bayma: stopping, held for up to 20 s for a save of the sandbox; sandbox-hook stop goes on with it at once",
        "bayma: the held stop goes on, as no save of the sandbox came within 20 s",
      ]);
    }),
  ),
);

test(
  "a save under way as the wait ends decides: a restore lets the stop go, a resume goes on with it",
  held(20, (stop, came) =>
    Effect.gen(function* () {
      const sandbox = yield* Sandbox;
      yield* stop.begin;
      yield* sandbox.save;
      yield* TestClock.adjust("1 minute");
      expect(came()).toEqual([HELD]);
      yield* sandbox.resume;
      yield* stop.restored;
      expect(came()).toEqual(["released"]);
      yield* stop.resumed;
      expect(came()).toEqual([]);
      yield* stop.begin;
      yield* stop.resumed;
      expect(came()).toEqual([HELD, "stopped"]);
    }),
  ),
);

test(
  "a stop asked before SIGTERM has the next within the wait go on at once, unless a save came between",
  held(20, (stop, came) =>
    Effect.gen(function* () {
      yield* stop.goOn("asked");
      yield* TestClock.adjust("20 seconds");
      yield* stop.begin;
      expect(came()).toEqual(["stopped"]);
      yield* stop.goOn("asked");
      yield* TestClock.adjust("21 seconds");
      yield* stop.begin;
      expect(came()).toEqual([HELD]);
      yield* stop.restored;
      for (const spend of [stop.restored, stop.resumed]) {
        came();
        yield* stop.goOn("asked");
        yield* spend;
        yield* stop.begin;
        expect(came()).toEqual([HELD]);
        yield* stop.restored;
      }
    }),
  ),
);
