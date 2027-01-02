/** How an exec is interrupted, and what becomes of its session. */
import { expect, live } from "@bayma/testing";
import { Effect, Latch, Option } from "effect";

import {
  ACTOR,
  begun,
  commits,
  kinds,
  makeLanguage,
  makeWorld,
  opened,
  over,
  ran,
  refusal,
  serve,
  settled,
  until,
} from "@bayma/sessions/testing";

live(
  "an exec interrupted softly ends, and the next runs on the same runtime, told of nothing",
  Effect.gen(function* () {
    const world = yield* makeWorld();
    const server = yield* serve(world);
    const sessionId = yield* opened(server);
    const execId = yield* begun(server, world, sessionId, "for (;;);");
    const { execId: queued } = yield* server.submit(sessionId, ACTOR, "next");
    world.told.length = 0;
    expect(yield* server.interrupt(sessionId, ACTOR)).toMatchObject({
      status: "live_idle",
    });
    expect(yield* over(server, sessionId, execId)).toMatchObject({
      status: "interrupted",
      interruptionReason: "controller_request",
    });
    yield* world.language.written(sessionId, 2);
    yield* world.language.ends(sessionId);
    const next = yield* over(server, sessionId, queued);
    expect(next.status).toBe("ok");
    expect(next).not.toHaveProperty("notice");
    expect(kinds(world)).toMatchInlineSnapshot(`
      [
        "exec/finished",
        "session/statusChanged",
        "exec/started",
        "session/statusChanged",
        "exec/ptyDelta",
        "exec/finished",
        "session/statusChanged",
      ]
    `);
    expect(world.language.started).toHaveLength(1);
  }),
);

live(
  "an interrupt with no exec running does nothing",
  Effect.gen(function* () {
    const world = yield* makeWorld();
    const server = yield* serve(world);
    const sessionId = yield* opened(server);
    world.told.length = 0;
    yield* server.interrupt(sessionId, ACTOR);
    expect(world.told).toEqual([]);
  }),
);

live(
  "an exec interrupted as it is made ready never starts, and the next does",
  Effect.gen(function* () {
    const ready = yield* Latch.make();
    const world = yield* makeWorld(
      yield* makeLanguage("bun", {
        prepare: ({ code }) =>
          Effect.as(ready.await, {
            input: code,
            hear: () => ({ done: false, envelopes: [] }),
          }),
      }),
    );
    const server = yield* serve(world);
    const sessionId = yield* opened(server);
    const { execId } = yield* server.submit(sessionId, ACTOR, "for (;;);");
    yield* settled;
    yield* server.interrupt(sessionId, ACTOR);
    expect(yield* server.exec(sessionId, execId)).toMatchObject({
      status: "interrupted",
      interruptionReason: "controller_request",
    });
    yield* server.submit(sessionId, ACTOR, "next");
    yield* ready.open;
    yield* world.language.written(sessionId);
    expect(world.language.last(sessionId).written).toEqual(["next"]);
  }),
);

live(
  "an exec interrupted as its runtime is given it is interrupted once the runtime has it",
  Effect.gen(function* () {
    const room = yield* Latch.make();
    const world = yield* makeWorld();
    const server = yield* serve(world);
    const sessionId = yield* opened(server);
    world.language.writing = room.await;
    const { execId } = yield* server.submit(sessionId, ACTOR, "for (;;);");
    yield* until("it is running", () => kinds(world).includes("exec/started"));
    world.language.interrupting = Effect.sync(() => {
      expect(world.language.last(sessionId).written).toEqual(["for (;;);"]);
    });
    yield* Effect.forkChild(Effect.andThen(settled, room.open));
    yield* server.interrupt(sessionId, ACTOR);
    expect((yield* server.exec(sessionId, execId)).status).toBe("interrupted");
  }),
);

live(
  "an exec that nothing less stops ends with its runtime, which is started again from the checkpoint, as the next is told",
  Effect.gen(function* () {
    const world = yield* makeWorld();
    const server = yield* serve(world);
    const sessionId = yield* opened(server, { durabilityMode: "checkpointed" });
    yield* ran(server, world, sessionId, commits(1));
    world.language.interrupts = "recycle";
    const execId = yield* begun(server, world, sessionId, "for (;;);");
    world.told.length = 0;
    expect(yield* server.interrupt(sessionId, ACTOR)).toMatchObject({
      status: "live_idle",
    });
    expect(kinds(world)).toMatchInlineSnapshot(`
      [
        "exec/finished",
        "session/runtimeRecycled",
        "session/statusChanged",
      ]
    `);
    expect((yield* server.exec(sessionId, execId)).status).toBe("interrupted");
    expect(world.language.started).toMatchObject([
      { ended: true },
      { ended: false, restored: false },
    ]);
    expect(
      (yield* ran(server, world, sessionId, commits(2))).notice,
    ).toMatchObject({
      returnedFrom: "interrupt",
      restart: { from: "checkpoint" },
    });
    expect(yield* ran(server, world, sessionId, commits(3))).not.toHaveProperty(
      "notice",
    );
  }),
);

