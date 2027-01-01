/** Where sessions' runtimes run: how each is started, dumped, and restored. */
import { Operator } from "@bayma/core/operator";
import {
  type AdvanceFailed,
  Criu,
  describeEnding,
  Ending,
  isPast,
  NOT_ON_PATH,
  type ProcessSnapshot,
  SESSION_PID_FLOOR,
  type Stdio,
} from "@bayma/criu";
import { Cgroup } from "@bayma/process";
import { Sandbox } from "@bayma/sandbox";
import {
  Config,
  Context,
  Effect,
  FileSystem,
  Layer,
  Option,
  Predicate,
  Schema,
  type Scope,
  Semaphore,
} from "effect";
import { ChildProcessSpawner } from "effect/process";

import {
  RestoreFailed,
  type RuntimeGone,
  type RuntimeNotStarted,
  SnapshotFailed,
} from "./errors.ts";
import { launch, type Running } from "./running.ts";
import { type RuntimeProfile, type Starting } from "./runtime.ts";

const RESTORE_TIMEOUT_MILLIS = 60_000;
const RESTORE_POLL = "20 millis";

// The statuses a POSIX shell exits with where it cannot execute a command, and where there is none.
const NOT_EXECUTABLE = 126;
const NOT_FOUND = 127;

/** A session's runtime, as its session has it. */
export interface Runtime extends Omit<
  Running,
  "exited" | "exitsWithin" | "restoredAs" | "stdio"
> {
  /**
   * Dumps its process tree into `directory`, which ends it, where that can be done. Nothing should
   * listen to it any more: its end is the dump's, and not a failure's.
   */
  readonly snapshot: (
    directory: string,
  ) => Effect.Effect<ProcessSnapshot, RuntimeGone | SnapshotFailed>;
}

/** What runs sessions' runtimes. Each ends with the scope it is started in. */
export class RuntimeHost extends Context.Service<
  RuntimeHost,
  {
    readonly start: <E>(
      profile: RuntimeProfile<E>,
      starting: Starting,
    ) => Effect.Effect<Runtime, E | RuntimeNotStarted, Scope.Scope>;
    /**
     * Restores a dumped session: CRIU restores the tree, handing it the stdio CRIU is started with,
     * and stays as its parent, exiting as the tree does. It is ready once CRIU has recorded the tree
     * it restored, at the prompt its runtime was dumped at.
     */
    readonly restore: <E>(
      profile: RuntimeProfile<E>,
      starting: Starting,
      snapshot: ProcessSnapshot,
      directory: string,
    ) => Effect.Effect<Runtime, RestoreFailed, Scope.Scope>;
    /** Why no runtime can be dumped here, where none can. */
    readonly unavailable: Effect.Effect<Option.Option<string>>;
  }
>()("@bayma/runtime-host/RuntimeHost") {}

const isStdio = Schema.is(
  Schema.Tuple([
    Schema.NonEmptyString,
    Schema.NonEmptyString,
    Schema.NonEmptyString,
  ]),
);

/**
 * How CRIU, at `file`, ended, of what the shell that has the kernel kill it first says of it: where
 * the kernel refused to execute it, as it does for a process whose bounding set lacks any of the
 * capabilities CRIU's binary holds, as the system says that.
 */
