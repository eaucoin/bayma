/** The install a server runs beside its clients, in a process of its own. */
import { Cgroup, type MemoryKill } from "@bayma/process";
import { Sandbox, layer as sandboxLayer } from "@bayma/sandbox";
import { expect, live } from "@bayma/testing";
import { Effect, FileSystem, Option, type Scope } from "effect";
import { type PlatformError } from "effect/PlatformError";
import { type ChildProcessSpawner } from "effect/process";
import { TestClock, TestConsole } from "effect/testing";

import { installInBackground } from "../src/index.ts";
import { telling, told } from "./support.ts";

/**
 * A server that runs beside the install that is `script`, run by a shell which finds a directory of
 * its own as $DIR, in a cgroup that counts `kill` as the install's, where there is one.
 */
const serving = Effect.fnUntraced(function* (
  script: string,
  kill: Option.Option<MemoryKill> = Option.none(),
) {
  const fs = yield* FileSystem.FileSystem;
  const directory = yield* fs.makeTempDirectoryScoped();
  const install = yield* installInBackground(
    { file: "/bin/sh", args: ["-c", script] },
    { DIR: directory, PATH: "/usr/bin:/bin" },
  ).pipe(
    Effect.provideService(Cgroup, {
      watchKills: Effect.succeed(Effect.succeed(kill)),
      freed: Effect.void,
    }),
  );
  const written = (name: string): Effect.Effect<void, PlatformError> =>
    Effect.flatMap(fs.exists(`${directory}/${name}`), (isThere) =>
      isThere
        ? Effect.void
        : Effect.andThen(
            TestClock.withLive(Effect.sleep("1 milli")),
            written(name),
          ),
    );
  return {
    install,
    write: (name: string) => fs.writeFileString(`${directory}/${name}`, ""),
    /** Waits until the script has written the file `name`. */
    written,
  };
});

/** A test of an install of a server's, whose clock is turned by hand. */
const beside = (
  name: string,
  body: Effect.Effect<
    void,
    PlatformError,
    | ChildProcessSpawner.ChildProcessSpawner
    | FileSystem.FileSystem
    | Sandbox
    | Scope.Scope
  >,
) => {
  live(
    name,
    Effect.provide(body, [TestClock.layer(), TestConsole.layer, sandboxLayer]),
  );
};

beside(
  "an install that ends well says nothing of its own, and one that fails is said and left",
  Effect.gen(function* () {
    const well = yield* serving("touch $DIR/done");
    yield* well.written("done");
    yield* serving("exit 3");
    yield* telling("bayma: installing");
    expect(yield* told).toEqual([
      "bayma: installing the toolbelt failed: its process exited with code 3",
    ]);
  }),
);

beside(
  "an install is its server's own telemetry, and the first the kernel kills",
  Effect.gen(function* () {
    const { written } = yield* serving(
      '[ "$OTEL_SDK_DISABLED $(cat /proc/self/oom_score_adj)" = "true 1000" ] && touch $DIR/done',
    );
    yield* written("done");
  }),
);

for (const [kill, how] of [
  [Option.none(), "was killed (SIGKILL)"],
  [
    Option.some({ limit: Option.some("768Mi") }),
    "ran out of its memory (768Mi) and was killed by the kernel",
  ],
] as const) {
  beside(
    `an install that ${how} runs again a minute later`,
    Effect.gen(function* () {
      const { written } = yield* serving(
        "[ -e $DIR/killed ] && touch $DIR/done && exit; touch $DIR/killed; kill -9 $$",
        kill,
      );
      yield* telling("bayma: the toolbelt's install");
      yield* TestClock.adjust("60 seconds");
      yield* written("done");
      expect(yield* told).toEqual([
        `bayma: the toolbelt's install ${how}: it is installed again in 60 s`,
        "bayma: installing the toolbelt again",
      ]);
    }),
  );
}

beside(
  "a server that stops waits for the install to remove what it assembled",
  Effect.gen(function* () {
    const { install, written } = yield* serving(
      "trap 'touch $DIR/removed; exit 1' TERM; touch $DIR/started; sleep 60 & wait",
    );
    yield* written("started");
    yield* install.stop;
    yield* written("removed");
    expect(yield* told).toEqual([
      "bayma: stopped installing the toolbelt, which the next start installs",
    ]);
  }),
);

beside(
  "a save ends the install, which runs again once the server does",
  Effect.gen(function* () {
    const sandbox = yield* Sandbox;
    const { write, written } = yield* serving(
      "[ -e $DIR/saved ] && touch $DIR/done && exit; touch $DIR/started; exec sleep 60",
    );
    yield* written("started");
    yield* sandbox.save;
    yield* sandbox.filesClosed;
    expect(yield* told).toEqual([]);
    yield* write("saved");
    yield* sandbox.resume;
    yield* written("done");
    expect(yield* told).toEqual([
      "bayma: installing the toolbelt again, as the sandbox was saved while it installed",
    ]);
  }),
);
