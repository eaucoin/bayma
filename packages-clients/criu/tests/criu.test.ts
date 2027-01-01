/** What is asked of CRIU and of the PID helper, and what comes of it, of programs that stand in for them. */
import { BAYMA_VERSION } from "@bayma/core/version";
import { expect, live, test } from "@bayma/testing";
import { Effect, Fiber, FileSystem, Option, Path } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { TestClock } from "effect/testing";

import {
  Criu,
  describeEnding,
  Ending,
  failureOf,
  layer,
  lostPids,
  NOT_ON_PATH,
  PID_ADVANCE_BUDGET,
  pidReservation,
  pidsBefore,
  type ProcessSnapshot,
  programsOn,
  type Stdio,
  unrestorable,
} from "../src/index.ts";

const snapshot: ProcessSnapshot = {
  pid: 4100,
  maxPid: 4142,
  stdio: ["socket:[11]", "pipe:[12]", "pipe:[13]"],
  stdioFds: [0, 1, 2],
  bootId: "this-boot",
  baymaVersion: BAYMA_VERSION,
  createdAtMs: 1,
};

/** A directory of the test's own, what is written there, and what is read. */
const workspace = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fs.makeTempDirectoryScoped();
  return {
    directory,
    at: (name: string) => path.join(directory, name),
    read: (name: string) => fs.readFileString(path.join(directory, name)),
    exists: (name: string) => fs.exists(path.join(directory, name)),
    write: (name: string, text: string) =>
      fs.writeFileString(path.join(directory, name), text),
    /** An executable shell script: where it is. */
    script: (name: string, ...lines: ReadonlyArray<string>) =>
      Effect.gen(function* () {
        const file = path.join(directory, name);
        yield* fs.writeFileString(file, ["#!/bin/sh", ...lines, ""].join("\n"));
        yield* fs.chmod(file, 0o755);
        return file;
      }),
  };
});

/** What stands in for CRIU: it keeps its arguments, writes `log` as CRIU does its log, and exits. */
const fakeCriu = (args: string, log: string, status: number) => [
  `printf '%s\\n' "$@" > ${args}`,
  'while [ "$#" -gt 0 ]; do',
  '  if [ "$1" = --images-dir ]; then images="$2"; fi',
  "  shift",
  "done",
  `printf '%s\\n' '${log}' > "$images/dump.log"`,
  `exit ${status}`,
];

/** What `use` does of CRIU, with these programs. */
const withCriu = <A, E, R>(
  programs: { readonly criu?: string; readonly advancePids?: string },
  use: (criu: Criu["Service"]) => Effect.Effect<A, E, R>,
) =>
  Effect.provide(
    Effect.flatMap(Criu, use),
    layer({ criu: "/opt/criu", advancePids: "/opt/advance-pids", ...programs }),
  );

/** A process to dump, which the test ends, and the stdio it has. */
const tree = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const { pid } = yield* spawner.spawn(
    ChildProcess.make("sleep", ["30"], { killSignal: "SIGKILL" }),
  );
  const held = (descriptor: number) =>
    fs.readLink(`/proc/${pid}/fd/${descriptor}`);
  const stdio: Stdio = [yield* held(0), yield* held(1), yield* held(2)];
  return { pid, stdio };
});

live(
  "CRIU is there where both it and the PID helper are on PATH",
  Effect.gen(function* () {
    const { directory, script } = yield* workspace;
    const searched = `/nowhere::${directory}`;
    expect(yield* programsOn(searched)).toEqual(Option.none());
    const criu = yield* script("criu");
    expect(yield* programsOn(searched)).toEqual(Option.none());
    const advancePids = yield* script("bayma-advance-pids");
    expect(yield* programsOn(searched)).toEqual(
      Option.some({ criu, advancePids }),
    );
    expect(NOT_ON_PATH).toBe(
      "criu and bayma-advance-pids are not both on PATH, as bayma's image puts them",
    );
  }),
);

