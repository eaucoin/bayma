/** CRIU, and bayma's PID helper beside it. */
import { BAYMA_VERSION } from "@bayma/core/version";
import {
  Clock,
  Context,
  Effect,
  FileSystem,
  Layer,
  Option,
  Path,
  type PlatformError,
  Predicate,
  Schema,
  Semaphore,
  Stream,
} from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { describeEnding, Ending, failureOf } from "./ending.ts";
import { isPast, type PidCounter } from "./pids.ts";
import { type ProcessSnapshot, type Stdio } from "./snapshot.ts";

const CRIU = "criu";
const ADVANCE_PIDS = "bayma-advance-pids";
const DUMP_LOG = "dump.log";
const RESTORE_LOG = "restore.log";
const RESTORED_PID_FILE = "restored.pid";
const BOOT_ID = "/proc/sys/kernel/random/boot_id";
// The last PID this PID namespace handed out, which anyone may read, and the one its PIDs end below.
const NS_LAST_PID = "/proc/sys/kernel/ns_last_pid";
const PID_MAX = "/proc/sys/kernel/pid_max";

// CRIU's options for every dump and restore: CRIU runs with only the capabilities it is given, not
// as root; bayma's server holds a lock on its state directory; established TCP connections are
// dropped, since their peers give up on them anyway; and a file a process still maps after deleting
// it, as the Go host does with each cell's plugin, travels in the images.
const COMMON_OPTIONS = [
  "--unprivileged",
  "--file-locks",
  "--tcp-close",
  "--ext-unix-sk",
] as const;
const GHOST_LIMIT = "1G";

/** How long a dump may take. */
const DUMP_TIMEOUT_MILLIS = 120_000;

/** What snapshots are taken with. */
export interface Programs {
  readonly criu: string;
  readonly advancePids: string;
}

/** A process tree was not dumped, and runs on. */
export class DumpFailed extends Schema.TaggedError<DumpFailed>()("DumpFailed", {
  pid: Schema.Int,
  reason: Schema.String,
}) {
  override get message(): string {
    return `process snapshot of ${this.pid} failed:\n${this.reason}`;
  }
}

/** A process no longer holds a file it was started with, so that no restore could hand it another. */
export class StdioGone extends Schema.TaggedError<StdioGone>()("StdioGone", {
  pid: Schema.Int,
  file: Schema.String,
}) {
  override get message(): string {
    return `process ${this.pid} no longer holds its stdio ${this.file}`;
  }
}

/** The PID counter was not moved. */
export class AdvanceFailed extends Schema.TaggedError<AdvanceFailed>()(
  "AdvanceFailed",
  { past: Schema.Int, reason: Schema.String },
) {
  override get message(): string {
    return `advancing PIDs past ${this.past} failed: ${this.reason}`;
  }
}

/** Why no snapshot can be taken where its programs are not. */
export const NOT_ON_PATH = `${CRIU} and ${ADVANCE_PIDS} are not both on PATH, as bayma's image puts them`;

/** CRIU, and what bayma does with it. */
export class Criu extends Context.Service<
  Criu,
  {
    /**
     * Dumps the tree rooted at `pid`, which started with `stdio`, into `directory`, which ends the
     * tree. One tree is dumped at a time.
     */
    readonly dump: (
      pid: number,
      directory: string,
      stdio: Stdio,
    ) => Effect.Effect<
      ProcessSnapshot,
      DumpFailed | StdioGone | PlatformError.PlatformError
    >;
    /**
     * The program that restores `snapshot` from `directory` and then waits on the restored tree,
     * exiting as it does. Run with three new stdio streams, which it hands to the tree in place of
     * the ones it had.
     */
    readonly restoring: (
      snapshot: ProcessSnapshot,
      directory: string,
    ) => Effect.Effect<
      { readonly file: string; readonly args: ReadonlyArray<string> },
      PlatformError.PlatformError
    >;
    /** The restored root's PID, once the restore that writes it has finished. */
    readonly restoredPid: (
      directory: string,
    ) => Effect.Effect<Option.Option<number>>;
    /**
     * Why a restore from `directory` ended without a restored tree: how it `ended`, what CRIU
     * printed, its `output`, and the errors in its log.
     */
    readonly restoreFailure: (
      directory: string,
      ended: string,
      output: string,
    ) => Effect.Effect<string>;
    /** This PID namespace's counter, where it can be read. */
    readonly counter: Effect.Effect<Option.Option<PidCounter>>;
    /**
     * Moves this PID namespace's counter past `pid`, never back, so no process started from now on
     * takes a PID at or below it until the counter wraps; it starts nothing where the counter is
     * past it already. With `wrapping`, `pid` lies past the counter's wrap, behind it: the counter
     * is moved round past pid_max to it. Fails where no PID the namespace hands out lies past it.
     */
    readonly advancePast: (
      pid: number,
      options?: { readonly wrapping?: boolean },
    ) => Effect.Effect<void, AdvanceFailed>;
    /** The boot this is. */
    readonly bootId: Effect.Effect<string, PlatformError.PlatformError>;
    /**
     * Why no snapshot can be taken here, if none can, as dumping a process started for it finds,
     * once: where CRIU cannot run, as in a container without its capabilities or a gVisor sandbox, a
     * server then dumps no session only to fail.
     */
    readonly unavailable: Effect.Effect<Option.Option<string>>;
  }
