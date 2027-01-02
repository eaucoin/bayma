/** What the server does as its sandbox is saved and restored, and what it answers. */
import { DiskFailed } from "@bayma/persistence";
import { SaveOutlived } from "@bayma/sessions";
import { expect, live } from "@bayma/testing";
import {
  ConfigProvider,
  Effect,
  Fiber,
  FileSystem,
  Latch,
  Option,
} from "effect";
import { TestClock, TestConsole } from "effect/testing";

import { askServer, hookSocket, sandboxHook } from "../src/index.ts";
import {
  answered,
  CAUGHT,
  hearing,
  LIVE_SAVE,
  RESTORE,
  RESUME,
  SAVE,
} from "./support.ts";

/** A test whose server speaks on a console that can be read, and whose clock is turned by hand. */
const heard = <A, E, R>(
  body: Effect.Effect<A, E, R>,
): Effect.Effect<
  A,
  E,
  Exclude<R, TestClock.TestClock | TestConsole.TestConsole>
> => Effect.provide(body, [TestClock.layer(), TestConsole.layer]);

const saidOnStderr = Effect.map(TestConsole.errorLines, (lines) =>
  lines.map(String),
);

live(
  "a save that ends the sandbox stores, says what it caught, collects, and ends what is idle, in turn",
  Effect.gen(function* () {
    const { ask, calls, sandbox } = yield* hearing;
    expect(yield* ask(SAVE)).toEqual(Option.some(JSON.stringify(CAUGHT)));
    expect(calls.splice(0)).toEqual([
      "synced, saved",
      "caught, saved",
      "runtimes collected, saved",
      "collected its own, saved",
      "flushed, saved",
      "disconnected, saved",
      "idle ended, saved",
    ]);
    expect(yield* sandbox.isSaved).toBe(true);
    expect(
      yield* ask({ ...RESTORE, stopReason: Option.some("it slept") }),
    ).toEqual(Option.none());
    expect(calls).toEqual([
      "reconnected, saved",
      "restored, stopped as it slept, saved",
      "clients told, saved",
      "stop let go, running",
    ]);
  }),
);

live(
  "a save that leaves the sandbox running only stores, and a resume goes on with what was held",
  Effect.gen(function* () {
    const { ask, calls } = yield* hearing;
    yield* ask(LIVE_SAVE);
    yield* ask(RESUME);
    expect(calls).toEqual([
      "synced, saved",
      "caught, saved",
      "stop resumed, running",
    ]);
  }),
);

live(
  "a save whose host syncs the filesystems itself leaves them to it",
  Effect.gen(function* () {
    const { stateDir, calls } = yield* hearing;
    expect(yield* answered(stateDir, "save leave-running syncs\n")).toBe(
      `ok ${JSON.stringify(CAUGHT)}\n`,
    );
    expect(calls).toEqual(["caught, saved"]);
  }),
);

live(
  "a save waits for the work that holds files open, and none begins until the server runs on",
  Effect.gen(function* () {
    const { ask, calls, sandbox } = yield* hearing;
    const copied = yield* Latch.make();
    const began = yield* Latch.make();
    const copying = yield* Effect.forkChild(
      sandbox.holdingFiles(Effect.andThen(began.open, copied.await)),
    );
    yield* began.await;
    const saving = yield* Effect.forkChild(ask(LIVE_SAVE));
    yield* sandbox.saving;
    expect(calls).toEqual([]);
    const next = yield* Effect.forkChild(
      sandbox.holdingFiles(Effect.sync(() => calls.push("copied again"))),
    );
    yield* copied.open;
    yield* Fiber.join(saving);
    yield* ask(RESUME);
    yield* Fiber.join(next);
    yield* Fiber.join(copying);
    expect(calls).toEqual([
      "synced, saved",
      "caught, saved",
      "stop resumed, running",
      "copied again",
    ]);
  }),
);

live(
  "a restore of a server that is not saved is refused",
  Effect.gen(function* () {
    const { ask, stateDir } = yield* hearing;
    const { message } = yield* Effect.flip(ask(RESTORE));
    expect(message).toBe(
      `the bayma server of ${stateDir} could not restore: the server was not saved, to be restored`,
    );
  }),
);