live(
  "a restore hands the tree new stdio in place of the ones it was dumped with",
  Effect.gen(function* () {
    const { directory, at, write, exists } = yield* workspace;
    yield* write("restored.pid", "4100\n");
    const program = yield* withCriu({}, ({ restoring }) =>
      restoring(snapshot, directory),
    );
    expect(program).toEqual({
      file: "/opt/criu",
      args: [
        "restore",
        "--images-dir",
        directory,
        "--log-file",
        "restore.log",
        "--pidfile",
        at("restored.pid"),
        "--inherit-fd",
        "fd[0]:socket:[11]",
        "--inherit-fd",
        "fd[1]:pipe:[12]",
        "--inherit-fd",
        "fd[2]:pipe:[13]",
        "--unprivileged",
        "--file-locks",
        "--tcp-close",
        "--ext-unix-sk",
      ],
    });
    // An earlier restore's PID file cannot pass for this one's.
    expect(yield* exists("restored.pid")).toBe(false);
  }),
);

live(
  "the restored PID is known once the restore has written it",
  Effect.gen(function* () {
    const { directory, write } = yield* workspace;
    yield* withCriu({}, ({ restoredPid }) =>
      Effect.gen(function* () {
        expect(yield* restoredPid(directory)).toEqual(Option.none());
        yield* write("restored.pid", "");
        expect(yield* restoredPid(directory)).toEqual(Option.none());
        yield* write("restored.pid", "4100\n");
        expect(yield* restoredPid(directory)).toEqual(Option.some(4100));
      }),
    );
  }),
);

test(
  "a snapshot from a bayma with another runtime, or from another boot, cannot be restored",
  Effect.sync(() => {
    const here = { bootId: "this-boot", baymaVersion: BAYMA_VERSION };
    const another = { ...snapshot, baymaVersion: "0.0.1" };
    expect(unrestorable(snapshot, { ...here, sameRuntime: false })).toEqual(
      Option.none(),
    );
    expect(unrestorable(another, { ...here, sameRuntime: false })).toEqual(
      Option.some({
        reason: `it was taken by bayma 0.0.1, whose runtime is not the one this bayma, ${BAYMA_VERSION}, has`,
        elsewhere: true,
      }),
    );
    // Its runtime is this bayma's too, whatever else of it changed.
    expect(unrestorable(another, { ...here, sameRuntime: true })).toEqual(
      Option.none(),
    );
    expect(
      unrestorable(snapshot, {
        ...here,
        bootId: "another-boot",
        sameRuntime: true,
      }),
    ).toEqual(
      Option.some({
        reason: "the machine has restarted since it was taken",
        elsewhere: false,
      }),
    );
  }),
);

test(
  "how CRIU ended says what kept it from running, and what changes that",
  Effect.sync(() => {
    for (const [ending, said] of [
      [Ending.Exited({ status: 1 }), "CRIU exited with status 1"],
      [Ending.Killed({ signal: "SIGKILL" }), "CRIU was killed by SIGKILL"],
      [
        Ending.TimedOut({ millis: 120_000 }),
        "CRIU did not finish within 120000 ms",
      ],
      [
        Ending.NotStarted({ code: "ENOENT", message: "spawn criu ENOENT" }),
        "CRIU could not start: spawn criu ENOENT",
      ],
      // The kernel refuses to run CRIU, which holds capabilities, for a process whose bounding set
      // lacks them, as a container's does without --cap-add.
      [
        Ending.NotStarted({ code: "EPERM", message: "spawn criu EPERM" }),
        "CRIU could not start (spawn criu EPERM): the capabilities it runs with are not all in this process's bounding set; run bayma's container with --cap-add CHECKPOINT_RESTORE --cap-add SYS_PTRACE --security-opt seccomp=unconfined",
      ],
    ] as const) {
      expect(describeEnding(ending)).toBe(said);
    }
  }),
);