>()("@bayma/criu/Criu") {}

/** Where `name` is on `searched`, a PATH. */
const onPath = Effect.fnUntraced(function* (name: string, searched: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return yield* Effect.findFirst(
    searched
      .split(":")
      .flatMap((directory) =>
        directory === "" ? [] : [path.join(directory, name)],
      ),
    (candidate) => Effect.orElseSucceed(fs.exists(candidate), () => false),
  );
});

/** The programs on `searched`, a PATH, where both are there. */
export const programsOn = Effect.fn("programsOn")(function* (searched: string) {
  return Option.all({
    criu: yield* onPath(CRIU, searched),
    advancePids: yield* onPath(ADVANCE_PIDS, searched),
  });
});

const NUMBERS = /^\d+$/u;

/** The external-socket option for each of `stdio` that is a Unix socket. */
const externalSockets = (stdio: Stdio): ReadonlyArray<string> =>
  stdio.flatMap((link) => {
    const inode = /^socket:\[(?<inode>\d+)\]$/u.exec(link)?.groups?.["inode"];
    return inode === undefined ? [] : ["--external", `unix[${inode}]`];
  });

/** How a program that could not be started ended. */
const notStarted = (
  file: string,
  error: PlatformError.PlatformError,
): Ending => {
  const cause = error.reason.cause;
  const code =
    Predicate.hasProperty(cause, "code") && typeof cause.code === "string"
      ? cause.code
      : "";
  return Ending.NotStarted({
    code,
    message: code === "" ? error.message : `spawn ${file} ${code}`,
  });
};

