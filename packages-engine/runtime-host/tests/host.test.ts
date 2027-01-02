/**
 * Runtimes run as the host runs them, each a shell that prompts as one of a language does: how they
 * start, are written to, interrupted, and end, and what is said of it.
 */
import { Operator } from "@bayma/core/operator";
import {
  AdvanceFailed,
  Criu,
  layer as criuAt,
  type ProcessSnapshot,
} from "@bayma/criu";
import { Cgroup, layer as cgroupAt, signalGroup } from "@bayma/process";
import { layer as sandboxed, Sandbox } from "@bayma/sandbox";
import { expect, live, slow } from "@bayma/testing";
import {
  Deferred,
  Effect,
  Fiber,
  FileSystem,
  Layer,
  Match,
  Option,
  Path,
  PubSub,
} from "effect";

import {
  layer,
  type Runtime,
  type RuntimeEvent,
  type RuntimeGone,
  RuntimeHost,
  type RuntimeProfile,
} from "../src/index.ts";

/** A runtime that is the shell script `script`. */
const shell = (
  script: string,
  profile: Partial<RuntimeProfile> = {},
): RuntimeProfile => ({
  command: () => Effect.succeed({ file: "/bin/sh", args: ["-c", script] }),
  prompt: /(?:^|[\r\n])READY> /gu,
  interrupt: "write_ctrl_c",
  snapshots: false,
  ...profile,
});

/** One that prompts, and for each line it is given says what `answer`, a shell's, does with it. */
const answering = (answer: string): string =>
  `printf 'READY> '; while read -r line; do ${answer}; done`;

const hosted = (cgroup = "/nowhere") =>
  layer.pipe(Layer.provideMerge([cgroupAt(cgroup), sandboxed]));

const starting = { sessionId: "sess_1", cwd: "/", scratchDir: "/tmp" };

const start = <E>(profile: RuntimeProfile<E>) =>
  Effect.flatMap(RuntimeHost, (host) => host.start(profile, starting));

/** A test of what a host does with a runtime. */
const hosting = <E>(
  name: string,
  body: Effect.Effect<
    void,
    E,
    | Effect.Services<ReturnType<typeof start>>
    | FileSystem.FileSystem
    | Path.Path
    | Sandbox
  >,
): void => {
  live(name, body.pipe(Effect.provide(hosted()), Effect.orDie));
};

/** What `runtime` prints from now on, and how it ends, as they are known. */
const watching = Effect.fnUntraced(function* (runtime: Runtime) {
  const events = yield* runtime.events;
  const ended = yield* Deferred.make<RuntimeGone>();
  const decoder = new TextDecoder();
  let printed = "";
  const note = Match.typeTags<RuntimeEvent>()({
    Ended: ({ gone }) => Effect.asVoid(Deferred.succeed(ended, gone)),
    Output: ({ bytes }) =>
      Effect.sync(() => {
        printed += decoder.decode(bytes, { stream: true });
      }),
  });
  yield* Effect.forkScoped(
    Effect.forever(Effect.flatMap(PubSub.take(events), note)),
  );
  return {
    printed: () => printed,
    ended: Deferred.await(ended),
    isEnded: Deferred.isDone(ended),
    says: (what: string) =>
      Effect.repeat(
        Effect.sync(() => printed.includes(what)),
        { until: (said) => said },
      ),
  };
});

const runs = (pid: number) =>
  Effect.flatMap(FileSystem.FileSystem, (fs) => fs.exists(`/proc/${pid}`));
const ends = (pid: number) =>
  Effect.repeat(runs(pid), { until: (there) => !there });

hosting(
  "a runtime is given its session's scratch directory for its temporary files, and is what the kernel kills first",
  Effect.gen(function* () {
    const runtime = yield* start(
      shell(
        `echo "$TMPDIR $TERM $GIVEN $(cat /proc/self/oom_score_adj)"; ${answering(":")}`,
        {
          command: ({ scratchDir }) =>
            Effect.succeed({
              file: "/bin/sh",
              args: [
                "-c",
                `echo "$TMPDIR $GIVEN $(cat /proc/$$/oom_score_adj)"; ${answering(":")}`,
              ],
              env: { GIVEN: `for ${scratchDir}` },
            }),
        },
      ),
    );
    yield* runtime.prompted();
    expect(yield* runtime.said).toBe("/tmp for /tmp 1000\nREADY>");
    expect(yield* runtime.prompts).toBe(1);
  }),
);

