/** What a session runs, as it is told to those who control and observe it. */
import { expect, live } from "@bayma/testing";
import { Effect, Option } from "effect";

import {
  ACTOR,
  begun,
  commits,
  kinds,
  makeWorld,
  opened,
  over,
  ran,
  serve,
  settled,
} from "@bayma/sessions/testing";

live(
  "a session runs its execs one at a time, in the order they were submitted, and tells of each",
  Effect.gen(function* () {
    const world = yield* makeWorld();
    const server = yield* serve(world);
    const sessionId = yield* opened(server);
    expect(kinds(world)).toEqual(["session/started", "session/actorJoined"]);
    world.told.length = 0;

    const first = yield* begun(server, world, sessionId, "one");
    const { execId: second } = yield* server.submit(sessionId, ACTOR, "two");
    const { execId: third } = yield* server.submit(sessionId, ACTOR, "three");
    yield* settled;
    expect(world.language.last(sessionId).written).toEqual(["one"]);
    expect(yield* server.detail(sessionId)).toMatchObject({
      status: "live_busy",
      activeExecId: first,
      queuedExecIds: [second, third],
      latestExecId: third,
      execCount: 3,
    });

    yield* world.language.says(sessionId, { kind: "stdout", text: "a" });
    yield* world.language.ends(
      sessionId,
      { kind: "stderr", text: "b" },
      { kind: "result", text: "c" },
    );
    expect(yield* over(server, sessionId, first)).toMatchObject({
      status: "ok",
      code: "one",
      messages: [
        { seq: 1, kind: "stdout", text: "a" },
        { seq: 2, kind: "stderr", text: "b" },
        { seq: 3, kind: "result", text: "c" },
      ],
    });
    yield* world.language.written(sessionId, 2);
    yield* world.language.ends(sessionId, { kind: "error", text: "no" });
    expect(yield* over(server, sessionId, second)).toMatchObject({
      status: "error",
    });
    yield* world.language.written(sessionId, 3);
    yield* world.language.ends(sessionId);
    yield* over(server, sessionId, third);
    yield* settled;
    expect(world.language.last(sessionId).written).toEqual([
      "one",
      "two",
      "three",
    ]);
    expect(kinds(world)).toMatchInlineSnapshot(`
      [
        "exec/started",
        "session/statusChanged",
        "exec/ptyDelta",
        "exec/stdout",
        "exec/ptyDelta",
        "exec/stderr",
        "exec/result",
        "exec/finished",
        "session/statusChanged",
        "exec/started",
        "session/statusChanged",
        "exec/ptyDelta",
        "exec/error",
        "exec/finished",
        "session/statusChanged",
        "exec/started",
        "session/statusChanged",
        "exec/ptyDelta",
        "exec/finished",
        "session/statusChanged",
      ]
    `);
    expect(yield* server.detail(sessionId)).toMatchObject({
      status: "live_idle",
      queuedExecIds: [],
      execCount: 3,
    });
    const events = yield* server.events(0, sessionId);
    expect(events.map(({ event }) => event.type).slice(2)).toEqual([
      ...kinds(world),
    ]);
    expect(yield* server.events(events.at(-1)?.seq ?? 0, sessionId)).toEqual(
      events.slice(-1),
    );
    const [{ took } = { took: undefined }] = world.measured.flatMap((each) =>
      each["what"] === "exec" ? [{ took: each["bayma.exec.status"] }] : [],
    );
    expect(took).toBe("ok");
  }),
);

live(
  "what a runtime prints with no exec running is no exec's",
  Effect.gen(function* () {
    const world = yield* makeWorld();
    const server = yield* serve(world);
    const sessionId = yield* opened(server);
    yield* world.language.says(sessionId, { kind: "stdout", text: "early" });
    yield* settled;
    const exec = yield* ran(server, world, sessionId);
    yield* world.language.ends(sessionId, { kind: "stdout", text: "late" });
    yield* settled;
    expect(exec.messages).toEqual([]);
    expect(yield* server.execs(sessionId)).toEqual([exec]);
  }),
);

live(
  "an exec counts from its submission to its end, and a closed session's last tells since when none has",
  Effect.gen(function* () {
    const world = yield* makeWorld();
    const server = yield* serve(world);
    const since = (yield* server.activity).idleSinceMs ?? 0;
    const sessionId = yield* opened(server);
    const execId = yield* begun(server, world, sessionId);
    const { execId: queued } = yield* server.submit(sessionId, ACTOR, "next");
    expect(yield* server.activity).toMatchObject({
      execsRunning: 1,
      execsQueued: 1,
      running: [{ sessionId, execId }],
      idleSinceMs: null,
    });
    yield* world.language.ends(sessionId);
    yield* world.language.written(sessionId, 2);
    yield* world.language.dies(sessionId);
    const { finishedAtMs } = yield* over(server, sessionId, queued);
    yield* settled;
    const idle = { execsRunning: 0, execsQueued: 0, running: [] };
    expect(yield* server.activity).toMatchObject({
      ...idle,
      idleSinceMs: finishedAtMs,
    });
    yield* server.close(sessionId, ACTOR);
    expect(yield* server.activity).toMatchObject({
      ...idle,
      idleSinceMs: finishedAtMs,
    });
    expect(finishedAtMs).toBeGreaterThanOrEqual(since);
  }),
);

live(
  "an exec that commits a checkpoint has it kept, and one that says it left it as it was commits none",
  Effect.gen(function* () {
    const world = yield* makeWorld();
    const server = yield* serve(world, { checkpointReuse: true });
    const sessionId = yield* opened(server, {
      durabilityMode: "checkpointed",
    });
    yield* ran(server, world, sessionId, commits({ n: 1 }));
    const told = world.told.flatMap(({ event }) =>
      event.type === "session/checkpointCommitted" ? [event] : [],
    );
    expect(told).toMatchObject([{ sessionId, codecId: "json-v1" }]);
    expect(
      yield* ran(server, world, sessionId, {
        kind: "checkpoint-unchanged",
      }),
    ).toMatchObject({ status: "ok" });
    expect(
      kinds(world).filter((each) => each === "session/checkpointCommitted"),
    ).toHaveLength(1);
    expect(Option.isNone(world.fails.disk)).toBe(true);
  }),
);