const make = Effect.fnUntraced(function* ({ criu, advancePids }: Programs) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const oneAtATime = yield* Semaphore.make(1);

  /** Every process and thread ID in the tree rooted at `pid`. */
  const treeIds = (
    pid: number,
  ): Effect.Effect<ReadonlyArray<number>, PlatformError.PlatformError> =>
    Effect.gen(function* () {
      const tasks = yield* fs.readDirectory(`/proc/${pid}/task`);
      const below = yield* Effect.forEach(tasks, (task) =>
        Effect.flatMap(
          fs.readFileString(`/proc/${pid}/task/${task}/children`),
          (children) =>
            Effect.forEach(children.match(/\d+/gu) ?? [], (child) =>
              treeIds(Number(child)),
            ),
        ),
      );
      return [...tasks.map(Number), ...below.flat(2)];
    });

  /** Where `pid` holds each of `files`. */
  const heldAt = Effect.fnUntraced(function* (pid: number, files: Stdio) {
    const descriptors = (yield* fs.readDirectory(`/proc/${pid}/fd`))
      .map(Number)
      .toSorted((one, other) => one - other);
    const held = yield* Effect.forEach(descriptors, (descriptor) =>
      // Closed as it was read.
      Effect.option(fs.readLink(`/proc/${pid}/fd/${descriptor}`)),
    );
    const at = (file: string) => {
      const index = held.findIndex(Option.contains(file));
      return index === -1
        ? new StdioGone({ pid, file })
        : Effect.succeed(descriptors[index] ?? 0);
    };
    return yield* Effect.all([at(files[0]), at(files[1]), at(files[2])]);
  });

  /** Runs `file`: how it ended, and what it said on stderr. */
  const run = (file: string, args: ReadonlyArray<string>) =>
    Effect.scoped(
      Effect.gen(function* () {
        const child = yield* spawner.spawn(
          ChildProcess.make(file, args, {
            stdin: "ignore",
            stdout: "ignore",
            detached: false,
          }),
        );
        const said = yield* Stream.mkString(Stream.decodeText(child.stderr));
        const status = yield* child.exitStatus;
        return {
          said,
          ending: Predicate.isTagged(status, "Signaled")
            ? Ending.Killed({ signal: status.signal })
            : Ending.Exited({ status: status.code }),
        };
      }),
    ).pipe(
      Effect.catch((error) =>
        Effect.succeed({ said: "", ending: notStarted(file, error) }),
      ),
    );

  const logIn = (directory: string, log: string) =>
    Effect.orElseSucceed(
      fs.readFileString(path.join(directory, log)),
      () => "",
    );

  const bootId = Effect.map(fs.readFileString(BOOT_ID), (text) => text.trim());

  const dump = Effect.fn("Criu.dump")(
    function* (pid: number, directory: string, stdio: Stdio) {
      yield* fs.remove(directory, { recursive: true, force: true });
      yield* fs.makeDirectory(directory, { recursive: true, mode: 0o700 });
      const maxPid = Math.max(...(yield* treeIds(pid)));
      const stdioFds = yield* heldAt(pid, stdio);
      const { said, ending } = yield* run(criu, [
        "dump",
        "--tree",
        String(pid),
        "--images-dir",
        directory,
        "--log-file",
        DUMP_LOG,
        "--ghost-limit",
        GHOST_LIMIT,
        ...externalSockets(stdio),
        ...COMMON_OPTIONS,
      ]).pipe(
        Effect.timeoutOrElse({
          duration: DUMP_TIMEOUT_MILLIS,
          orElse: () =>
            Effect.succeed({
              said: "",
              ending: Ending.TimedOut({ millis: DUMP_TIMEOUT_MILLIS }),
            }),
        }),
      );
      if (!(Ending.$is("Exited")(ending) && ending.status === 0)) {
        const reason = failureOf(
          describeEnding(ending),
          said,
          yield* logIn(directory, DUMP_LOG),
        );
        yield* fs.remove(directory, { recursive: true, force: true });
        return yield* new DumpFailed({ pid, reason });
      }
      return {
        pid,
        maxPid,
        stdio,
        stdioFds,
        bootId: yield* bootId,
        baymaVersion: BAYMA_VERSION,
        createdAtMs: yield* Clock.currentTimeMillis,
      };
    },
    (dumped) => oneAtATime.withPermit(dumped),
  );

  /** The number a /proc/sys file holds, where it can be read. */
  const count = (file: string) =>
    Effect.map(
      Effect.option(fs.readFileString(file)),
      Option.flatMap((text) =>
        NUMBERS.test(text.trim()) ? Option.some(Number(text)) : Option.none(),
      ),
    );
  const counter = Effect.map(
    Effect.all([count(NS_LAST_PID), count(PID_MAX)]),
    ([last, max]) => Option.all({ last, max }),
  );

  const unavailable = Effect.gen(function* () {
    const directory = yield* fs.makeTempDirectoryScoped({
      prefix: "bayma-snapshots-",
    });
    // Leading a session of its own, as a session's runtime does. A dump ends it; where one fails, the
    // scope does.
    const tree = yield* spawner.spawn(
      ChildProcess.make("sleep", ["60"], {
        stdin: "ignore",
        stdout: "ignore",
        stderr: "ignore",
        detached: true,
        killSignal: "SIGKILL",
      }),
    );
    const held = (descriptor: number) =>
      fs.readLink(`/proc/${tree.pid}/fd/${descriptor}`);
    yield* dump(tree.pid, path.join(directory, "images"), [
      yield* held(0),
      yield* held(1),
      yield* held(2),
    ]);
    return Option.none<string>();
  }).pipe(
    Effect.scoped,
    Effect.catch(({ message }) => Effect.succeedSome(message)),
  );

  return Criu.of({
    dump,
    bootId,
    counter,
    restoring: Effect.fn("Criu.restoring")(function* (snapshot, directory) {
      const pidFile = path.join(directory, RESTORED_PID_FILE);
      // The PID file appears only once this restore has finished.
      yield* fs.remove(pidFile, { force: true });
      return {
        file: criu,
        args: [
          "restore",
          "--images-dir",
          directory,
          "--log-file",
          RESTORE_LOG,
          "--pidfile",
          pidFile,
          ...snapshot.stdio.flatMap((link, descriptor) => [
            "--inherit-fd",
            `fd[${descriptor}]:${link}`,
          ]),
          ...COMMON_OPTIONS,
        ],
      };
    }),
    restoredPid: (directory) =>
      Effect.map(
        count(path.join(directory, RESTORED_PID_FILE)),
        Option.filter((pid) => pid > 0),
      ),
    restoreFailure: (directory, ended, output) =>
      Effect.map(logIn(directory, RESTORE_LOG), (log) =>
        failureOf(ended, output, log),
      ),
    advancePast: Effect.fn("Criu.advancePast")(function* (
      pid,
      { wrapping = false } = {},
    ) {
      const now = yield* counter;
      if (!wrapping && Option.exists(now, (at) => isPast(at, pid))) {
        return;
      }
      // Past the namespace's last PID is its end, from which the counter wraps: the helper takes that
      // last PID, as none past it can be taken.
      const last = Option.exists(now, ({ max }) => pid === max - 1);
      const { said, ending } = yield* run(advancePids, [
        ...(wrapping ? ["--wrap"] : []),
        String(last ? pid : pid + 1),
      ]);
      const reason = Ending.$match(ending, {
        NotStarted: ({ message }) => message,
        TimedOut: () => "",
        Killed: () => said.trim() || "status null",
        Exited: ({ status }) =>
          status === 0 ? "" : said.trim() || `status ${status}`,
      });
      yield* reason === ""
        ? Effect.void
        : new AdvanceFailed({ past: pid, reason });
    }),
    unavailable: yield* Effect.cached(unavailable),
  });
});

/** What `programs` are. */
export const layer = (
  programs: Programs,
): Layer.Layer<
  Criu,
  never,
  ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
> => Layer.effect(Criu, make(programs));