test(
  "a failure is explained by how CRIU ended, what it printed, and its log's errors",
  Effect.sync(() => {
    const ended = "CRIU exited with status 1";
    expect(failureOf(ended, "", "")).toBe(ended);
    expect(failureOf(ended, "Error (criu/crtools.c:1): unknown\n", "")).toBe(
      `${ended}\nError (criu/crtools.c:1): unknown`,
    );
    const taken = "(00.000200) Error (criu/cr-restore.c:1): PID 4100 is taken";
    expect(
      failureOf(
        ended,
        "",
        ["(00.000001) Version: 4.1", taken, "(00.3) FAILED."].join("\n"),
      ),
    ).toBe(`${ended}\n${taken}`);
    // A log that names no error is given by its last lines.
    const lines = Array.from({ length: 9 }, (_, at) => `line ${at}`);
    expect(failureOf(ended, "", lines.join("\n"))).toBe(
      [ended, ...lines.slice(-6)].join("\n"),
    );
    expect(
      lostPids("(00.1) Error (criu/x.c:1): Can't fork for 27: File exists"),
    ).toBe(true);
    // Another file there being, which is no PID's.
    expect(
      lostPids("Error (criu/files-reg.c:2123): Can't link /tmp/x: File exists"),
    ).toBe(false);
  }),
);

live(
  "why a restore failed is read from its log too",
  Effect.gen(function* () {
    const { directory, write } = yield* workspace;
    yield* withCriu({}, ({ restoreFailure }) =>
      Effect.gen(function* () {
        expect(yield* restoreFailure(directory, "ended", "said")).toBe(
          "ended\nsaid",
        );
        yield* write("restore.log", "(00.1) Error (criu/x.c:1): taken\n");
        expect(yield* restoreFailure(directory, "ended", "")).toBe(
          "ended\n(00.1) Error (criu/x.c:1): taken",
        );
      }),
    );
  }),
);

live(
  "a dump records what its restore needs",
  Effect.gen(function* () {
    const { at, read, exists, script } = yield* workspace;
    const fs = yield* FileSystem.FileSystem;
    const { pid, stdio } = yield* tree;
    const criu = yield* script(
      "criu",
      ...fakeCriu(at("args"), "(00.1) Dumping finished successfully", 0),
    );
    const dumped = yield* withCriu({ criu }, ({ dump }) =>
      dump(pid, at("images"), stdio),
    );
    expect(dumped).toMatchObject({
      pid,
      maxPid: pid,
      stdio,
      stdioFds: [0, 1, 2],
      bootId: (yield* fs.readFileString(
        "/proc/sys/kernel/random/boot_id",
      )).trim(),
      baymaVersion: BAYMA_VERSION,
    });
    expect(yield* exists("images/dump.log")).toBe(true);
    // The server's ends of the tree's stdio sockets are outside the tree.
    const externals = stdio.flatMap((link) => {
      const inode = /^socket:\[(\d+)\]$/u.exec(link)?.[1];
      return inode === undefined ? [] : ["--external", `unix[${inode}]`];
    });
    expect((yield* read("args")).trimEnd().split("\n")).toEqual([
      "dump",
      "--tree",
      String(pid),
      "--images-dir",
      at("images"),
      "--log-file",
      "dump.log",
      "--ghost-limit",
      "1G",
      ...externals,
      "--unprivileged",
      "--file-locks",
      "--tcp-close",
      "--ext-unix-sk",
    ]);
  }),
);

for (const [name, lines, why] of [
  [
    "that logs why",
    fakeCriu("/dev/null", "(00.1) Error (criu/cr-dump.c:1): simulated", 1),
    "CRIU exited with status 1\n(00.1) Error (criu/cr-dump.c:1): simulated",
  ],
  [
    "that fails before its log is open",
    ["echo 'Error (criu/crtools.c:1): unknown option' >&2; exit 1"],
    "CRIU exited with status 1\nError (criu/crtools.c:1): unknown option",
  ],
  ["that is killed", ["kill -KILL $$"], "CRIU was killed by SIGKILL"],
] as const) {
  live(
    `a dump ${name} says so, and leaves no images`,
    Effect.gen(function* () {
      const { at, exists, script } = yield* workspace;
      const { pid, stdio } = yield* tree;
      const criu = yield* script("criu", ...lines);
      const failed = yield* withCriu({ criu }, ({ dump }) =>
        Effect.flip(dump(pid, at("images"), stdio)),
      );
      expect(failed.message).toBe(`process snapshot of ${pid} failed:\n${why}`);
      expect(yield* exists("images")).toBe(false);
    }),
  );
}

