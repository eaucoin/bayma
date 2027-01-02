/** How a runtime that has come to hold too much is started again. */
import { expect, live, promised, test } from "@bayma/testing";
import { Effect, Option } from "effect";

import { budgetOf } from "../src/index.ts";
import {
  begun,
  commits,
  makeLanguage,
  makeWorld,
  opened,
  over,
  ran,
  said,
  serve,
  settled,
  type World,
} from "@bayma/sessions/testing";

const MIB = 1024 ** 2;
const KEEPS = Option.some("every cell it ran");

/** The runtimes of a language that keeps something of every cell, each of which holds `first` as it starts. */
const keeping = makeLanguage("bun", { keepsOfEachCell: KEEPS });

/** Has the runtime a session had last hold so many MiB. */
const holds = ({ language, holding }: World, sessionId: string, mib: number) =>
  Effect.sync(() => {
    holding.set(language.last(sessionId).pid, mib * MIB);
  });

const BUDGET = { memoryBudget: { all: 100 * MIB } };

test(
  "a runtime that keeps something of each cell has a budget of 2 GiB, and another none, unless given one, its own before all's",
  promised(() => {
    const given = { keeping: 1, all: 2, runtimes: { python: 3 } };
    expect([
      budgetOf({}, "go", KEEPS),
      budgetOf({}, "python", Option.none()),
      budgetOf({ keeping: 1 }, "go", KEEPS),
      budgetOf({ keeping: 1 }, "python", Option.none()),
      budgetOf(given, "go", KEEPS),
      budgetOf(given, "python", Option.none()),
      budgetOf({ runtimes: { go: 0 } }, "go", KEEPS),
    ]).toEqual([2 * 1024 ** 3, 0, 1, 0, 2, 3, 0]);
  }),
);

live(
  "one that grew past its budget is started again once its exec has ended, as the next is told, and only it",
  Effect.gen(function* () {
    const world = yield* makeWorld(yield* keeping);
    const server = yield* serve(world, BUDGET);
    world.holding.set(1000, 40 * MIB).set(1001, 40 * MIB);
    const sessionId = yield* opened(server, { durabilityMode: "checkpointed" });
    yield* holds(world, sessionId, 140);
    yield* ran(server, world, sessionId, commits(1));
    yield* settled;
    expect(world.language.started).toHaveLength(1);

    const execId = yield* begun(server, world, sessionId);
    yield* holds(world, sessionId, 141);
    yield* server.submit(sessionId, "actor_1", "queued");
    yield* world.language.ends(sessionId, commits(1));
    yield* over(server, sessionId, execId);
    yield* world.language.startedTimes(2);
    yield* world.language.written(sessionId, 1);
    yield* world.language.ends(sessionId, commits(1));
    yield* ran(server, world, sessionId, commits(1));
    expect((yield* server.execs(sessionId)).map(({ notice }) => notice))
      .toMatchInlineSnapshot(`
      [
        undefined,
        undefined,
        {
          "memory": {
            "budgetBytes": 104857600,
            "from": "checkpoint",
            "grewBytes": 105906176,
            "keepsOfEachCell": "every cell it ran",
          },
          "returnedFrom": "memory_budget",
        },
        undefined,
      ]
    `);
    expect(said(world)).toMatchInlineSnapshot(`
      [
        "bayma: session sess_…'s bun host has come to hold 101 MiB more than it started with, past the runtime memory budget of 100 MiB, as it keeps every cell it ran: it is started again from the session's checkpoint",
      ]
    `);
  }),
);

live(
  "one of a session with no checkpoint starts afresh, and one that keeps nothing of its cells is said only to have grown",
  Effect.gen(function* () {
    const world = yield* makeWorld();
    const server = yield* serve(world, BUDGET);
    world.holding.set(1000, 0).set(1001, 0);
    const sessionId = yield* opened(server);
    yield* holds(world, sessionId, 300);
    yield* ran(server, world, sessionId);
    yield* world.language.startedTimes(2);
    expect((yield* ran(server, world, sessionId)).notice).toEqual({
      returnedFrom: "memory_budget",
      memory: { grewBytes: 300 * MIB, budgetBytes: 100 * MIB, from: "fresh" },
    });
  }),
);