hosting(
  "the end of a line is held back from the rest of it, where a runtime is to read them apart",
  Effect.gen(function* () {
    const runtime = yield* start(
      shell(
        `printf 'READY> '; while :; do printf '[%s]' "$(dd bs=99 count=1 2>/dev/null)"; done`,
        { lineSubmitDelay: "20 millis" },
      ),
    );
    const { says } = yield* watching(runtime);
    yield* runtime.prompted();
    yield* runtime.write("COMMAND\n");
    yield* says("[COMMAND][]");
  }),
);

for (const [name, profile, said] of [
  [
    "whose program is not there",
    { command: () => Effect.succeed({ file: "no-such-command", args: [] }) },
    /^transport session sess_1 exited unexpectedly \(code=127, signal=none\)\n.*no-such-command: not found$/u,
  ],
  [
    "that exits before it prompts",
    {
      command: () =>
        Effect.succeed({
          file: "/bin/sh",
          // A character that comes in parts is whole in what is said of it.
          args: [
            "-c",
            "printf '\\342'; sleep 0.01; printf '\\202\\254'; exit 7",
          ],
        }),
    },
    /^transport session sess_1 exited unexpectedly \(code=7, signal=none\)\n€$/u,
  ],
] as const) {
  hosting(
    `a runtime ${name} says what it said as it ended`,
    Effect.gen(function* () {
      const runtime = yield* start(shell("", profile));
      const failed = yield* Effect.flip(runtime.prompted());
      expect(failed.message).toMatch(said);
    }),
  );
}

hosting(
  "a runtime that cannot be started says why",
  Effect.gen(function* () {
    const host = yield* RuntimeHost;
    const failed = yield* Effect.flip(
      host.start(shell(""), { ...starting, cwd: "/nowhere" }),
    );
    expect(failed.message).toBe(
      "transport session sess_1 failed to start: spawn /bin/sh ENOENT",
    );
  }),
);

hosting(
  "a runtime that does not prompt in time is said not to, but not for the time its server was saved",
  Effect.gen(function* () {
    const { save, resume } = yield* Sandbox;
    const runtime = yield* start(shell("sleep 30"));
    yield* save;
    const prompting = yield* Effect.forkChild(
      Effect.flip(runtime.prompted("10 millis")),
    );
    yield* Effect.sleep("30 millis");
    expect(prompting.pollUnsafe()).toBeUndefined();
    yield* resume;
    expect((yield* Fiber.join(prompting)).message).toBe(
      "timed out waiting for prompt for sess_1 after 10 ms",
    );
  }),
);

/** How a probe is asked of these shells. */
const probing = (nonce: string) => ({
  input: `PROBE ${nonce}\n`,
  expectedOutput: `ACK ${nonce}`,
});

for (const [name, answer, outcome] of [
  [
    "softly where it prompts, and answers and prompts again",
    `printf 'ACK %s\\nREADY> ' "\${line#PROBE }"; read -r line`,
    "soft",
  ],
  [
    "not where it prompts but does not answer",
    `printf '\\nREADY> '; read -r line`,
    "recycle",
  ],
  [
    "not where it answers and is gone",
    `printf '\\nREADY> \\nACK %s' "\${line#PROBE }"`,
    "recycle",
  ],
] as const) {
  hosting(
    `a runtime is interrupted ${name}`,
    Effect.gen(function* () {
      const runtime = yield* start(
        shell(
          // It reads a Ctrl-C, prompts, and reads the probe.
          `printf 'READY> '; head -c1 >/dev/null; printf '\\nREADY> '; read -r line; ${answer}`,
          { interruptProbe: probing },
        ),
      );
      yield* runtime.prompted();
      expect(
        yield* runtime.interrupt(outcome === "soft" ? "1 second" : "50 millis"),
      ).toBe(outcome);
    }),
  );
}

hosting(
  "an interrupt that ends a runtime is its asker's to answer for, and no end that is told",
  Effect.gen(function* () {
    const runtime = yield* start(
      shell(`printf 'READY> '; exec sleep 30`, { interrupt: "sigint" }),
    );
    const { isEnded } = yield* watching(runtime);
    yield* runtime.prompted();
    expect(yield* runtime.interrupt()).toBe("recycle");
    expect(yield* runtime.isGone).toBe(true);
    expect(yield* isEnded).toBe(false);
  }),
);

hosting(
  "a runtime that can only be recycled is left as it is by an interrupt",
  Effect.gen(function* () {
    const runtime = yield* start(
      shell(answering(":"), { interrupt: "recycle" }),
    );
    yield* runtime.prompted();
    expect(yield* runtime.interrupt()).toBe("recycle");
    const pid = yield* runtime.pid;
    expect(yield* runs(pid)).toBe(true);
    yield* runtime.terminate;
    expect(yield* runs(pid)).toBe(false);
  }),
);