live(
  "a session that keeps no checkpoint comes back afresh as it is interrupted",
  Effect.gen(function* () {
    const world = yield* makeWorld();
    world.language.interrupts = "recycle";
    const server = yield* serve(world);
    const sessionId = yield* opened(server);
    yield* begun(server, world, sessionId);
    yield* server.interrupt(sessionId, ACTOR);
    expect((yield* ran(server, world, sessionId)).notice).toEqual({
      returnedFrom: "interrupt",
      restart: { from: "fresh" },
    });
  }),
);

live(
  "an exec that ends as it is interrupted ends once, interrupted",
  Effect.gen(function* () {
    const world = yield* makeWorld();
    const server = yield* serve(world);
    const sessionId = yield* opened(server);
    const execId = yield* begun(server, world, sessionId);
    world.language.interrupting = Effect.andThen(
      world.language.ends(sessionId, { kind: "stdout", text: "last" }),
      settled,
    );
    yield* server.interrupt(sessionId, ACTOR);
    expect(yield* server.exec(sessionId, execId)).toMatchObject({
      status: "interrupted",
      messages: [{ text: "last" }],
    });
    expect(kinds(world).filter((each) => each === "exec/finished")).toEqual([
      "exec/finished",
    ]);
  }),
);

live(
  "what an exec says as its interruption is kept leaves it ended",
  Effect.gen(function* () {
    const world = yield* makeWorld();
    const server = yield* serve(world);
    const sessionId = yield* opened(server);
    const execId = yield* begun(server, world, sessionId);
    world.language.interrupting = Effect.sync(() => {
      world.keeping = Effect.andThen(
        world.language.says(sessionId, { kind: "stdout", text: "late" }),
        settled,
      );
    });
    yield* server.interrupt(sessionId, ACTOR);
    world.keeping = Effect.void;
    yield* settled;
    expect((yield* server.exec(sessionId, execId)).status).toBe("interrupted");
    expect((yield* ran(server, world, sessionId)).status).toBe("ok");
  }),
);

live(
  "a runtime that ends as it is interrupted comes back, the exec it ran ended",
  Effect.gen(function* () {
    const world = yield* makeWorld();
    const server = yield* serve(world);
    const sessionId = yield* opened(server);
    const execId = yield* begun(server, world, sessionId);
    world.language.interrupting = Effect.andThen(
      world.language.dies(sessionId),
      settled,
    );
    yield* server.interrupt(sessionId, ACTOR);
    expect((yield* over(server, sessionId, execId)).status).toBe("error");
    expect((yield* ran(server, world, sessionId)).notice).toMatchObject({
      returnedFrom: "runtime_exit",
    });
  }),
);

live(
  "an interrupt that fails quarantines its session",
  Effect.gen(function* () {
    const world = yield* makeWorld();
    const server = yield* serve(world);
    const sessionId = yield* opened(server);
    const execId = yield* begun(server, world, sessionId);
    world.language.fails.interrupt = Option.some("no such process");
    expect(yield* refusal(server.interrupt(sessionId, ACTOR))).toBe(
      "no such process",
    );
    expect(yield* server.detail(sessionId)).toMatchObject({
      status: "quarantined",
      quarantineReason: "session interrupt failed: no such process",
    });
    expect((yield* server.exec(sessionId, execId)).status).toBe("interrupted");
    expect(world.language.last(sessionId).ended).toBe(true);
  }),
);

live(
  "a session whose runtime cannot be started again is quarantined for that",
  Effect.gen(function* () {
    const world = yield* makeWorld();
    world.language.interrupts = "recycle";
    const server = yield* serve(world);
    const sessionId = yield* opened(server);
    yield* begun(server, world, sessionId);
    world.language.fails.start = Option.some("no memory");
    expect(yield* refusal(server.interrupt(sessionId, ACTOR))).toBe(
      "no memory",
    );
    expect(yield* server.detail(sessionId)).toMatchObject({
      status: "quarantined",
      quarantineReason: "no memory",
    });
    expect(yield* refusal(server.submit(sessionId, ACTOR, "1"))).toBe(
      "no memory",
    );
  }),
);
