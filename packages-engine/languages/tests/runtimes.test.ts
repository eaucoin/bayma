/**
 * What sessions are given of a language: its runtime started, told what to run in files of the exec's
 * own, and restored only where it is the same one. The language here is a shell's.
 */
import { Operator } from "@bayma/core/operator";
import { BAYMA_VERSION } from "@bayma/core/version";
import { Criu, type ProcessSnapshot } from "@bayma/criu";
import { inPayload, machine, running } from "@bayma/languages/testing";
import { Payload } from "@bayma/payload";
import { layer as persistence } from "@bayma/persistence";
import { layer as cgroup, signalGroup } from "@bayma/process";
import { layer as hosts } from "@bayma/runtime-host";
import { layer as sandbox } from "@bayma/sandbox";
import {
  type LiveRuntime,
  Runtimes,
  type SessionRuntime,
} from "@bayma/sessions";
import { expect, live, slow } from "@bayma/testing";
import {
  Effect,
  FileSystem,
  Layer,
  Option,
  type Path,
  type Scope,
  Stream,
} from "effect";

import { execFiles, type Language, layer, wrongAnswer } from "../src/index.ts";

/** Answers what is in the file it is told of, having said which it is, unless that is "exit". */
const SHELL = `printf 'BAYMA> '; while read -r file prefix; do
  code=$(cat "$file"); [ "$code" = exit ] && exit 3
  printf '%s{"kind":"result","text":"%s"}\\n%s{"kind":"done"}\\nBAYMA> ' "$prefix" "$code" "$prefix"
done`;

const shell: Language = {
  runtimeId: "bun",
  displayName: "A shell",
  heading: "A shell",
  description: "Runs nothing.",
  checkpointCodecs: [],
  keepsOfEachCell: Option.none(),
  probe: "42",
  profile: {
    command: Effect.fnUntraced(function* () {
      const { value } = yield* (yield* Payload).supplied("bun");
      yield* value("BAYMA_BUN_BIN");
      return { file: "/bin/sh", args: ["-c", SHELL], env: {} };
    }),
    prompt: /BAYMA> /gu,
    interrupt: "recycle",
    snapshots: true,
  },
  prompts: ["BAYMA> "],
  submit: Effect.fnUntraced(function* ({ code }, files, prefix) {
    const fs = yield* FileSystem.FileSystem;
    yield* fs.writeFileString(files.at("code"), code);
    return `${files.at("code")} ${prefix}\n`;
  }),
};

const quiet = Layer.succeed(Operator, { tell: () => Effect.void });

/** Where the sessions of a test are kept. */
const kept = Layer.unwrap(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    return persistence(yield* fs.makeTempDirectoryScoped());
  }),
);

const unasked = Effect.die("it is not asked");

/** A CRIU that ends what it dumps, and keeps nothing of it. */
const criu = Layer.succeed(
  Criu,
  Criu.of({
    dump: (pid) =>
      Effect.as(signalGroup(pid, "SIGKILL"), {
        pid,
        maxPid: pid,
        stdio: ["pipe:[1]", "pipe:[2]", "pipe:[3]"],
        stdioFds: [0, 1, 2],
        bootId: "boot",
        baymaVersion: BAYMA_VERSION,
        createdAtMs: 0,
      } satisfies ProcessSnapshot),
    restoring: () => unasked,
    restoredPid: () => unasked,
    restoreFailure: () => unasked,
    counter: Effect.succeedNone,
    advancePast: () => Effect.void,
    bootId: Effect.succeed("boot"),
    unavailable: Effect.succeedNone,
  }),
);

const served = layer([shell]).pipe(
  Layer.provide(hosts),
  Layer.provide([cgroup("/nowhere"), sandbox]),
  Layer.provideMerge([machine, kept, quiet, criu]),
);

const starting = { sessionId: "sess_1", cwd: "/", scratchDir: "/tmp" };

const ofShell = Effect.flatMap(Runtimes, (runtimes) =>
  Effect.fromNullishOr(runtimes.get("bun")),
);

/** A test of the shell's runtime, as sessions have it. */
const serving = <E>(
  name: string,
  body: Effect.Effect<
    void,
    E,
    | FileSystem.FileSystem
    | Layer.Success<typeof served>
    | Path.Path
    | Scope.Scope
  >,
): void => {
  slow(
    name,
    "a server's runtimes are made, and one is started",
    body.pipe(Effect.provide(served), Effect.orDie),
  );
};

