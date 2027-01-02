/** What a server leaves of its sessions, and what the next makes of it. */
import { expect, live } from "@bayma/testing";
import { Effect, FileSystem, Option } from "effect";

import {
  ACTOR,
  becomes,
  begun,
  commits,
  makeLanguage,
  makeWorld,
  opened,
  over,
  ran,
  refusal,
  said,
  serve,
  settled,
  type Server,
  type World,
} from "@bayma/sessions/testing";

const KEPT = { durabilityMode: "checkpointed" } as const;

/** Has a server in `world` leave a session that committed a checkpoint, for the next. */
const leftBy = Effect.fnUntraced(function* (world: World) {
  const server = yield* serve(world);
  const sessionId = yield* opened(server, KEPT);
  yield* ran(server, world, sessionId, commits(1));
  yield* server.shutdown;
  yield* server.killed;
  return sessionId;
});

/** What the next exec of a session left by another server, which `ACTOR` takes, is told. */
const toldNext = Effect.fnUntraced(function* (
  server: Server,
  world: World,
  sessionId: string,
) {
  yield* server.attach(sessionId, ACTOR, "controller");
  const { execId } = yield* server.submit(sessionId, ACTOR, "next");
  yield* world.language.written(sessionId, 1);
  yield* world.language.ends(sessionId, commits(2));
  return (yield* over(server, sessionId, execId)).notice;
});

live(
  "an idle session that keeps its checkpoint comes back whole, as its next exec is told, and only it",
  Effect.gen(function* () {
    const world = yield* makeWorld();
    const fs = yield* FileSystem.FileSystem;
    const sessionId = yield* leftBy(world);
    const snapshot = `${world.directory}/snapshots/${sessionId}`;
    expect(yield* fs.exists(snapshot)).toBe(true);
    const server = yield* serve(world);
    expect(yield* server.list).toMatchObject([
      { sessionId, status: "suspended", historyLength: 1 },
    ]);
    expect(world.language.started).toHaveLength(1);
    expect(yield* toldNext(server, world, sessionId)).toEqual({
      returnedFrom: "process_snapshot",
    });
    expect(world.language.last(sessionId)).toMatchObject({
      restored: true,
      written: ["next"],
    });
    expect(yield* fs.exists(snapshot)).toBe(false);
    expect(
      (yield* ran(server, world, sessionId, commits(3))).notice,
    ).toBeUndefined();
    expect(world.said).toEqual([]);
  }),
);

live(
  "one that runs an exec is stopped, its exec interrupted, and one that keeps no checkpoint goes",
  Effect.gen(function* () {
    const world = yield* makeWorld();
    const server = yield* serve(world);
    const busy = yield* opened(server, KEPT);
    const execId = yield* begun(server, world, busy);
    const gone = yield* opened(server);
    yield* server.shutdown;
    yield* server.shutdown;
    expect(yield* refusal(opened(server))).toBe(
      "session manager is shutting down",
    );
    expect(world.language.started.every(({ ended }) => ended)).toBe(true);
    yield* server.killed;
    const next = yield* serve(world);
    expect((yield* next.list).map(({ sessionId }) => sessionId)).toEqual([
      busy,
    ]);
    expect(yield* next.exec(busy, execId)).toMatchObject({
      status: "interrupted",
      interruptionReason: "server_restart",
    });
    // It never committed one, and so comes back as it began.
    expect(yield* toldNext(next, world, busy)).toEqual({
      returnedFrom: "checkpoint",
    });
    expect(yield* refusal(next.detail(gone))).toBe(`unknown session ${gone}`);
  }),
);