hosting(
  "a runtime collects its garbage as its probe has it, within a time that runs on while the server is saved",
  Effect.gen(function* () {
    const { save } = yield* Sandbox;
    const answers = yield* start(
      shell(answering(`printf 'ACK %s\\nREADY> ' "\${line#PROBE }"`), {
        garbageProbe: probing,
      }),
    );
    yield* answers.prompted();
    const silent = yield* start(
      shell(answering(":"), { garbageProbe: probing }),
    );
    yield* silent.prompted();
    yield* save;
    yield* answers.collectGarbage("1 second");
    const failed = yield* Effect.flip(silent.collectGarbage("10 millis"));
    expect(failed.message).toBe(
      "timed out waiting for the runtime of sess_1 to answer its probe",
    );
  }),
);

hosting(
  "a write that a runtime does not read fails as it ends",
  Effect.gen(function* () {
    const runtime = yield* start(shell(`printf 'READY> '; exec sleep 30`));
    yield* runtime.prompted();
    const writing = yield* Effect.forkChild(
      Effect.flip(runtime.write("x".repeat(10_000_000))),
    );
    yield* runtime.terminate;
    expect((yield* Fiber.join(writing)).message).toMatch(
      /^transport session sess_1 (?:exited unexpectedly|stdin failed)/u,
    );
  }),
);

/**
 * A runtime that starts `holder`, which holds its stdout and outlives it, says that one's PID, prompts,
 * and at a line says its last words and exits 3.
 */
const held = (holder: string): RuntimeProfile =>
  shell(
    `${holder} & printf 'HOLDER=%s\\nREADY> ' $!; read -r line; echo 'LAST WORDS'; exit 3`,
  );
const QUIET = "sleep 30";
/** One that, once the runtime has exited, says its own, and goes on. */
const CHATTY = `sh -c 'while kill -0 $0 2>/dev/null; do sleep 0.01; done; echo "LATE WORDS"; while :; do printf .; sleep 0.01; done' $$`;

const exitHeld = Effect.fnUntraced(function* (holder: string) {
  const runtime = yield* start(held(holder));
  const { ended, printed } = yield* watching(runtime);
  yield* runtime.prompted();
  const holding = Number(/HOLDER=(\d+)/u.exec(printed())?.[1]);
  yield* runtime.write("exit\n");
  const end = yield* ended;
  expect(end.message).toBe(
    "transport session sess_1 exited unexpectedly (code=3, signal=none)",
  );
  expect(printed()).toContain("LAST WORDS\n");
  return { runtime, holding, printed };
});

hosting(
  "a runtime that exits while what it started holds its stdio has ended once they fall quiet, and its termination ends that too",
  Effect.gen(function* () {
    const { runtime, holding } = yield* exitHeld(QUIET);
    expect(yield* runs(holding)).toBe(true);
    const refused = yield* Effect.flip(runtime.write("1\n"));
    expect(refused.message).toContain("exited unexpectedly (code=3");
    yield* runtime.terminate;
    yield* ends(holding);
  }),
);

slow(
  "a runtime whose stdio are written on once it has exited has ended within a second, what came with its end read first",
  "it waits for that second",
  Effect.gen(function* () {
    const { printed } = yield* exitHeld(CHATTY);
    expect(printed()).toContain("LATE WORDS\n");
  }).pipe(Effect.provide(hosted())),
);

slow(
  "a runtime that holds out against SIGTERM is killed, and whatever it started, and is never taken for one killed for its memory",
  "it is given a quarter of a second to end",
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cgroup = yield* fs.makeTempDirectoryScoped();
    const counts = path.join(cgroup, "memory.events");
    yield* fs.writeFileString(counts, "oom_kill 2\n");
    yield* Effect.gen(function* () {
      const runtime = yield* start(
        shell(
          `trap '' TERM; sleep 30 & printf 'STARTED=%s\\n' $!; ${answering(":")}`,
        ),
      );
      const { ended, printed } = yield* watching(runtime);
      yield* runtime.prompted();
      // Another process of the cgroup is killed for its memory meanwhile.
      yield* fs.writeFileString(counts, "oom_kill 3\n");
      yield* runtime.terminate;
      expect((yield* ended).message).toBe(
        "transport session sess_1 exited unexpectedly (code=null, signal=SIGKILL)",
      );
      yield* ends(Number(/STARTED=(\d+)/u.exec(printed())?.[1]));
    }).pipe(Effect.provide(hosted(cgroup)));
  }),
);

