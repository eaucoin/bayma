/** What doctor says of the runtimes it tries, and what it leaves behind. */
import { Cache } from "@bayma/languages";
import { Payload } from "@bayma/payload";
import { Cgroup } from "@bayma/process";
import { bun } from "@bayma/runtime-bun";
import { layer as sandboxLayer } from "@bayma/sandbox";
import { Clients } from "@bayma/sessions";
import { commits, type Language, makeLanguage } from "@bayma/sessions/testing";
import { Telemetry } from "@bayma/telemetry";
import { expect, slow } from "@bayma/testing";
import { Effect, FileSystem, Layer, Logger, Option } from "effect";
import { TestConsole } from "effect/testing";

import { doctor, type DoctorOptions, openEngine } from "../src/index.ts";

/** Doctor tries one language, whose runtime does as `language` says, in a directory of its own. */
const doctored = Effect.fnUntraced(function* (
  language: Language,
  options: Partial<DoctorOptions> = {},
) {
  const files = yield* FileSystem.FileSystem;
  yield* doctor({
    languages: [bun],
    cwd: yield* files.makeTempDirectoryScoped(),
    stateDir: Option.none(),
    format: "text",
    snapshotter: Option.none(),
    runtimes: new Map([["bun", language.runtime]]),
    ...options,
  });
});

/** One whose runtime answers each exec with `text`. */
const answering = Effect.fnUntraced(function* (text: string) {
  const language = yield* makeLanguage();
  language.answers = Option.some([{ kind: "result", text }, commits(null)]);
  return language;
});

const given = Layer.mergeAll(
  sandboxLayer,
  TestConsole.layer,
  Logger.layer([]),
  Layer.mock(Telemetry, { observe: () => Effect.void }),
  // What a language's own runtimes need, which these stand in for.
  Layer.mock(Cgroup, {}),
  Layer.mock(Payload, {
    directory: "",
    environment: {},
    digest: () => Option.none(),
  }),
  Layer.succeed(Cache, { directory: "" }),
);

slow(
  "doctor says which runtimes answer as they should, and that process snapshots need not work",
  "sessions are kept on a disk",
  Effect.gen(function* () {
    yield* doctored(yield* answering("42"));
    yield* doctored(yield* answering("42"), { format: "json" });
    expect(yield* TestConsole.logLines).toMatchInlineSnapshot(`
      [
        
      "ok: Bayma passed for bun
      warning: process snapshots do not work here, so sessions outlive the server through their checkpoints alone: criu and bayma-advance-pids are not both on PATH, as bayma's image puts them"
      ,
        "{"schemaVersion":1,"status":"passed","runtimes":["bun"],"processSnapshots":{"available":false,"reason":"criu and bayma-advance-pids are not both on PATH, as bayma's image puts them"}}",
      ]
    `);
  }).pipe(Effect.provide(given)),
);

slow(
  "a runtime that answers otherwise fails doctor, and so does one that does not stop",
  "sessions are kept on a disk",
  Effect.gen(function* () {
    const wrong = yield* Effect.flip(doctored(yield* answering("41")));
    expect(wrong.message).toMatchInlineSnapshot(
      `"doctor exec completed without the exact expected result"`,
    );

    const unending = yield* answering("42");
    unending.fails.terminate = Option.some("it does not stop");
    const unclean = yield* Effect.flip(doctored(unending));
    expect(unclean.message).toStartWith("doctor cleanup failed: ");
    expect(unclean.message).toContain("it does not stop");
  }).pipe(Effect.provide(given)),
);

slow(
  "doctor closes only the session it made in a state directory it is given",
  "sessions are kept on a disk",
  Effect.gen(function* () {
    const files = yield* FileSystem.FileSystem;
    const stateDir = yield* files.makeTempDirectoryScoped();
    const language = yield* answering("42");
    const opened = openEngine({
      stateDir,
      settings: {
        maxSessions: 4,
        warnUsagePercent: 75,
        cols: 80,
        rows: 24,
        memoryBudget: {},
        checkpointReuse: false,
      },
      languages: [bun],
      clients: Clients.defaultValue(),
      snapshotter: Option.none(),
      runtimes: new Map([["bun", language.runtime]]),
    });
    const before = yield* opened;
    const { sessionId } = yield* before.sessions.create({
      actorId: "actor_1",
      title: "kept",
      cwd: "/",
      role: "controller",
      runtimeId: "bun",
      durabilityMode: "checkpointed",
    });
    yield* before.shutdown;

    yield* doctored(language, { stateDir: Option.some(stateDir) });

    const after = yield* opened;
    expect(
      (yield* after.sessions.list).map((session) => session.sessionId),
    ).toEqual([sessionId]);
    yield* after.shutdown;
  }).pipe(Effect.provide(given)),
);