live(
  "a server that was killed leaves its execs to be found interrupted, and what it kept of ephemeral sessions goes",
  Effect.gen(function* () {
    const world = yield* makeWorld();
    const fs = yield* FileSystem.FileSystem;
    const server = yield* serve(world);
    const sessionId = yield* opened(server, KEPT);
    yield* ran(server, world, sessionId, commits(1));
    const execId = yield* begun(server, world, sessionId);
    yield* world.language.says(sessionId, { kind: "stdout", text: "some" });
    yield* opened(server);
    yield* fs.makeDirectory(`${world.directory}/scratch/sess_stray`);
    yield* fs.makeDirectory(`${world.directory}/snapshots/${sessionId}`, {
      recursive: true,
    });
    yield* fs.writeFileString(
      `${world.directory}/scratch/${sessionId}/left`,
      "",
    );
    yield* server.killed;
    const next = yield* serve(world);
    const exec = yield* next.exec(sessionId, execId);
    expect(exec).toMatchObject({
      status: "interrupted",
      interruptionReason: "server_restart",
    });
    expect(yield* fs.readDirectory(`${world.directory}/scratch`)).toEqual([
      sessionId,
    ]);
    expect(
      yield* fs.readDirectory(`${world.directory}/scratch/${sessionId}`),
    ).toEqual([]);
    expect(yield* fs.readDirectory(`${world.directory}/snapshots`)).toEqual([]);
    yield* next.killed;
    // Ended once, whoever reads it again.
    const last = yield* serve(world);
    expect(yield* last.exec(sessionId, execId)).toEqual(exec);
    expect(yield* toldNext(last, world, sessionId)).toEqual({
      returnedFrom: "checkpoint",
    });
  }),
);

live(
  "one that cannot be dumped comes back from its checkpoint, said why",
  Effect.gen(function* () {
    const world = yield* makeWorld();
    world.language.fails.snapshot = Option.some("a socket is open");
    const sessionId = yield* leftBy(world);
    expect(said(world)).toEqual([
      "bayma: session sess_… will come back from its checkpoint, not a process snapshot: a socket is open",
    ]);
    world.said.length = 0;
    expect(yield* toldNext(yield* serve(world), world, sessionId)).toEqual({
      returnedFrom: "checkpoint",
    });
    expect(world.said).toEqual([]);
  }),
);

live(
  "where none can be dumped, that is said once",
  Effect.gen(function* () {
    const world = yield* makeWorld();
    world.language.unsnapshottable = Option.some({
      told: Option.some("CRIU could not start"),
    });
    const server = yield* serve(world);
    yield* opened(server, KEPT);
    yield* opened(server, KEPT);
    yield* server.shutdown;
    expect(world.said).toEqual([
      "bayma: sessions will come back from their checkpoints, as no process snapshot can be taken here: CRIU could not start",
    ]);
    expect(yield* server.list).toMatchObject([
      { status: "suspended" },
      { status: "suspended" },
    ]);
  }),
);

for (const [what, fail] of [
  [
    "does not restore",
    ({ language }: World) => {
      language.fails.restore = Option.some("wrong");
    },
  ],
  [
    "restores and answers wrongly",
    ({ language }: World) => {
      language.probe = Option.some("wrong");
    },
  ],
] as const) {
  live(
    `one whose snapshot ${what} comes back from its checkpoint, said why`,
    Effect.gen(function* () {
      const world = yield* makeWorld();
      const sessionId = yield* leftBy(world);
      fail(world);
      const server = yield* serve(world);
      expect(yield* toldNext(server, world, sessionId)).toEqual({
        returnedFrom: "checkpoint",
      });
      expect(world.language.last(sessionId).restored).toBe(false);
      expect(said(world)).toEqual([
        "bayma: session sess_…'s process snapshot did not restore: wrong",
      ]);
      expect(world.measured).toContainEqual({
        what: "restore",
        outcome: "failed",
      });
    }),
  );
}

live(
  "one that comes back from neither is quarantined with both reasons",
  Effect.gen(function* () {
    const world = yield* makeWorld();
    const fs = yield* FileSystem.FileSystem;
    const sessionId = yield* leftBy(world);
    yield* fs.writeFileString(
      `${world.directory}/checkpoints/${sessionId}/manifest.json`,
      "{",
    );
    world.language.fails.restore = Option.some("no such PID");
    const server = yield* serve(world);
    expect(yield* server.detail(sessionId)).toMatchObject({
      status: "suspended",
    });
    yield* server.attach(sessionId, ACTOR, "controller");
    const reason = yield* refusal(server.submit(sessionId, ACTOR, "1"));
    expect(reason).toStartWith(
      "the session came back from neither its process snapshot (no such PID) nor its checkpoint (",
    );
    expect(yield* server.detail(sessionId)).toMatchObject({
      status: "quarantined",
      quarantineReason: reason,
    });
  }),
);

