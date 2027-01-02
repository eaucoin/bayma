/** What fails of a session quarantines it, and nothing else. */
import { expect, live } from "@bayma/testing";
import { Effect, FileSystem, Option } from "effect";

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
  refusal,
  said,
  serve,
  settled,
} from "@bayma/sessions/testing";

live(
  "a runtime that cannot be written an exec is not given another: the session is quarantined",
  Effect.gen(function* () {
    const world = yield* makeWorld();
    const server = yield* serve(world);
    const sessionId = yield* opened(server);
    world.language.fails.write = Option.some("broken pipe");
    const { execId } = yield* server.submit(sessionId, ACTOR, "1");
    expect(yield* over(server, sessionId, execId)).toMatchObject({
      status: "error",
      messages: [{ kind: "error", text: "broken pipe" }],
    });
    expect(yield* becomes(server, sessionId, "quarantined")).toMatchObject({
      status: "quarantined",
      quarantineReason: "exec startup failed: broken pipe",
    });
    yield* world.language.ended(sessionId);
    expect(yield* refusal(server.submit(sessionId, ACTOR, "2"))).toBe(
      "exec startup failed: broken pipe",
    );
    yield* server.close(sessionId, ACTOR);
    expect(yield* server.list).toEqual([]);
  }),
);

live(
  "an exec that commits no checkpoint, two, or another runtime's ends in error, and quarantines its session",
  Effect.gen(function* () {
    const world = yield* makeWorld();
    const server = yield* serve(world);
    const reasons: Array<string | undefined> = [];
    for (const envelopes of [
      [],
      [commits(1), commits(2)],
      [commits(1, "python")],
      [{ kind: "checkpoint-unchanged" }],
      [{ kind: "checkpoint", text: "{" }],
    ] as const) {
      const sessionId = yield* opened(server, {
        durabilityMode: "checkpointed",
      });
      world.told.length = 0;
      const { execId } = yield* ran(server, world, sessionId, ...envelopes);
      const exec = yield* server.exec(sessionId, execId);
      const { status, quarantineReason } = yield* becomes(
        server,
        sessionId,
        "quarantined",
      );
      yield* world.language.ended(sessionId);
      expect([exec.status, status]).toEqual(["error", "quarantined"]);
      expect(kinds(world)).toContain("session/checkpointFailed");
      reasons.push(quarantineReason);
    }
    expect(reasons).toMatchInlineSnapshot(`
      [
        "runtime bun completed a checkpointed exec without emitting a checkpoint outcome; exactly one valid commit or error preservation is required",
        "runtime bun emitted conflicting checkpoint outcomes for one exec",
        "runtime bun emitted a python checkpoint",
        "runtime bun said an exec left the session's checkpoint unchanged, where it was told of none to keep",
        "runtime bun completed a checkpointed exec without emitting a checkpoint outcome; exactly one valid commit or error preservation is required",
      ]
    `);
  }),
);

live(
  "an exec that fails may leave its session's checkpoint as it was, and one that does not may not",
  Effect.gen(function* () {
    const world = yield* makeWorld();
    const server = yield* serve(world);
    const sessionId = yield* opened(server, { durabilityMode: "checkpointed" });
    expect(
      yield* ran(
        server,
        world,
        sessionId,
        { kind: "error", text: "thrown" },
        { kind: "checkpoint-preserved" },
      ),
    ).toMatchObject({ status: "error" });
    expect((yield* server.detail(sessionId)).status).toBe("live_idle");
    yield* ran(server, world, sessionId, { kind: "checkpoint-preserved" });
    expect(yield* becomes(server, sessionId, "quarantined")).toMatchObject({
      status: "quarantined",
    });
  }),
);

live(
  "a session whose checkpoint was changed beneath it runs no more on it",
  Effect.gen(function* () {
    const world = yield* makeWorld();
    const fs = yield* FileSystem.FileSystem;
    const server = yield* serve(world);
    const sessionId = yield* opened(server, { durabilityMode: "checkpointed" });
    yield* ran(server, world, sessionId, commits(1));
    yield* fs.writeFileString(
      `${world.directory}/checkpoints/${sessionId}/manifest.json`,
      "{",
    );
    const { execId } = yield* server.submit(sessionId, ACTOR, "2");
    expect((yield* over(server, sessionId, execId)).status).toBe("error");
    yield* becomes(server, sessionId, "quarantined");
    expect(world.language.last(sessionId).written).toHaveLength(1);
  }),
);

