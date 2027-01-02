/** What moves the PID counter: a program of C, on kernel settings of a test's own, or this namespace's. */
import { expect, slow } from "@bayma/testing";
import { Effect, FileSystem, Path, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

const OWN = "/proc/sys/kernel";

const run = Effect.fnUntraced(function* (
  file: string,
  args: ReadonlyArray<string>,
  env: Readonly<Record<string, string>>,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner.spawn(
    ChildProcess.make(file, args, { extendEnv: false, env, stdout: "ignore" }),
  );
  const [said, code] = yield* Effect.all(
    [Stream.mkString(Stream.decodeText(child.stderr)), child.exitCode],
    { concurrency: 2 },
  );
  return said === "" ? String(code) : `${code}: ${said.trimEnd()}`;
}, Effect.scoped);

/** The program, built as the image builds it. */
const built = Effect.gen(function* () {
  const files = yield* FileSystem.FileSystem;
  const paths = yield* Path.Path;
  const program = paths.join(yield* files.makeTempDirectoryScoped(), "advance");
  const source = yield* paths.fromFileUrl(
    new URL("../native/advance-pids.c", import.meta.url),
  );
  const compiled = yield* run(
    "/usr/bin/env",
    ["cc", "-O2", "-Wall", "-Wextra", "-Werror", "-o", program, source],
    { PATH: "/usr/local/bin:/usr/bin:/bin" },
  );
  expect(compiled).toBe("0");
  return program;
});

const readNumber = Effect.fnUntraced(function* (
  ...path: ReadonlyArray<string>
) {
  const files = yield* FileSystem.FileSystem;
  return Number(yield* files.readFileString(path.join("/")));
});

/** Kernel settings in a directory: the counter at `last`, which may be set or not. */
const settings = Effect.fnUntraced(function* (
  last: number,
  { pidMax = 4_194_304, mayBeSet = true } = {},
) {
  const files = yield* FileSystem.FileSystem;
  const directory = yield* files.makeTempDirectoryScoped();
  const counter = `${directory}/ns_last_pid`;
  yield* files.writeFileString(`${directory}/pid_max`, `${pidMax}\n`);
  yield* files.writeFileString(counter, `${last}\n`);
  if (!mayBeSet) {
    yield* files.chmod(counter, 0o444);
  }
  return directory;
});

const on = (kernel: string) => ({ BAYMA_ADVANCE_PIDS_KERNEL: kernel });

slow(
  "a counter that may be set is set just below the PID it is moved to, unless it is past it",
  "a program is built",
  Effect.gen(function* () {
    const program = yield* built;
    for (const [last, args, after] of [
      [10_000, ["3000000"], 2_999_999],
      [50_000, ["12000"], 50_000],
      [4_194_000, ["--wrap", "12000"], 11_999],
    ] as const) {
      const kernel = yield* settings(last);
      expect(yield* run(program, args, on(kernel))).toBe("0");
      expect(yield* readNumber(kernel, "ns_last_pid")).toBe(after);
    }
  }),
);

slow(
  "a PID that cannot be is refused, and so is what names none",
  "a program is built",
  Effect.gen(function* () {
    const program = yield* built;
    const env = on(yield* settings(10_000, { pidMax: 32_768 }));
    expect(yield* run(program, ["32768"], env)).toBe(
      "1: bayma-advance-pids: PID 32768 is not below this namespace's pid_max, 32768",
    );
    for (const args of [[], ["--wrap"], ["x"], ["--round", "5"], ["0"]]) {
      expect(yield* run(program, args, env)).toBe(
        "2: usage: bayma-advance-pids [--wrap] <target PID>",
      );
    }
  }),
);

slow(
  "one that may not be set is climbed, a process a PID, round its wrap where it is asked",
  "a program is built, and starts processes",
  Effect.gen(function* () {
    const program = yield* built;
    const pidMax = yield* readNumber(OWN, "pid_max");
    const last = readNumber(OWN, "ns_last_pid");
    /** Climbs to 200 past where this namespace is, told that it is at `from`. */
    const climb = Effect.fnUntraced(function* (
      args: ReadonlyArray<string>,
      from: number,
    ) {
      const kernel = yield* settings(from, { pidMax, mayBeSet: false });
      const target = (yield* last) + 200;
      expect(yield* run(program, [...args, String(target)], on(kernel))).toBe(
        "0",
      );
      const reached = yield* last;
      expect(reached).toBeGreaterThanOrEqual(target);
      expect(reached).toBeLessThan(target + 1000);
    });
    yield* climb([], yield* last);
    // Told it is at its end, it takes the first it starts to have wrapped.
    yield* climb(["--wrap"], pidMax - 2);
    // Told it is below the target already, as after a wrap since it was found behind.
    yield* climb(["--wrap"], yield* last);
  }),
  // A file that is read-only is written by root all the same.
  { where: !(Bun.env["USER"] === "root") },
);