live(
  "a snapshot that cannot be restored here goes as the server starts, said why",
  Effect.gen(function* () {
    const world = yield* makeWorld();
    const fs = yield* FileSystem.FileSystem;
    const dumped = (sessionId: string) =>
      fs.exists(`${world.directory}/snapshots/${sessionId}`);
    const first = yield* leftBy(world);
    world.language.unrestorable = Option.some({
      reason: "the machine has restarted",
      elsewhere: false,
    });
    const server = yield* serve(world);
    expect(yield* dumped(first)).toBe(false);
    expect(said(world)).toEqual([
      "bayma: session sess_…'s process snapshot cannot be restored: the machine has restarted",
    ]);
    expect(world.advanced).toEqual([]);
    expect((yield* server.detail(first)).status).toBe("suspended");
  }),
);

live(
  "a snapshot another bayma can restore is kept for it until its session runs, which is told why it lost its live state",
  Effect.gen(function* () {
    const world = yield* makeWorld();
    const fs = yield* FileSystem.FileSystem;
    const dumped = (sessionId: string) =>
      fs.exists(`${world.directory}/snapshots/${sessionId}`);
    const second = yield* leftBy(world);
    world.language.unrestorable = Option.some({
      reason: "it was taken by bayma 0.0.1",
      elsewhere: true,
    });
    const other = yield* serve(world);
    expect(yield* dumped(second)).toBe(true);
    expect(yield* toldNext(other, world, second)).toEqual({
      returnedFrom: "checkpoint",
      unrestorable: "it was taken by bayma 0.0.1",
    });
    expect(yield* dumped(second)).toBe(false);
  }),
);

live(
  "the PID counter moves past the snapshots it is near before anything starts, and those far ahead are left, said so",
  Effect.gen(function* () {
    const world = yield* makeWorld();
    const sessionId = yield* leftBy(world);
    const near = world.language.last(sessionId).pid + 42;
    world.pids = Option.none();
    yield* (yield* serve(world)).killed;
    expect(said(world)).toEqual([
      "bayma: process snapshots may not restore: this PID namespace's PID counter cannot be read, so it is moved past none of their PIDs",
    ]);
    world.said.length = 0;
    world.pids = Option.some({ last: 10, max: 4_194_304 });
    yield* (yield* serve(world)).killed;
    expect(world.advanced).toEqual([{ past: near, wrapping: false }]);
    expect(world.said).toEqual([]);
    world.pids = Option.some({ last: 2_000_000, max: 4_194_304 });
    yield* (yield* serve(world)).killed;
    expect(world.advanced).toHaveLength(1);
    expect(said(world)).toMatchInlineSnapshot(`
      [
        "bayma: 1 process snapshot(s) lie further ahead of the PID counter than a start moves it, 100000 PIDs, the nearest 2195046 PIDs ahead: each restores while its PIDs stay free, and else from its checkpoint",
      ]
    `);
  }),
);

live(
  "a session whose checkpoint another runtime, or none here, restores is quarantined as it is found, before anything starts",
  Effect.gen(function* () {
    const world = yield* makeWorld();
    world.language.unsnapshottable = Option.some({ told: Option.none() });
    const sessionId = yield* leftBy(world);
    const reasons: Array<string | undefined> = [];
    for (const language of [
      yield* makeLanguage("bun", { checkpointCodecs: [] }),
      yield* makeLanguage("python"),
    ]) {
      const elsewhere = { ...world, language, languages: [language] };
      const server = yield* serve(elsewhere);
      const { status, quarantineReason } = yield* server.detail(sessionId);
      expect(status).toBe("quarantined");
      expect(language.started).toEqual([]);
      reasons.push(quarantineReason);
      yield* server.killed;
      // What it was before is what the one that can restore it finds.
    }
    expect(reasons).toMatchInlineSnapshot(`
      [
        "checkpoint codec json-v1@1/json-inline is incompatible with bun",
        "checkpoint codec json-v1@1/json-inline is incompatible with bun",
      ]
    `);
  }),
);

