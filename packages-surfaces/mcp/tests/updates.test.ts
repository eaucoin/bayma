/** What a client is told as sessions change. */
import { type SessionEvent } from "@bayma/model";
import { settled } from "@bayma/sessions/testing";
import { expect, live } from "@bayma/testing";
import { Effect, Latch } from "effect";

import { makeUpdates } from "../src/index.ts";

const STARTED: SessionEvent = {
  type: "session/started",
  sessionId: "s",
  status: "live_idle",
};
const RAN: SessionEvent = {
  type: "exec/started",
  sessionId: "s",
  execId: "e",
  startedAtMs: 1,
};
const PRESSED: SessionEvent = {
  type: "session/pressureWarning",
  liveSessions: 1,
  maxSessions: 1,
};

/** What is told of `events`, which come while the first is told of. */
const toldOf = (
  subscriptions: ReadonlyArray<string>,
  ...events: ReadonlyArray<SessionEvent>
) =>
  Effect.gen(function* () {
    const told: Array<string> = [];
    const open = yield* Latch.make();
    const telling = (what: string) =>
      Effect.sync(() => {
        told.push(what);
      }).pipe(Effect.andThen(open.await));
    const publish = yield* makeUpdates({
      subscriptions: new Set(subscriptions),
      tellListChanged: telling("the list"),
      tellUpdated: telling,
    });
    for (const event of events) {
      yield* publish(event);
      yield* settled;
    }
    yield* open.open;
    yield* settled;
    return told;
  });

live(
  "a client is told only of what it subscribed to, and of the list as it changes",
  Effect.gen(function* () {
    const exec = "bayma:///session/s/exec/e";
    expect(yield* toldOf([], RAN, PRESSED)).toEqual([]);
    expect(yield* toldOf([], STARTED)).toEqual(["the list"]);
    expect(
      yield* toldOf(
        [exec, `${exec}/messages`, "bayma:///session/s", "bayma:///session/t"],
        RAN,
      ),
    ).toEqual(["bayma:///session/s", exec, `${exec}/messages`]);
    expect(
      yield* toldOf(["bayma:///sessions", "bayma:///server/events"], PRESSED),
    ).toEqual(["bayma:///server/events", "bayma:///sessions"]);
  }),
);

live(
  "what changes again while a client is told is told once more, and no oftener",
  Effect.gen(function* () {
    const uri = "bayma:///session/s";
    expect(yield* toldOf([uri], RAN, RAN, RAN, STARTED)).toEqual([
      uri,
      "the list",
      uri,
    ]);
  }),
);