live(
  "one that its checkpoint brings back past the budget is let be, as is said once",
  Effect.gen(function* () {
    const world = yield* makeWorld();
    const server = yield* serve(world, BUDGET);
    world.holding.set(1000, 0).set(1001, 0);
    const sessionId = yield* opened(server, { durabilityMode: "checkpointed" });
    yield* holds(world, sessionId, 300);
    yield* ran(server, world, sessionId, commits(1));
    yield* world.language.startedTimes(2);
    yield* begun(server, world, sessionId);
    yield* holds(world, sessionId, 300);
    yield* world.language.ends(sessionId, commits(1));
    yield* ran(server, world, sessionId, commits(1));
    yield* ran(server, world, sessionId, commits(1));
    yield* settled;
    expect(world.language.started).toHaveLength(2);
    expect(said(world)).toMatchInlineSnapshot(`
      [
        "bayma: session sess_…'s bun host has come to hold 300 MiB more than it started with, past the runtime memory budget of 100 MiB: it is started again from the session's checkpoint",
        "bayma: session sess_…'s host, restored from its checkpoint, already holds 300 MiB more than it started with, past the runtime memory budget: the budget stands down for the session until it is closed",
      ]
    `);
  }),
);

live(
  "one whose memory cannot be told is not held to its budget, as is said once of each that has one",
  Effect.gen(function* () {
    const world = yield* makeWorld();
    const server = yield* serve(world, BUDGET);
    const sessionId = yield* opened(server);
    yield* ran(server, world, sessionId);
    yield* ran(server, world, sessionId);
    world.holding.set(1001, 0);
    const other = yield* opened(server);
    world.holding.delete(1001);
    yield* ran(server, world, other);
    yield* ran(server, world, other);
    yield* settled;
    expect(said(world)).toMatchInlineSnapshot(`
      [
        "bayma: session sess_…'s bun host, pid 1000, says nothing of its memory the runtime memory budget can count, in its /proc smaps_rollup, status or smaps: the budget does not hold it",
        "bayma: session sess_…'s bun host, pid 1001, says nothing of its memory the runtime memory budget can count, in its /proc smaps_rollup, status or smaps: the budget does not hold it",
      ]
    `);
    yield* server.killed;

    world.said.length = 0;
    const unbounded = yield* serve(world);
    yield* ran(unbounded, world, yield* opened(unbounded));
    expect(world.said).toEqual([]);
  }),
);

live(
  "none is started again while the sandbox is saved, and one that is no more is not counted",
  Effect.gen(function* () {
    const world = yield* makeWorld();
    const server = yield* serve(world, BUDGET);
    world.holding.set(1000, 0).set(1001, 0);
    const sessionId = yield* opened(server);
    const execId = yield* begun(server, world, sessionId);
    yield* holds(world, sessionId, 300);
    yield* server.sandbox.save;
    yield* world.language.ends(sessionId);
    yield* settled;
    expect(world.language.started).toHaveLength(1);
    yield* server.sandbox.resume;
    yield* over(server, sessionId, execId);
    yield* world.language.startedTimes(2);

    const last = yield* begun(server, world, sessionId);
    world.holding.delete(1001);
    yield* world.language.dies(sessionId);
    yield* over(server, sessionId, last);
    yield* world.language.startedTimes(3);
    expect(said(world).slice(1)).toMatchInlineSnapshot(`
      [
        "bayma: session sess_…'s bun runtime ended (runtime process exited: exited with code 1): it is started again afresh, the session having no checkpoint",
        "bayma: session sess_…'s bun host, pid 1002, says nothing of its memory the runtime memory budget can count, in its /proc smaps_rollup, status or smaps: the budget does not hold it",
      ]
    `);
  }),
);