live(
  "a session whose submission, or whose exec's end, cannot be kept is quarantined, and the exec ends for whoever waits on it",
  Effect.gen(function* () {
    const world = yield* makeWorld();
    const server = yield* serve(world);
    const sessionId = yield* opened(server);
    world.fails.disk = Option.some("disk full");
    expect(yield* refusal(server.submit(sessionId, ACTOR, "1"))).toBe(
      "the state generation could not be moved on: disk full",
    );
    expect(yield* server.detail(sessionId)).toMatchObject({
      status: "quarantined",
      execCount: 0,
    });
    expect(kinds(world)).not.toContain("session/quarantined");

    world.fails.disk = Option.none();
    const other = yield* opened(server);
    const execId = yield* begun(server, world, other);
    world.fails.disk = Option.some("disk full");
    yield* world.language.ends(other);
    expect(yield* over(server, other, execId)).toMatchObject({
      status: "error",
    });
    expect((yield* becomes(server, other, "quarantined")).quarantineReason)
      .toMatchInlineSnapshot(`
      "runtime output processing failed: the state generation could not be moved on: disk full
      quarantine persistence failed: the state generation could not be moved on: disk full"
    `);
    expect(kinds(world)).not.toContain("exec/finished");
    expect(said(world)).toMatchInlineSnapshot(`
      [
        "bayma: session sess_… is quarantined untold: the state generation could not be moved on: disk full",
        "bayma: session sess_… is quarantined untold: the state generation could not be moved on: disk full",
      ]
    `);

    world.fails.disk = Option.none();
    const third = yield* opened(server);
    const interrupted = yield* begun(server, world, third);
    world.fails.disk = Option.some("disk full");
    expect(yield* refusal(server.interrupt(third, ACTOR))).toContain(
      "disk full",
    );
    expect((yield* over(server, third, interrupted)).status).toBe(
      "interrupted",
    );
    expect((yield* server.detail(third)).status).toBe("quarantined");
  }),
);

live(
  "a checkpoint that was committed is never said not to have been, whatever its session's entry came to",
  Effect.gen(function* () {
    const world = yield* makeWorld();
    const server = yield* serve(world);
    const sessionId = yield* opened(server, { durabilityMode: "checkpointed" });
    const execId = yield* begun(server, world, sessionId);
    world.fails.catalogWrite = Option.some("disk full");
    yield* world.language.ends(sessionId, commits(1));
    expect((yield* over(server, sessionId, execId)).status).toBe("error");
    yield* becomes(server, sessionId, "quarantined");
    expect(kinds(world)).toContain("session/checkpointCommitted");
    expect(kinds(world)).not.toContain("session/checkpointFailed");
    expect((yield* server.detail(sessionId)).quarantineReason).toContain(
      "committed, but its session metadata could not be persisted",
    );
  }),
);

live(
  "a session that could not be started is gone, unless it is one that is kept to be looked at",
  Effect.gen(function* () {
    const world = yield* makeWorld();
    const fs = yield* FileSystem.FileSystem;
    const server = yield* serve(world);
    world.language.fails.start = Option.some("no such command");
    expect(yield* refusal(opened(server))).toBe("no such command");
    expect(yield* server.list).toEqual([]);
    expect(yield* fs.readDirectory(`${world.directory}/sessions`)).toEqual([]);
    yield* refusal(opened(server, { durabilityMode: "checkpointed" }));
    expect(yield* server.list).toMatchObject([
      { status: "quarantined", quarantineReason: "no such command" },
    ]);

    world.language.fails.start = Option.none();
    world.fails.catalogWrite = Option.some("disk full");
    expect(yield* refusal(opened(server))).toContain("disk full");
    expect(world.language.started).toMatchObject([{ ended: true }]);
    expect(yield* server.list).toHaveLength(1);
  }),
);

live(
  "a session that cannot be removed is closed, and may only be closed again",
  Effect.gen(function* () {
    const world = yield* makeWorld();
    const server = yield* serve(world);
    const sessionId = yield* opened(server);
    yield* ran(server, world, sessionId);
    world.fails.catalogRemove = Option.some("read-only");
    expect(yield* refusal(server.close(sessionId, ACTOR))).toContain(
      `failed to remove persisted session ${sessionId}: `,
    );
    expect((yield* server.detail(sessionId)).status).toBe("closed");
    expect(yield* refusal(server.submit(sessionId, ACTOR, "1"))).toBe(
      `session ${sessionId} is closed`,
    );
    yield* server.killed;

    const next = yield* serve(world);
    expect(yield* next.list).toEqual([]);
    expect(world.said.at(-1)).toContain("which the next start removes");
    yield* next.killed;
    world.fails.catalogRemove = Option.none();
    expect(yield* (yield* serve(world)).list).toEqual([]);
  }),
);

live(
  "what is asked behind a close is refused, and brings nothing back",
  Effect.gen(function* () {
    const world = yield* makeWorld();
    const server = yield* serve(world);
    const sessionId = yield* opened(server);
    const [closed, submitted] = yield* Effect.all(
      [
        server.close(sessionId, ACTOR),
        refusal(server.submit(sessionId, ACTOR, "1")),
      ],
      { concurrency: "unbounded" },
    );
    expect(closed.status).toBe("closed");
    expect(submitted).toBe(`unknown session ${sessionId}`);
    expect(yield* server.list).toEqual([]);
    expect(kinds(world).slice(-1)).toEqual(["session/closed"]);
  }),
);

live(
  "a runtime that does not end as its session is quarantined is said so with the reason",
  Effect.gen(function* () {
    const world = yield* makeWorld();
    const server = yield* serve(world);
    const sessionId = yield* opened(server);
    world.language.fails.write = Option.some("broken pipe");
    world.language.fails.terminate = Option.some("it did not exit");
    yield* server.submit(sessionId, ACTOR, "1");
    yield* becomes(server, sessionId, "quarantined");
    yield* settled;
    expect((yield* server.detail(sessionId)).quarantineReason).toBe(
      `exec startup failed: broken pipe\nruntime termination failed: failed to stop runtime for ${sessionId}: it did not exit`,
    );
  }),
);
