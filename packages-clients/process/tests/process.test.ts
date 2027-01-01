/** What is told of a container's memory and processes, from files as the kernel writes them. */
import { expect, live, test } from "@bayma/testing";
import {
  Deferred,
  Effect,
  Fiber,
  FileSystem,
  Layer,
  Option,
  Path,
} from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { TestClock } from "effect/testing";

import {
  asQuantity,
  Cgroup,
  killedFirst,
  killIfStill,
  layer,
  processesMapping,
  procHidepid,
  ranOutOf,
} from "../src/index.ts";

/** A cgroup of these files, which may be changed as the kernel changes them. */
const cgroupOf = (files: Map<string, string>) =>
  layer("/cgroup").pipe(
    Layer.provide([
      FileSystem.layerNoop({
        readFileString: (path) =>
          Effect.suspend(() => {
            const text = files.get(path.replace("/cgroup/", ""));
            return text === undefined
              ? Effect.die("no such file")
              : Effect.succeed(text);
          }),
      }),
      Path.layer,
    ]),
  );

const LIMITED = [
  ["memory.events", "low 0\noom 3\noom_kill 1\n"],
  ["memory.max", `${2 ** 31}\n`],
] as const;

test(
  "a kill is a process's own where the cgroup has counted one since it started",
  Effect.gen(function* () {
    const files = new Map<string, string>(LIMITED);
    yield* Effect.gen(function* () {
      const killed = yield* (yield* Cgroup).watchKills;
      expect(yield* killed).toEqual(Option.none());
      files.set("memory.events", "low 0\noom 4\noom_kill 2\n");
      expect(yield* killed).toEqual(Option.some({ limit: Option.some("2Gi") }));
      files.set("memory.max", "max\n");
      expect(yield* killed).toEqual(Option.some({ limit: Option.none() }));
      expect(yield* yield* (yield* Cgroup).watchKills).toEqual(Option.none());
    }).pipe(Effect.provide(cgroupOf(files)));
  }),
);

test(
  "what a killed process held is freed once it has stopped falling",
  Effect.gen(function* () {
    const files = new Map([["memory.stat", "anon 900\nfile 5\n"]]);
    const freed = yield* Deferred.make<void>();
    yield* Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(
        Effect.andThen((yield* Cgroup).freed, Deferred.succeed(freed, void 0)),
      );
      yield* TestClock.adjust("80 millis");
      files.set("memory.stat", "anon 100\nfile 5\n");
      yield* TestClock.adjust("80 millis");
      expect(yield* Deferred.isDone(freed)).toBe(false);
      yield* TestClock.adjust("80 millis");
      yield* Fiber.join(fiber);
    }).pipe(Effect.provide(cgroupOf(files)));
  }),
);

test(
  "one whose memory never stops falling is waited for no longer than two seconds",
  Effect.gen(function* () {
    let held = 1_000_000;
    const falling = layer("/cgroup").pipe(
      Layer.provide([
        FileSystem.layerNoop({
          readFileString: () => Effect.sync(() => `anon ${(held -= 1)}\n`),
        }),
        Path.layer,
      ]),
    );
    const fiber = yield* Effect.forkChild(
      Effect.provide(
        Effect.flatMap(Cgroup, ({ freed }) => freed),
        falling,
      ),
    );
    yield* TestClock.adjust("2 seconds");
    yield* Fiber.join(fiber);
  }),
);

live(
  "nothing is said of memory where the cgroup's files cannot be read",
  Effect.gen(function* () {
    const { freed, watchKills } = yield* Cgroup;
    yield* freed;
    expect(yield* yield* watchKills).toEqual(Option.none());
  }).pipe(Effect.provide(layer("/nowhere"))),
);

test(
  "a limit is said as Kubernetes writes it, and what ran out of it in a sentence",
  Effect.sync(() => {
    expect([2 ** 31, 3 * 2 ** 19, 2 ** 20, 7].map(asQuantity)).toEqual([
      "2Gi",
      "1572864",
      "1Mi",
      "7",
    ]);
    expect(ranOutOf({ limit: Option.some("2Gi") })).toBe(
      "ran out of its memory (2Gi)",
    );
    expect(ranOutOf({ limit: Option.none() })).toBe("ran out of memory");
  }),
);

live(
  "what is run so is what the kernel kills first, with the arguments it was given",
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const { file, args } = killedFirst({
      file: "/bin/sh",
      args: ["-c", 'cat /proc/self/oom_score_adj; echo "$1"', "sh", "a  'b'"],
    });
    expect(yield* spawner.string(ChildProcess.make(file, args))).toBe(
      "1000\na  'b'\n",
    );
  }),
);

live(
  "a process that maps a file of a directory is found, and killed while it is still itself",
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
    const sleep = path.join(root, "sleep");
    yield* fs.copyFile("/bin/sleep", sleep);
    yield* fs.chmod(sleep, 0o755);
    const child = yield* spawner.spawn(ChildProcess.make(sleep, ["60"]));
    // Its program is mapped once it has been executed, just after it is there.
    const [found] = yield* processesMapping([root]).pipe(
      Effect.repeat({ until: (each) => each.length > 0 }),
    );
    expect(found?.pid).toBe(child.pid);
    expect(found?.cmdline).toBe(`${sleep} 60`);
    expect(yield* processesMapping([path.join(root, "sle")])).toEqual([]);

    const mapping = { pid: child.pid, startTime: "1", cmdline: "" };
    expect(yield* killIfStill(mapping)).toBe(false);
    expect(
      yield* killIfStill({ ...mapping, startTime: found?.startTime ?? "" }),
    ).toBe(true);
    expect(yield* child.exitStatus).toEqual({
      _tag: "Signaled",
      signal: "SIGKILL",
    });
    expect(yield* killIfStill({ ...mapping, startTime: "1" })).toBe(false);
  }),
);

/** What a /proc mounted with `options` hides. */
const mounted = (options: string) =>
  procHidepid(
    `overlay / overlay rw 0 0\nproc /proc proc ${options} 0 0\nproc /elsewhere proc rw,hidepid=1 0 0\n`,
  );

test(
  "what /proc hides is what it is mounted to hide",
  Effect.sync(() => {
    expect(mounted("rw,hidepid=2")).toEqual(Option.some("2"));
    expect(mounted("rw,hidepid=invisible,gid=5")).toEqual(
      Option.some("invisible"),
    );
    for (const options of ["rw", "rw,hidepid=0", "rw,hidepid=off"]) {
      expect(mounted(options)).toEqual(Option.none());
    }
    expect(procHidepid("")).toEqual(Option.none());
  }),
);