live(
  "a save that fails leaves the server running, and says why to its host and its operator",
  heard(
    Effect.gen(function* () {
      const { ask, calls, doing, sandbox, stateDir } = yield* hearing;
      doing.saving = new DiskFailed({
        code: "EIO",
        reason: "storage is gone",
      });
      const { message } = yield* Effect.flip(ask(SAVE));
      expect(message).toBe(
        `the bayma server of ${stateDir} could not save: storage is gone`,
      );
      expect(yield* sandbox.isSaved).toBe(false);
      expect(calls.at(-1)).toBe("stop resumed, running");
      expect(yield* saidOnStderr).toContain(
        "bayma: the sandbox hook's save failed: storage is gone",
      );
    }),
  ),
);

live(
  "a server restored from a save its state has moved on from stays saved for good",
  heard(
    Effect.gen(function* () {
      const { ask, calls, doing, sandbox } = yield* hearing;
      yield* ask(SAVE);
      calls.length = 0;
      doing.assertRestorable = new SaveOutlived({ reason: "moved on" });
      const { message } = yield* Effect.flip(ask(RESTORE));
      expect(message).toEndWith("could not restore: moved on");
      yield* TestClock.adjust("1 hour");
      expect(yield* sandbox.isSaved).toBe(true);
      expect(calls).toEqual(["reconnected, saved"]);
      expect(yield* saidOnStderr).toEqual([
        "bayma: the server stays saved, as the save it was restored from is outlived: moved on",
        "bayma: the sandbox hook's restore failed: moved on",
      ]);
    }),
  ),
);

live(
  "a stop is gone on with at once, or once a saved server runs on, unless it is restored",
  Effect.gen(function* () {
    const { ask, calls } = yield* hearing;
    const stop = { mode: "stop" } as const;
    yield* ask(stop);
    expect(calls.splice(0)).toEqual([
      "stop goes on, as sandbox-hook stop asked it to, running",
    ]);
    yield* ask(LIVE_SAVE);
    yield* ask(stop);
    yield* ask(RESUME);
    expect(calls.splice(0)).toEqual([
      "synced, saved",
      "caught, saved",
      "stop resumed, running",
      "stop goes on, as sandbox-hook stop asked it to as the server was saved, running",
    ]);
    yield* ask(LIVE_SAVE);
    yield* ask(stop);
    yield* ask(RESTORE);
    expect(calls.at(-1)).toBe("stop let go, running");
  }),
);

live(
  "a save that nothing follows is given up on, and one followed is not",
  heard(
    Effect.gen(function* () {
      const { ask, calls, sandbox } = yield* hearing;
      yield* ask(LIVE_SAVE);
      yield* ask(RESUME);
      yield* TestClock.adjust("9 minutes");
      yield* ask(LIVE_SAVE);
      yield* TestClock.adjust("9 minutes");
      expect(yield* sandbox.isSaved).toBe(true);
      yield* TestClock.adjust("1 minute");
      yield* sandbox.running;
      expect(calls.at(-1)).toBe("stop resumed, running");
      expect(yield* saidOnStderr).toEqual([
        "bayma: the server runs on, saved 600 s ago and neither restored nor resumed since",
      ]);
    }),
  ),
);

live(
  "what is no request is refused, one too long before it is whole",
  heard(
    Effect.gen(function* () {
      const { stateDir, calls } = yield* hearing;
      expect(yield* answered(stateDir, "pause now\n")).toBe(
        "the sandbox hook's mode must be save, restore, resume, stop, not pause\n",
      );
      expect(yield* answered(stateDir, "x".repeat(300))).toBe(
        "the sandbox hook's request is too long\n",
      );
      expect(calls).toEqual([]);
      expect(yield* saidOnStderr).toEqual([
        "bayma: the sandbox hook's request failed: the sandbox hook's mode must be save, restore, resume, stop, not pause",
        "bayma: the sandbox hook's request was refused: it is too long",
      ]);
    }),
  ),
);

live(
  "a connection that asks nothing is closed, and answered nothing",
  heard(
    Effect.gen(function* () {
      const { stateDir } = yield* hearing;
      const asking = yield* Effect.forkChild(answered(stateDir, "sav"));
      while (asking.pollUnsafe() === undefined) {
        yield* TestClock.adjust("1 second");
      }
      expect(yield* Fiber.join(asking)).toBe("");
    }),
  ),
);