const endingOf = (
  file: string,
  status: ChildProcessSpawner.ExitStatus,
  output: string,
): Ending => {
  if (Predicate.isTagged(status, "Signaled")) {
    return Ending.Killed({ signal: status.signal });
  }
  const { code } = status;
  const refused = (why: string) =>
    Ending.NotStarted({ code: why, message: `spawn ${file} ${why}` });
  if (code === NOT_FOUND && output.includes(`${file}: not found`)) {
    return refused("ENOENT");
  }
  if (code === NOT_EXECUTABLE) {
    for (const [said, why] of [
      ["Operation not permitted", "EPERM"],
      ["Permission denied", "EACCES"],
    ] as const) {
      if (output.includes(`${file}: ${said}`)) {
        return refused(why);
      }
    }
  }
  return Ending.Exited({ status: code });
};

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const criu = yield* Effect.serviceOption(Criu);
  const { tell } = yield* Operator;
  // No more than these: a runtime ends with the scope it is started in, and not with this one.
  const services = Context.pick(
    Cgroup,
    ChildProcessSpawner.ChildProcessSpawner,
    Sandbox,
  )(
    yield* Effect.context<
      Cgroup | ChildProcessSpawner.ChildProcessSpawner | Sandbox
    >(),
  );
  const term = yield* Config.NonEmptyString("TERM").pipe(
    Config.orElse(() => Config.succeed("xterm-256color")),
  );

  const unavailable = Option.match(criu, {
    onNone: () => Effect.succeedSome(NOT_ON_PATH),
    onSome: (each) => each.unavailable,
  });

  const oneAtATime = yield* Semaphore.make(1);
  // What kept the counter below the floor: one that recurs, as where the namespace's PIDs end below
  // the floor, is said once, not at every runtime's start.
  const told = new Set<string>();
  const notPast = ({ message }: AdvanceFailed) =>
    Effect.suspend(() => {
      if (told.has(message)) {
        return Effect.void;
      }
      told.add(message);
      // Snapshots of them may then not restore, and their sessions come back from their checkpoints
      // instead.
      return tell(
        `bayma: sessions' runtimes may start below PID ${SESSION_PID_FLOOR}: ${message}`,
      );
    });
  /**
   * Moves the PID counter past the floor, where it is not past it already, as at a fresh container's
   * first runtime or once it wraps in a server that runs long, for the runtime about to start, and so
   * any snapshot of it, to lie above the floor. One that starts meanwhile waits for it.
   */
  const pastFloor = (
    counted: Pick<Criu["Service"], "advancePast" | "counter">,
  ): Effect.Effect<void> =>
    oneAtATime
      .withPermit(
        Effect.gen(function* () {
          const at = yield* counted.counter;
          // Where it cannot be read, it is moved without knowing, and once.
          const known = Option.isSome(at);
          if (known && isPast(at.value, SESSION_PID_FLOOR)) {
            return false;
          }
          yield* counted.advancePast(SESSION_PID_FLOOR);
          return known;
        }),
      )
      .pipe(
        Effect.catch((error) => Effect.as(notPast(error), false)),
        // Looked at again once it has been moved: a counter that wrapped since, as processes outside
        // the server could wrap it, is moved past the floor again.
        Effect.flatMap((moved) => (moved ? pastFloor(counted) : Effect.void)),
      );

  /** What `pid` holds at each of `descriptors`, as the kernel names it, if it can be read. */
  const heldAt = (pid: number, descriptors: ReadonlyArray<number>) =>
    Effect.option(
      Effect.forEach(descriptors, (descriptor) =>
        fs.readLink(`/proc/${pid}/fd/${descriptor}`),
      ),
    );

  const snapshotting =
    (running: Running, restored: Option.Option<ProcessSnapshot>) =>
    (directory: string) =>
      Effect.gen(function* () {
        const { session } = running;
        const failed = (reason: string) =>
          new SnapshotFailed({ session, reason });
        if (Option.isNone(criu)) {
          return yield* failed(NOT_ON_PATH);
        }
        if (yield* running.isGone) {
          return yield* running.ended;
        }
        const pid = yield* running.pid;
        // A restored runtime holds its new stdio where it held the old: CRIU, which started with them,
        // runs with capabilities, so only the runtime may be looked into, once CRIU is done with it.
        const stdio = yield* Option.match(restored, {
          onNone: () => running.stdio,
          onSome: ({ stdioFds }) => heldAt(pid, stdioFds),
        });
        const held = Option.filter(stdio, (each): each is Stdio =>
          isStdio(each),
        );
        if (Option.isNone(held)) {
          return yield* failed(
            `transport session ${session} did not record its stdio as it started`,
          );
        }
        const snapshot = yield* criu.value
          .dump(pid, directory, held.value)
          .pipe(Effect.mapError(({ message }) => failed(message)));
        yield* (yield* running.exitsWithin("5 seconds"))
          ? Effect.void
          : failed(
              `transport session ${session} did not end after its snapshot`,
            );
        return snapshot;
      });

  const withSnapshot = (
    running: Running,
    restored: Option.Option<ProcessSnapshot>,
  ): Runtime => ({ ...running, snapshot: snapshotting(running, restored) });

  const start = <E>(profile: RuntimeProfile<E>, starting: Starting) =>
    Effect.gen(function* () {
      yield* profile.prepare ?? Effect.void;
      const dumped = profile.snapshots ? criu : Option.none();
      // Where no snapshot can be taken, a runtime may start anywhere.
      if (
        Option.isSome(dumped) &&
        Option.isNone(yield* dumped.value.unavailable)
      ) {
        yield* pastFloor(dumped.value);
      }
      const { env = {}, ...program } = profile.command(starting);
      const running = yield* launch(profile, {
        starting,
        program,
        env: { TERM: term, TMPDIR: starting.scratchDir, ...env },
        recordStdio: Option.isSome(dumped),
        restoring: false,
      });
      return withSnapshot(running, Option.none());
    }).pipe(Effect.provideContext(services));

  const restore = <E>(
    profile: RuntimeProfile<E>,
    starting: Starting,
    snapshot: ProcessSnapshot,
    directory: string,
  ) =>
    Effect.gen(function* () {
      const session = starting.sessionId;
      if (Option.isNone(criu)) {
        return yield* new RestoreFailed({ session, reason: NOT_ON_PATH });
      }
      const { restoring, restoredPid, restoreFailure } = criu.value;
      const failed = (ended: string, output: string) =>
        Effect.flatMap(
          restoreFailure(directory, ended, output),
          (reason) => new RestoreFailed({ session, reason }),
        );
      const recorded: Effect.Effect<number> = Effect.flatMap(
        restoredPid(directory),
        Option.match({
          onNone: () => Effect.andThen(Effect.sleep(RESTORE_POLL), recorded),
          onSome: Effect.succeed,
        }),
      );
      const program = yield* restoring(snapshot, directory).pipe(
        Effect.catch(({ message }) => failed(message, "")),
      );
      const running = yield* launch(profile, {
        starting,
        program,
        env: {},
        recordStdio: false,
        restoring: true,
      }).pipe(
        Effect.catch(({ code, reason }) =>
          failed(
            describeEnding(Ending.NotStarted({ code, message: reason })),
            "",
          ),
        ),
      );
      const restored = yield* recorded.pipe(
        Effect.raceFirst(running.ended),
        Effect.catch((error) =>
          Effect.gen(function* () {
            const output = yield* running.said;
            const ended = Predicate.isTagged(error, "StreamFailed")
              ? error.message
              : describeEnding(
                  endingOf(program.file, yield* running.exited, output),
                );
            return yield* failed(ended, output);
          }),
        ),
        Effect.timeoutOrElse({
          duration: RESTORE_TIMEOUT_MILLIS,
          orElse: () =>
            Effect.flatMap(running.said, (output) =>
              failed(
                `CRIU did not finish restoring within ${RESTORE_TIMEOUT_MILLIS} ms`,
                output,
              ),
            ),
        }),
        Effect.tapError(() => Effect.ignore(running.terminate)),
      );
      yield* running.restoredAs(restored);
      return withSnapshot(running, Option.some(snapshot));
    }).pipe(Effect.provideContext(services));

  return RuntimeHost.of({ start, restore, unavailable });
});

/** Runs runtimes, which can be dumped where there is a CRIU. */
export const layer: Layer.Layer<
  RuntimeHost,
  Config.ConfigError,
  | Cgroup
  | ChildProcessSpawner.ChildProcessSpawner
  | FileSystem.FileSystem
  | Sandbox
> = Layer.effect(RuntimeHost, make);