for (const [what, file] of [
  ["catalog entry", (sessionId: string) => `sessions/${sessionId}.json`],
  ["catalog entry of no session's name", () => "sessions/not a session.json"],
  ["history", (sessionId: string) => `histories/${sessionId}.json`],
] as const) {
  live(
    `a ${what} that cannot be read quarantines its session, is not written over, and goes as that is closed`,
    Effect.gen(function* () {
      const world = yield* makeWorld();
      const fs = yield* FileSystem.FileSystem;
      const left = yield* leftBy(world);
      const path = `${world.directory}/${file(left)}`;
      yield* fs.writeFileString(path, "{");
      const server = yield* serve(world);
      const unread = (yield* server.list).flatMap(({ status, sessionId }) =>
        status === "quarantined" ? [sessionId] : [],
      );
      expect(unread).toHaveLength(1);
      expect(yield* fs.readFileString(path)).toBe("{");
      for (const sessionId of unread) {
        yield* server.attach(sessionId, ACTOR, "controller");
        expect(yield* refusal(server.submit(sessionId, ACTOR, "1"))).toContain(
          " is unreadable: ",
        );
        yield* server.close(sessionId, ACTOR);
      }
      expect(yield* fs.exists(path)).toBe(false);
    }),
  );
}

live(
  "a session whose checkpoint cannot be read does not come back, though its process snapshot restores",
  Effect.gen(function* () {
    const world = yield* makeWorld();
    const fs = yield* FileSystem.FileSystem;
    const sessionId = yield* leftBy(world);
    yield* fs.writeFileString(
      `${world.directory}/checkpoints/${sessionId}/manifest.json`,
      "{",
    );
    const server = yield* serve(world);
    yield* server.attach(sessionId, ACTOR, "controller");
    expect(yield* refusal(server.submit(sessionId, ACTOR, "1"))).toContain(
      "checkpoint is unreadable",
    );
    const { status, quarantineReason } = yield* server.detail(sessionId);
    expect(status).toBe("quarantined");
    expect(quarantineReason).toContain(
      "came back from neither its process snapshot (checkpoint is unreadable: ",
    );
  }),
);

live(
  "a session whose checkpoint is not as it was committed says so as the server stops, and to the next",
  Effect.gen(function* () {
    const world = yield* makeWorld();
    const fs = yield* FileSystem.FileSystem;
    world.language.unsnapshottable = Option.some({ told: Option.none() });
    const server = yield* serve(world);
    const sessionId = yield* opened(server, KEPT);
    yield* ran(server, world, sessionId, commits(1));
    yield* fs.remove(`${world.directory}/checkpoints/${sessionId}`, {
      recursive: true,
    });
    yield* server.shutdown;
    const lost = {
      status: "quarantined",
      quarantineReason: "checkpoint is missing",
    };
    expect(yield* server.detail(sessionId)).toMatchObject(lost);
    yield* server.killed;
    expect(yield* (yield* serve(world)).detail(sessionId)).toMatchObject(lost);
  }),
);

live(
  "a runtime that does not stop keeps no other session from being left as it should, and is said last",
  Effect.gen(function* () {
    const world = yield* makeWorld();
    const server = yield* serve(world);
    world.language.unsnapshottable = Option.some({ told: Option.none() });
    yield* opened(server, KEPT);
    yield* opened(server, KEPT);
    world.language.fails.terminate = Option.some("it did not exit");
    expect(yield* refusal(server.shutdown)).toContain("it did not exit");
    expect(yield* server.list).toMatchObject([
      { status: "suspended" },
      { status: "suspended" },
    ]);
  }),
);

live(
  "a session is let back in only where there is room for it, and once, whoever asks",
  Effect.gen(function* () {
    const world = yield* makeWorld();
    const sessionId = yield* leftBy(world);
    const server = yield* serve(world, { maxSessions: 1 });
    yield* server.attach(sessionId, ACTOR, "controller");
    const other = yield* opened(server);
    expect(yield* refusal(server.submit(sessionId, ACTOR, "1"))).toBe(
      "session capacity exhausted",
    );
    expect((yield* server.detail(sessionId)).status).toBe("suspended");
    yield* server.close(other, ACTOR);
    yield* Effect.all(
      [
        server.submit(sessionId, ACTOR, "1"),
        server.submit(sessionId, ACTOR, "2"),
      ],
      { concurrency: "unbounded" },
    );
    expect(
      world.language.started.filter((each) => each.sessionId === sessionId),
    ).toHaveLength(2);
    yield* becomes(server, sessionId, "live_busy");
    yield* settled;
  }),
);
