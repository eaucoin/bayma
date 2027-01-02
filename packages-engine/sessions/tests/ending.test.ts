/** What becomes of a session whose runtime ends by itself. */
import { expect, live } from "@bayma/testing";
import { Effect, Fiber, Option } from "effect";
import { TestClock } from "effect/testing";

import {
  ACTOR,
  becomes,
  begun,
  commits,
  kinds,
  makeWorld,
  opened,
  over,
  ran,
  said,
  serve,
  settled,
  until,
} from "@bayma/sessions/testing";

live(
  "a runtime an exec ends comes back however often, the exec ended saying why, and each next one told",
  Effect.gen(function* () {
    const world = yield* makeWorld();
    const server = yield* serve(world);
    const sessionId = yield* opened(server, { durabilityMode: "checkpointed" });
    yield* ran(server, world, sessionId, commits(1));
    for (let times = 0; times < 2; times += 1) {
      const execId = yield* begun(server, world, sessionId);
      yield* world.language.dies(sessionId);
      const exec = yield* over(server, sessionId, execId);
      expect(exec.messages).toMatchObject([
        {
          kind: "error",
          text: "runtime process exited: exited with code 1\nThe session's live state was lost: its runtime is started again from the session's checkpoint.",
        },
      ]);
      expect(
        (yield* ran(server, world, sessionId, commits(1))).notice,
      ).toMatchObject({
        returnedFrom: "runtime_exit",
        restart: { from: "checkpoint" },
      });
    }
    expect(world.language.started).toHaveLength(3);
    expect(kinds(world)).not.toContain("session/quarantined");
  }),
);

live(
  "execs that wait as their runtime is killed for its memory run on the one started again, the first of them told",
  Effect.gen(function* () {
    const world = yield* makeWorld();
    const server = yield* serve(world);
    const sessionId = yield* opened(server);
    yield* begun(server, world, sessionId, "one");
    yield* server.submit(sessionId, ACTOR, "two");
    world.language.starting = settled;
    yield* world.language.dies(
      sessionId,
      "killed",
      Option.some({ limit: Option.some("4 GiB") }),
    );
    const { execId: third } = yield* server.submit(sessionId, ACTOR, "three");
    yield* world.language.startedTimes(2);
    yield* world.language.written(sessionId, 1);
    yield* world.language.ends(sessionId);
    yield* world.language.written(sessionId, 2);
    yield* world.language.ends(sessionId);
    yield* over(server, sessionId, third);
    const execs = yield* server.execs(sessionId);
    expect(execs.map(({ status, notice }) => ({ status, notice }))).toEqual([
      { status: "error", notice: undefined },
      {
        status: "ok",
        notice: {
          returnedFrom: "memory_kill",
          memoryKill: { limit: "4 GiB", from: "fresh" },
        },
      },
      { status: "ok", notice: undefined },
    ]);
    expect(world.language.last(sessionId).written).toEqual(["two", "three"]);
    expect(said(world)).toMatchInlineSnapshot(`
      [
        "bayma: session sess_…'s bun runtime ran out of its memory (4 GiB) and was killed by the kernel: it is started again afresh, the session having no checkpoint",
      ]
    `);
  }),
);

for (const [how, kill] of [
  ["ended with no exec running", Option.none()],
  ["was killed for its memory", Option.some({ limit: Option.none<string>() })],
] as const) {
  live(
    `a runtime that ${how} twice within a minute is not started again, and one that did so later is`,
    Effect.gen(function* () {
      const world = yield* makeWorld();
      const server = yield* serve(world);
      const sessionId = yield* opened(server);
      yield* world.language.dies(sessionId, "gone", kill);
      yield* world.language.startedTimes(2);
      yield* becomes(server, sessionId, "live_idle");
      yield* TestClock.adjust("61 seconds");
      yield* world.language.dies(sessionId, "gone", kill);
      yield* world.language.startedTimes(3);
      yield* becomes(server, sessionId, "live_idle");
      yield* TestClock.adjust("59 seconds");
      yield* world.language.dies(sessionId, "gone", kill);
      const detail = yield* becomes(server, sessionId, "quarantined");
      expect(world.language.started).toHaveLength(3);
      expect(detail).toMatchObject({
        status: "quarantined",
        quarantineReason: `runtime process exited: gone\n${
          Option.isSome(kill)
            ? "the kernel killed it for its memory again"
            : "it ended with no exec running again"
        } within 60 s of the last time, so it is not started again`,
      });
    }).pipe(Effect.provide(TestClock.layer())),
  );
}

live(
  "a session closed as its runtime is about to be started again stays closed",
  Effect.gen(function* () {
    const world = yield* makeWorld();
    const server = yield* serve(world);
    const sessionId = yield* opened(server);
    yield* server.sandbox.save;
    yield* world.language.dies(sessionId);
    yield* settled;
    expect(world.language.started).toHaveLength(1);
    const closing = yield* Effect.forkScoped(server.close(sessionId, ACTOR));
    yield* settled;
    yield* server.sandbox.resume;
    yield* Fiber.join(closing);
    expect(yield* server.list).toEqual([]);
    expect(world.language.started.every(({ ended }) => ended)).toBe(true);
  }),
);

live(
  "a runtime that ends while the sandbox is saved is started again only once it runs on",
  Effect.gen(function* () {
    const world = yield* makeWorld();
    const server = yield* serve(world);
    const sessionId = yield* opened(server);
    yield* server.sandbox.save;
    yield* world.language.dies(sessionId);
    yield* settled;
    expect(world.language.started).toHaveLength(1);
    expect((yield* server.detail(sessionId)).status).toBe("recovering");
    yield* server.sandbox.resume;
    yield* world.language.startedTimes(2);
    yield* becomes(server, sessionId, "live_idle");
    expect((yield* ran(server, world, sessionId)).notice).toMatchObject({
      returnedFrom: "runtime_exit",
    });
  }),
);

live(
  "one that cannot be started again leaves its session quarantined, said to the operator",
  Effect.gen(function* () {
    const world = yield* makeWorld();
    const server = yield* serve(world);
    const sessionId = yield* opened(server);
    world.language.fails.start = Option.some("no memory");
    yield* world.language.dies(sessionId);
    expect(yield* becomes(server, sessionId, "quarantined")).toMatchObject({
      status: "quarantined",
      quarantineReason: "no memory",
    });
    yield* until("it was said", () => world.said.length === 2);
    expect(world.said.at(-1)).toBe(
      `bayma: session ${sessionId}'s runtime was not started again after it ended: no memory`,
    );
  }),
);