live(
  "as the server stops hearing the hook, who asked is answered, and its socket is gone",
  Effect.gen(function* () {
    const files = yield* FileSystem.FileSystem;
    const outer = yield* Effect.scope;
    const stored = yield* Latch.make();
    const [asked, path] = yield* Effect.scoped(
      Effect.gen(function* () {
        const { ask, doing, sandbox, stateDir } = yield* hearing;
        doing.syncing = stored.await;
        const saving = yield* Effect.forkIn(ask(LIVE_SAVE), outer);
        yield* sandbox.saving;
        yield* Effect.forkIn(
          Effect.andThen(Effect.yieldNow, stored.open),
          outer,
        );
        return [saving, yield* hookSocket(stateDir)] as const;
      }),
    );
    expect(Option.isSome(yield* Fiber.join(asked))).toBe(true);
    expect(yield* files.exists(path)).toBe(false);
  }),
);

const why = (stateDir: string) =>
  Effect.map(
    Effect.flip(askServer(stateDir, RESUME)),
    ({ message }) => message,
  );

live(
  "a hook that finds no server says where it looked",
  Effect.gen(function* () {
    const files = yield* FileSystem.FileSystem;
    const directory = yield* files.makeTempDirectoryScoped();
    expect(yield* why("/nothing")).toBe(
      "ENOENT: no such file or directory, lstat '/nothing'",
    );
    const path = yield* hookSocket(yield* files.realPath(directory));
    expect(yield* why(directory)).toBe(
      `no bayma server answers on ${path}: connect ENOENT ${path}`,
    );
  }),
);

/** What the command prints of `args`, in a host's `environment`, or why it fails. */
const commanded = (
  args: ReadonlyArray<string>,
  environment: Readonly<Record<string, string>> = {},
) =>
  sandboxHook(args).pipe(
    Effect.andThen(TestConsole.logLines),
    Effect.map((lines) => lines.map(String).join("\n")),
    Effect.catch(({ message }) => Effect.succeed(message)),
    Effect.provide([
      TestConsole.layer,
      ConfigProvider.layer(ConfigProvider.fromEnv({ env: environment })),
    ]),
  );

/** What a host's environment says, in `mode`. */
const inMode = (mode: string) => ({
  GVISOR_SAVE_RESTORE_AUTO_EXEC_MODE: mode,
  BAYMA_SANDBOX_STOP_REASON: "it slept",
});

live(
  "the command asks the mode it is given, or gVisor's, and prints what is answered",
  Effect.gen(function* () {
    const { stateDir, calls } = yield* hearing;
    const of = ["--state-dir", stateDir];
    // runsc gives the restore the save's arguments.
    expect(yield* commanded([...of, "--leave-running"], inMode("save"))).toBe(
      JSON.stringify(CAUGHT),
    );
    expect(
      yield* commanded([...of, "--leave-running"], inMode("restore")),
    ).toBe("");
    yield* commanded(["save", "--leave-running", ...of]);
    yield* commanded(["resume", ...of]);
    expect(calls).toEqual([
      "synced, saved",
      "caught, saved",
      "reconnected, saved",
      "restored, stopped as it slept, saved",
      "clients told, saved",
      "stop let go, running",
      "synced, saved",
      "caught, saved",
      "stop resumed, running",
    ]);
  }),
);

live(
  "the command says what it was not given",
  Effect.gen(function* () {
    const of = ["--state-dir", "/nothing"];
    expect([
      yield* commanded([]),
      yield* commanded(of),
      yield* commanded(["nap", ...of]),
      yield* commanded(["save", "--state-dir"]),
      yield* commanded(["save", ...of, ...of]),
      yield* commanded(["save", "--state", "/nothing"]),
      yield* commanded(["save", "--leave-running", "--leave-running", ...of]),
      yield* commanded(["restore", ...of], {
        BAYMA_SANDBOX_STOP_REASON: "one\ntwo",
      }),
      yield* commanded(["restore", ...of], {
        BAYMA_SANDBOX_STOP_REASON: "x".repeat(257),
      }),
    ]).toMatchInlineSnapshot(`
      [
        "sandbox-hook needs --state-dir, its server's",
        "the sandbox hook's mode must be save, restore, resume, stop, not none",
        "the sandbox hook's mode must be save, restore, resume, stop, not nap",
        "unknown option save",
        "option --state-dir may be provided only once",
        "unknown option --state",
        "option --leave-running may be provided only once",
        "the reason the sandbox stopped must be one line (BAYMA_SANDBOX_STOP_REASON)",
        "the reason the sandbox stopped must be at most 256 bytes (BAYMA_SANDBOX_STOP_REASON)",
      ]
    `);
  }),
);
