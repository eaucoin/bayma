/** What a save of the sandbox catches, and what its restore finds. */
import { expect, live, slow } from "@bayma/testing";
import { Effect, FileSystem, Option, Schema } from "effect";

import {
  ACTOR,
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
  "a save catches what runs, and nothing starts or ends until the server runs on",
  Effect.gen(function* () {
    const world = yield* makeWorld();
    const fs = yield* FileSystem.FileSystem;
    const server = yield* serve(world);
    const sessionId = yield* opened(server);
    const execId = yield* begun(server, world, sessionId);
    yield* server.sandbox.save;
    const caught = yield* server.saving;
    const running = [{ sessionId, execId }];
    expect(caught.running).toEqual(running);
    expect(
      yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Json))(
        yield* fs.readFileString(`${world.directory}/last-save.json`),
      ),
    ).toEqual({ schemaVersion: 1, ...caught });
    const { execId: queued } = yield* server.submit(sessionId, ACTOR, "2");
    yield* world.language.ends(sessionId, { kind: "stdout", text: "said" });
    yield* settled;
    expect(yield* server.activity).toMatchObject({ running, execsQueued: 1 });

    yield* server.sandbox.resume;
    expect((yield* over(server, sessionId, execId)).status).toBe("ok");
    yield* world.language.written(sessionId, 2);
    expect((yield* server.activity).running).toEqual([
      { sessionId, execId: queued },
    ]);
  }),
);

live(
  "an exec whose end waits for the server to run on, interrupted meanwhile, ends once, and the next is not ended for it",
  Effect.gen(function* () {
    const world = yield* makeWorld();
    const server = yield* serve(world);
    const sessionId = yield* opened(server);
    const held = yield* begun(server, world, sessionId);
    yield* server.sandbox.save;
    yield* world.language.ends(sessionId);
    yield* world.language.says(sessionId, { kind: "stdout", text: "late" });
    yield* settled;
    yield* server.interrupt(sessionId, ACTOR);
    const { execId: after } = yield* server.submit(sessionId, ACTOR, "2");
    yield* server.sandbox.resume;
    yield* world.language.written(sessionId, 2);
    yield* settled;
    const { running } = yield* server.activity;
    expect(running).toEqual([{ sessionId, execId: after }]);
    expect(yield* server.exec(sessionId, held)).toMatchObject({
      status: "interrupted",
      messages: [],
    });
    expect(kinds(world).filter((each) => each === "exec/finished")).toEqual([
      "exec/finished",
    ]);
  }),
);

live(
  "a restore is told to the exec that runs, or that waits, and else to the next, as the last was",
  Effect.gen(function* () {
    const world = yield* makeWorld();
    const server = yield* serve(world);
    const busy = yield* opened(server);
    const execId = yield* begun(server, world, busy);
    const idle = yield* opened(server);
    yield* server.restoredWithin(100, "node_drain");
    yield* server.restoredWithin(200);
    expect((yield* server.exec(busy, execId)).notice).toEqual({
      returnedFrom: "sandbox_snapshot",
      snapshotAtMs: 200,
    });
    expect((yield* ran(server, world, idle)).notice).toEqual({
      returnedFrom: "sandbox_snapshot",
      snapshotAtMs: 200,
    });
    expect((yield* ran(server, world, idle)).notice).toBeUndefined();
    yield* world.language.ends(busy, { kind: "stdout", text: "on" });
    expect((yield* over(server, busy, execId)).notice).toMatchObject({
      snapshotAtMs: 200,
    });
  }),
);

live(
  "a session that came back from its checkpoint is told that, whatever restores come after",
  Effect.gen(function* () {
    const world = yield* makeWorld();
    const server = yield* serve(world);
    const sessionId = yield* opened(server);
    yield* world.language.dies(sessionId);
    yield* world.language.startedTimes(2);
    yield* server.restoredWithin(100);
    expect((yield* ran(server, world, sessionId)).notice).toMatchObject({
      returnedFrom: "runtime_exit",
    });
  }),
);

live(
  "a save may be restored while the state directory is as it was, and no longer",
  Effect.gen(function* () {
    const world = yield* makeWorld();
    const fs = yield* FileSystem.FileSystem;
    const server = yield* serve(world);
    yield* server.saving;
    yield* server.assertRestorable;
    const later = yield* serve(world);
    expect(yield* refusal(server.assertRestorable)).toContain(
      "the state directory has moved on since this save",
    );
    yield* later.assertRestorable;
    yield* fs.writeFileString(`${world.directory}/generation.json`, "?");
    expect(yield* refusal(later.assertRestorable)).toContain(
      "the state generation cannot be read",
    );
  }),
);