live(
  "a runtime killed as its cgroup counts a kill says it ran out of its memory, once the kernel has freed what it held",
  Effect.gen(function* () {
    const freed = yield* Deferred.make<void>();
    const counted = (limit: Option.Option<string>) =>
      layer.pipe(
        Layer.provideMerge([
          Layer.succeed(Cgroup, {
            watchKills: Effect.succeed(Effect.succeedSome({ limit })),
            freed: Deferred.await(freed),
          }),
          sandboxed,
        ]),
      );
    const killed = (limit: Option.Option<string>) =>
      Effect.flatMap(
        start(shell(`printf 'READY> '; read -r line; kill -9 $$`)),
        (runtime) => Effect.tap(watching(runtime), () => runtime.write("\n")),
      ).pipe(Effect.provide(counted(limit)));
    const limited = yield* killed(Option.some("2Gi"));
    yield* Effect.sleep("10 millis");
    expect(yield* limited.isEnded).toBe(false);
    yield* Deferred.succeed(freed, undefined);
    expect((yield* limited.ended).message).toBe(
      "transport session sess_1 ran out of its memory (2Gi) and was killed by the kernel (code=null, signal=SIGKILL)",
    );
    expect((yield* (yield* killed(Option.none())).ended).message).toBe(
      "transport session sess_1 ran out of memory and was killed by the kernel (code=null, signal=SIGKILL)",
    );
  }),
);

/** What is dumped here, and restored, of a CRIU that notes what it is asked. */
const snapshot: ProcessSnapshot = {
  pid: 4100,
  maxPid: 4100,
  stdio: ["pipe:[1]", "pipe:[2]", "pipe:[3]"],
  stdioFds: [0, 1, 2],
  bootId: "boot",
  baymaVersion: "0.0.0",
  createdAtMs: 0,
};
const criuOf = (criu: Partial<Criu["Service"]>) =>
  layer.pipe(
    Layer.provideMerge([
      cgroupAt("/nowhere"),
      sandboxed,
      Layer.mock(Criu, criu),
    ]),
  );

/** What is done to start a runtime that can be dumped, the counter being where `at` says in turn. */
const stepsOf = Effect.fnUntraced(function* (
  at: ReadonlyArray<number>,
  refused?: string,
) {
  const steps: Array<string> = [];
  const step = (what: string) =>
    Effect.sync(() => {
      steps.push(what);
    });
  const counts = [...at];
  const criu = criuOf({
    unavailable: Effect.as(step("able"), Option.fromUndefinedOr(refused)),
    counter: Effect.sync(() =>
      Option.some({ last: counts.shift() ?? 20_000, max: 4_000_000 }),
    ),
    advancePast: (pid) => step(`past ${pid}`),
  });
  const runtime = yield* start(
    shell("", {
      snapshots: true,
      command: () =>
        Effect.as(step("prepare"), {
          file: "/bin/sh",
          args: ["-c", answering(":")],
        }),
    }),
  ).pipe(Effect.provide(criu));
  yield* runtime.prompted();
  return steps;
});

for (const [name, at, refused, steps] of [
  ["at once where the counter is past the floor", [], undefined, []],
  ["once the counter is past the floor", [9000], undefined, ["past 10000"]],
  [
    "once it is past again, where it wrapped meanwhile",
    [9000, 400],
    undefined,
    ["past 10000", "past 10000"],
  ],
  ["wherever it is, where nothing can be dumped", [9000], "no CRIU", []],
] as const) {
  live(
    `a runtime that can be dumped starts ${name}`,
    Effect.gen(function* () {
      expect(yield* stepsOf(at, refused)).toEqual([
        "prepare",
        "able",
        ...steps,
      ]);
    }),
  );
}

slow(
  "runtimes the counter cannot be moved past the floor for start all the same, said once",
  "processes are started",
  Effect.gen(function* () {
    const told: Array<string> = [];
    const criu = criuOf({
      unavailable: Effect.succeedNone,
      counter: Effect.succeedSome({ last: 1, max: 8192 }),
      advancePast: (past) =>
        new AdvanceFailed({ past, reason: "not below pid_max, 8192" }),
    }).pipe(
      Layer.provide(
        Layer.succeed(Operator, {
          tell: (line) =>
            Effect.sync(() => {
              told.push(line);
            }),
        }),
      ),
    );
    yield* Effect.gen(function* () {
      for (const _ of [1, 2]) {
        const runtime = yield* start(
          shell(answering(":"), { snapshots: true }),
        );
        yield* runtime.prompted();
      }
    }).pipe(Effect.provide(criu));
    expect(told).toEqual([
      "bayma: sessions' runtimes may start below PID 10000: advancing PIDs past 10000 failed: not below pid_max, 8192",
    ]);
  }),
);