live(
  "a dump that CRIU could not start for says what the system says of it",
  Effect.gen(function* () {
    const { at, write } = yield* workspace;
    const { pid, stdio } = yield* tree;
    yield* write("not-executable", "#!/bin/sh\n");
    for (const [name, code] of [
      ["missing", "ENOENT"],
      ["not-executable", "EACCES"],
    ] as const) {
      const failed = yield* withCriu({ criu: at(name) }, ({ dump }) =>
        Effect.flip(dump(pid, at("images"), stdio)),
      );
      expect(failed.message).toBe(
        `process snapshot of ${pid} failed:\nCRIU could not start: spawn ${at(name)} ${code}`,
      );
    }
    // A tree that has let go of what it was started with could be handed nothing in its place.
    const gone = yield* withCriu({}, ({ dump }) =>
      Effect.flip(dump(pid, at("images"), [stdio[0], "pipe:[0]", stdio[2]])),
    );
    expect(gone.message).toBe(
      `process ${pid} no longer holds its stdio pipe:[0]`,
    );
  }),
);

live(
  "a dump that does not end within two minutes is ended",
  Effect.gen(function* () {
    const { at, exists, script } = yield* workspace;
    const { pid, stdio } = yield* tree;
    const criu = yield* script("criu", `touch ${at("begun")}; exec sleep 600`);
    const dumping = yield* withCriu({ criu }, ({ dump }) =>
      Effect.forkChild(Effect.flip(dump(pid, at("images"), stdio))),
    );
    yield* Effect.repeat(exists("begun"), { until: (begun) => begun });
    yield* TestClock.adjust("2 minutes");
    expect((yield* Fiber.join(dumping)).message).toBe(
      `process snapshot of ${pid} failed:\nCRIU did not finish within 120000 ms`,
    );
  }).pipe(Effect.provide(TestClock.layer())),
);

live(
  "whether anything can be dumped here is found once, by dumping a process started for it",
  Effect.gen(function* () {
    const { at, read, script } = yield* workspace;
    const able = yield* script("criu", ...fakeCriu(at("args"), "done", 0));
    const none = yield* withCriu({ criu: able }, (criu) => criu.unavailable);
    expect(none).toEqual(Option.none());
    expect((yield* read("args")).split("\n").slice(0, 2)).toEqual([
      "dump",
      "--tree",
    ]);
    // Its stdio are its own, none of them the server's.
    expect(yield* read("args")).not.toContain("--external");

    const refusing = yield* script(
      "refusing",
      `echo refused >> ${at("runs")}; exit 1`,
    );
    yield* withCriu({ criu: refusing }, ({ unavailable }) =>
      Effect.gen(function* () {
        const reason = yield* unavailable;
        expect(Option.getOrThrow(reason)).toMatch(
          /^process snapshot of \d+ failed:\nCRIU exited with status 1$/u,
        );
        expect(yield* unavailable).toEqual(reason);
      }),
    );
    expect(yield* read("runs")).toBe("refused\n");
  }),
);