live(
  "a server restored from a save its state directory moved on from starts nothing, and writes nothing there",
  Effect.gen(function* () {
    const world = yield* makeWorld();
    const fs = yield* FileSystem.FileSystem;
    const stale = yield* serve(world);
    const sessionId = yield* opened(stale, { durabilityMode: "checkpointed" });
    yield* ran(stale, world, sessionId, commits(1));
    yield* begun(stale, world, sessionId);
    const now = yield* serve(world);
    const files = Effect.forEach(
      [
        `sessions/${sessionId}.json`,
        `histories/${sessionId}.json`,
        "generation.json",
        "last-save.json",
      ],
      (file) => Effect.option(fs.readFileString(`${world.directory}/${file}`)),
    );
    const before = yield* files;
    const { length } = world.language.started;
    yield* world.language.ends(sessionId, commits(2));
    yield* settled;
    yield* refusal(opened(stale));
    yield* refusal(stale.saving);
    yield* Effect.ignore(stale.shutdown);
    expect(yield* files).toEqual(before);
    expect(world.language.started).toHaveLength(length);
    expect(yield* now.detail(sessionId)).toMatchObject({ status: "suspended" });
  }),
);

live(
  "whatever is told of a session is on the disk first, and what an exec says moves nothing",
  Effect.gen(function* () {
    const world = yield* makeWorld();
    const server = yield* serve(world);
    const sessionId = yield* opened(server, { durabilityMode: "checkpointed" });
    const execId = yield* begun(server, world, sessionId);
    const before = world.moves;
    yield* world.language.says(sessionId, { kind: "stdout", text: "a" });
    yield* settled;
    expect(world.moves).toBe(before);
    yield* world.language.ends(sessionId, commits(1));
    yield* over(server, sessionId, execId);
    yield* begun(server, world, sessionId);
    yield* server.interrupt(sessionId, ACTOR);
    yield* server.close(sessionId, ACTOR);
    // What one change tells is told at one generation, which no other's is.
    const at = new Map<number, Array<string>>();
    for (const { event, moves } of world.told) {
      at.set(moves, [...(at.get(moves) ?? []), event.type]);
    }
    expect([...at.values()]).toMatchInlineSnapshot(`
      [
        [
          "session/started",
          "session/actorJoined",
        ],
        [
          "exec/started",
          "session/statusChanged",
          "exec/ptyDelta",
          "exec/stdout",
          "exec/ptyDelta",
        ],
        [
          "session/checkpointCommitted",
          "exec/finished",
          "session/statusChanged",
        ],
        [
          "exec/started",
          "session/statusChanged",
        ],
        [
          "exec/finished",
          "session/statusChanged",
        ],
        [
          "session/closed",
        ],
      ]
    `);
  }),
);

live(
  "the runtimes that wait at their prompts collect their garbage before each save, where they can",
  Effect.gen(function* () {
    const world = yield* makeWorld();
    const collected: Array<string> = [];
    world.language.collects = Option.some(collected);
    const server = yield* serve(world);
    const idle = yield* opened(server);
    yield* begun(server, world, yield* opened(server));
    expect(yield* server.collectGarbage).toBe(1);
    expect(yield* server.collectGarbage).toBe(1);
    expect(collected).toEqual([idle, idle]);
    world.language.fails.collect = Option.some("it did not answer");
    expect(yield* server.collectGarbage).toBe(0);
    expect(said(world)).toEqual([
      "bayma: session sess_…'s bun runtime did not collect its garbage before the save: it did not answer",
    ]);
    world.language.collects = Option.none();
    yield* opened(server);
    world.language.fails.collect = Option.none();
    expect(yield* server.collectGarbage).toBe(1);
  }),
);

slow(
  "the file systems that sessions work in are synced, those that are gone left out",
  "all that waits to be written there is",
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const world = yield* makeWorld();
    const server = yield* serve(world);
    const cwd = yield* fs.makeTempDirectoryScoped();
    yield* opened(server, { cwd });
    yield* opened(server, { cwd: world.directory });
    yield* fs.remove(cwd, { recursive: true });
    yield* server.sync;
  }),
);