/** Has `runtime` run `code`: what it says of it, and the file it was told it in, which its scope has. */
const run = Effect.fnUntraced(function* (
  runtime: SessionRuntime,
  started: LiveRuntime,
  code: string,
) {
  const { input, hear } = yield* runtime.prepare(running(code));
  yield* started.write(input);
  const decoder = new TextDecoder();
  const said = yield* started.output.pipe(
    Stream.map((bytes) => hear(decoder.decode(bytes, { stream: true }))),
    Stream.takeUntil(({ done }) => done),
    Stream.runCollect,
  );
  return {
    envelopes: said.flatMap(({ envelopes }) => envelopes),
    file: input.split(" ")[0] ?? "",
  };
});

serving(
  "an exec is run from files of its own, which are gone once it is over",
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const runtime = yield* ofShell;
    const started = yield* runtime.start(starting);
    const file = yield* Effect.scoped(
      Effect.gen(function* () {
        const ran = yield* run(runtime, started, "one");
        expect(ran.envelopes).toEqual([{ kind: "result", text: "one" }]);
        expect(yield* fs.readFileString(ran.file)).toBe("one");
        return ran.file;
      }),
    );
    expect(yield* fs.exists(file)).toBe(false);
  }),
);

serving(
  "a runtime that an exec ends is lost, and why is said",
  Effect.gen(function* () {
    const runtime = yield* ofShell;
    const started = yield* runtime.start(starting);
    const error = yield* Effect.flip(run(runtime, started, "exit"));
    expect(error.message).toContain("exited unexpectedly (code=3");
  }),
);

serving(
  "one whose files are not in the payload is refused before it runs, as the payload refuses it",
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    yield* fs.remove(yield* inPayload("bun", "bun"));
    const { message } = yield* Effect.flip(
      Effect.flatMap(ofShell, (runtime) => runtime.start(starting)),
    );
    expect(message).toBe(
      "invalid bayma payload: bun.envPaths.BAYMA_BUN_BIN does not exist in the payload",
    );
  }),
);

serving(
  "the files that a server before left are removed as the next starts",
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const bundles = yield* fs.makeTempDirectoryScoped();
    const before = yield* execFiles(bundles);
    const { directory } = yield* before("sess_old", "exec_old");
    yield* fs.writeFileString(`${directory}/code`, "abandoned");
    yield* execFiles(bundles);
    expect(yield* fs.exists(directory)).toBe(false);
  }),
);

serving(
  "a dumped runtime is restorable where the payload's is the same, whichever bayma dumped it, and else by the same bayma alone",
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const runtime = yield* ofShell;
    const directory = yield* fs.makeTempDirectoryScoped();
    const started = yield* runtime.start(starting);
    const here = yield* started.snapshot(directory);
    const elsewhere = { ...here, baymaVersion: "0.0.1" };
    expect(yield* runtime.unrestorable(here, directory)).toEqual(Option.none());
    expect(yield* runtime.unrestorable(elsewhere, directory)).toEqual(
      Option.none(),
    );

    const unrecorded = yield* fs.makeTempDirectoryScoped();
    expect(yield* runtime.unrestorable(here, unrecorded)).toEqual(
      Option.none(),
    );
    expect(yield* runtime.unrestorable(elsewhere, unrecorded)).toEqual(
      Option.some({
        reason: `it was taken by bayma 0.0.1, whose runtime is not the one this bayma, ${BAYMA_VERSION}, has`,
        elsewhere: true,
      }),
    );
  }),
);

const result = (text: string) => ({ kind: "result", text }) as const;

live(
  "a probe's answer is 42, once, and nothing else",
  Effect.sync(() => {
    const wrong = "doctor exec completed without the exact expected result";
    expect(
      [
        { status: "ok", messages: [result("42\n")] } as const,
        { status: "ok", messages: [result("142")] } as const,
        { status: "ok", messages: [result("42"), result("42")] } as const,
        { status: "error", messages: [result("42")] } as const,
      ].map((exec) => Option.getOrNull(wrongAnswer(exec))),
    ).toEqual([null, wrong, wrong, "doctor exec ended with status error"]);
  }),
);