live(
  "a runtime is dumped with the stdio it started with, wherever it has moved them, and ends",
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const asked: Array<unknown> = [];
    const criu = criuOf({
      unavailable: Effect.succeedNone,
      counter: Effect.succeedNone,
      advancePast: () => Effect.void,
      dump: (pid, directory, stdio) => {
        asked.push({ pid, directory, stdio });
        return Effect.as(signalGroup(pid, "SIGKILL"), snapshot);
      },
    });
    yield* Effect.gen(function* () {
      // As the Go host does: the protocol moves off stdout, which then goes elsewhere.
      const runtime = yield* start(
        shell(`exec 4>&1 1>/dev/null; printf 'READY> ' >&4; exec sleep 30`, {
          snapshots: true,
        }),
      );
      yield* runtime.prompted();
      const pid = yield* runtime.pid;
      const holds = (descriptor: number) =>
        fs.readLink(`/proc/${pid}/fd/${descriptor}`);
      expect(yield* holds(1)).toBe("/dev/null");
      const stdio = [yield* holds(0), yield* holds(4), yield* holds(2)];
      expect(yield* runtime.snapshot("/images")).toEqual(snapshot);
      expect(asked).toEqual([{ pid, directory: "/images", stdio }]);
      expect(yield* runs(pid)).toBe(false);
      const again = yield* Effect.flip(
        Effect.andThen(Effect.flip(runtime.ended), runtime.snapshot("/images")),
      );
      expect(again.message).toContain("exited unexpectedly");
    }).pipe(Effect.provide(criu));
  }),
);

/** Restores with a CRIU that is the shell script `script`, which is given the images' directory. */
const restored = Effect.fnUntraced(function* (script: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fs.makeTempDirectoryScoped();
  const criu = path.join(directory, "criu");
  yield* fs.writeFileString(criu, `#!/bin/sh\ncd "$3"\n${script}\n`);
  yield* fs.chmod(criu, script === "" ? 0o644 : 0o755);
  const host = yield* RuntimeHost.pipe(
    Effect.provide(
      layer.pipe(
        Layer.provide([
          cgroupAt("/nowhere"),
          sandboxed,
          criuAt({ criu, advancePids: "/nowhere" }),
        ]),
      ),
    ),
  );
  return yield* host
    .restore(shell(""), starting, snapshot, directory)
    .pipe(
      Effect.catch(({ message }) =>
        Effect.fail(message.replaceAll(criu, "CRIU-HERE")),
      ),
    );
});

live(
  "a restored runtime is the one CRIU restored, at the prompt it was dumped at",
  Effect.gen(function* () {
    const runtime = yield* restored(
      `exec 4<&0; sh -c 'read -r line; echo "HEARD $line"' <&4 & echo $! > restored.pid; wait`,
    );
    const { says } = yield* watching(runtime);
    yield* runtime.write("1\n");
    yield* says("HEARD 1\n");
  }),
);

for (const [name, script, why] of [
  [
    "that is not executable",
    "",
    "CRIU could not start: spawn CRIU-HERE EACCES",
  ],
  ["that is killed", "kill -KILL $$", "CRIU was killed by SIGKILL"],
  [
    "that fails, with what it printed and its log's errors",
    "echo 'Warn (criu/kerndat.c:1): no cache' >&2; echo '(00.1) Error (criu/cr-restore.c:1): PID 4100 is taken' > restore.log; exit 1",
    "CRIU exited with status 1\nWarn (criu/kerndat.c:1): no cache\n(00.1) Error (criu/cr-restore.c:1): PID 4100 is taken",
  ],
  [
    "that the kernel refuses to run",
    `echo "sh: 1: exec: $0: Operation not permitted" >&2; exit 126`,
    "CRIU could not start (spawn CRIU-HERE EPERM): the capabilities it runs with are not all in this process's bounding set; run bayma's container with --cap-add CHECKPOINT_RESTORE --cap-add SYS_PTRACE --security-opt seccomp=unconfined",
  ],
] as const) {
  live(
    `a restore by a CRIU ${name} says so`,
    Effect.gen(function* () {
      const failed = String(yield* Effect.flip(restored(script)));
      expect(failed.split("\n").slice(0, why.split("\n").length + 1)).toEqual([
        "restoring session sess_1 failed:",
        ...why.split("\n"),
      ]);
    }),
  );
}