live(
  "the PID counter is moved past a PID it has not reached, round its wrap only where it is asked",
  Effect.gen(function* () {
    const { at, read, script } = yield* workspace;
    const helper = yield* script(
      "advance",
      `printf '%s ' "$@" >> ${at("asked")}`,
    );
    yield* withCriu({ advancePids: helper }, ({ counter, advancePast }) =>
      Effect.gen(function* () {
        const { last, max } = Option.getOrThrow(yield* counter);
        // It is past this one already, so that nothing is started for it.
        yield* advancePast(1);
        yield* advancePast(last + 100_000);
        yield* advancePast(500, { wrapping: true });
        // Past a namespace's last PID is its end, from which the counter wraps.
        yield* advancePast(max - 1);
        expect(yield* read("asked")).toBe(
          `${last + 100_001} --wrap 501 ${max - 1} `,
        );
      }),
    );
  }),
);

live(
  "a PID counter that was not moved says why",
  Effect.gen(function* () {
    const { at, script } = yield* workspace;
    const far = 4_000_000;
    const why = (advancePids: string) =>
      withCriu({ advancePids }, ({ advancePast }) =>
        Effect.map(
          Effect.flip(advancePast(far, { wrapping: true })),
          ({ message }) =>
            message.replace(`advancing PIDs past ${far} failed: `, ""),
        ),
      );
    expect(
      yield* why(yield* script("refuse", "echo 'not permitted' >&2; exit 3")),
    ).toBe("not permitted");
    expect(yield* why(yield* script("silent", "exit 3"))).toBe("status 3");
    expect(yield* why(at("missing"))).toBe(`spawn ${at("missing")} ENOENT`);
  }),
);

/** A counter of a namespace whose PIDs end below 4,194,304, as many machines' do. */
const counterAt = (last: number) => ({ last, max: 4_194_304 });

test(
  "the PIDs a counter hands out before a PID are counted round its wrap",
  Effect.sync(() => {
    for (const [last, pid, before] of [
      [10_000, 10_001, 0],
      [10_000, 3_000_000, 2_989_999],
      // Behind it: up to pid_max first, then up from the lowest PID a wrapped counter hands out.
      [4_194_000, 12_000, 303 + 11_700],
      [10_000, 9000, 4_184_303 + 8700],
      // Never again: past pid_max, or among those a wrapped counter keeps.
      [10_000, 4_194_304, Infinity],
      [10_000, 200, Infinity],
    ] as const) {
      expect(pidsBefore(counterAt(last), pid)).toBe(before);
    }
  }),
);

const past = (pid: number, wrapping = false) =>
  Option.some({ past: pid, wrapping });

test(
  "a start moves the counter past the snapshots it is near, and leaves those further ahead",
  Effect.sync(() => {
    const near = { maxPid: 12_042 };
    const nearer = { maxPid: 11_042 };
    const far = { maxPid: 2_645_398 };
    const further = { maxPid: 3_000_000 };
    expect(pidReservation(counterAt(10_000), [near, nearer])).toEqual({
      advance: past(12_042),
      beyond: Option.none(),
    });
    expect(pidReservation(counterAt(10_000), [further, near, far])).toEqual({
      advance: past(12_042),
      beyond: Option.some({ count: 2, nearest: 2_635_398 }),
    });
    // Behind a counter about to wrap, it is near, round the wrap.
    expect(pidReservation(counterAt(4_194_000), [near])).toEqual({
      advance: past(12_042, true),
      beyond: Option.none(),
    });
    // The one just behind it is handed out only once the counter has gone round to it again.
    expect(
      pidReservation(counterAt(4_194_000), [near, { maxPid: 4_190_042 }]),
    ).toEqual({
      advance: past(12_042, true),
      beyond: Option.some({ count: 1, nearest: 303 + (4_190_042 - 300) + 1 }),
    });
    // One just within the budget is moved past; one just past it is not.
    expect(
      [PID_ADVANCE_BUDGET, PID_ADVANCE_BUDGET + 1].map(
        (ahead) =>
          pidReservation(counterAt(10_000), [{ maxPid: 10_000 + ahead }])
            .advance,
      ),
    ).toEqual([past(10_000 + PID_ADVANCE_BUDGET), Option.none()]);
    expect(pidReservation(counterAt(10_000), [])).toEqual({
      advance: Option.none(),
      beyond: Option.none(),
    });
  }),
);
