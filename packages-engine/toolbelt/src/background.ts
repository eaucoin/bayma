/** Installing the toolbelt while a server serves. */
import { failureMessage } from "@bayma/core/failure";
import {
  Cgroup,
  killedFirst,
  type MemoryKill,
  type Program,
  ranOutOf,
} from "@bayma/process";
import { Sandbox } from "@bayma/sandbox";
import { report } from "@bayma/telemetry";
import {
  Data,
  Duration,
  Effect,
  Fiber,
  Latch,
  Option,
  Predicate,
} from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

/** A toolbelt install running while bayma does other work. */
export interface ToolbeltInstall {
  /** Stops the install if it still runs, and waits until nothing it assembled is left. */
  readonly stop: Effect.Effect<void>;
}

/** How long after its install was killed the toolbelt is installed again. */
export const TOOLBELT_INSTALL_RETRY = Duration.seconds(60);

/** How the install's process ended. */
type End = Data.TaggedEnum<{
  NotStarted: { readonly reason: string };
  Exited: { readonly code: number };
  Killed: {
    readonly signal: string;
    readonly kill: Option.Option<MemoryKill>;
  };
  /** It was let go no further: to start again, where the server was saved, and not, where stopped. */
  Unfinished: { readonly again: boolean };
}>;
const End = Data.taggedEnum<End>();

const tell = (line: string) => report(line, {}, "Info");

/**
 * Installs the toolbelt as `installer` does, `bayma install-toolbelt` in the environment `env`, in a
 * process of its own, for as long as the scope lasts, while whoever asked goes on, as a server
 * serves its clients meanwhile: sessions run from the payload, and only what the runtime skills
 * load from the toolbelt waits for it. The process, not the server, holds what the copy reads and
 * writes, and the kernel kills it before the server as their cgroup runs out of memory (Cgroup): an
 * install killed so, or otherwise, is said, and runs again after `retry`. A save of the sandbox
 * stops it, as it would go on copying with files open, and it runs again once the server runs on,
 * restored or resumed; what it assembled beside the toolbelt, which no reader takes for it, the
 * next install removes. A failure is said, and no one's.
 */
export const installInBackground = Effect.fnUntraced(function* (
  installer: Program,
  env: Readonly<Record<string, string | undefined>>,
  retry: Duration.Duration = TOOLBELT_INSTALL_RETRY,
) {
  const cgroup = yield* Cgroup;
  const sandbox = yield* Sandbox;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const stopping = yield* Latch.make(false);

  const process = Effect.gen(function* () {
    const killedForMemory = yield* cgroup.watchKills;
    // It may have been stopped, or the server saved, meanwhile.
    if (stopping.isOpen()) {
      return End.Unfinished({ again: false });
    }
    if (yield* sandbox.isSaved) {
      return End.Unfinished({ again: true });
    }
    const { file, args } = killedFirst(installer);
    const child = yield* spawner.spawn(
      ChildProcess.make(file, args, {
        // Its telemetry is the server's: this span.
        env: { ...env, OTEL_SDK_DISABLED: "true" },
        extendEnv: false,
        detached: true,
        // It reports on the server's stderr, and writes nothing on its stdout, which a server over
        // stdio answers its client on.
        stdin: "ignore",
        stdout: "ignore",
        stderr: "inherit",
      }),
    );
    const saved = yield* Latch.make(false);
    yield* Effect.forkScoped(
      Effect.gen(function* () {
        yield* sandbox.saving;
        yield* saved.open;
        yield* Effect.ignore(child.kill({ killSignal: "SIGKILL" }));
      }),
    );
    // It removes what it assembled before it ends.
    yield* Effect.forkScoped(
      Effect.andThen(stopping.await, Effect.ignore(child.kill())),
    );
    const status = yield* child.exitStatus;
    if (Predicate.isTagged(status, "Signaled")) {
      return saved.isOpen()
        ? End.Unfinished({ again: true })
        : End.Killed({ signal: status.signal, kill: yield* killedForMemory });
    }
    return saved.isOpen() && status.code !== 0
      ? End.Unfinished({ again: true })
      : End.Exited({ code: status.code });
  }).pipe(
    Effect.scoped,
    Effect.catch((error) =>
      Effect.succeed(End.NotStarted({ reason: failureMessage(error) })),
    ),
  );

  /** The install, from its start: said first why it runs again, where it does. */
  const install = (again: Option.Option<string>): Effect.Effect<void> =>
    Effect.gen(function* () {
      const end = yield* sandbox.holdingFiles(
        Effect.suspend(() =>
          stopping.isOpen()
            ? Effect.succeed(End.Unfinished({ again: false }))
            : Effect.andThen(
                Option.match(again, {
                  onNone: () => Effect.void,
                  onSome: tell,
                }),
                process,
              ).pipe(Effect.withSpan("bayma.toolbelt.install")),
        ),
      );
      yield* ended(end);
    });

  const failed = (reason: string) =>
    tell(`bayma: installing the toolbelt failed: ${reason}`);
  const stopped = tell(
    "bayma: stopped installing the toolbelt, which the next start installs",
  );

  const ended = End.$match({
    NotStarted: ({ reason }) => failed(reason),
    Exited: ({ code }) => {
      if (code === 0) {
        return Effect.void;
      }
      return stopping.isOpen()
        ? stopped
        : failed(`its process exited with code ${code}`);
    },
    Killed: ({ signal, kill }) => {
      if (stopping.isOpen()) {
        return stopped;
      }
      const how =
        signal === "SIGKILL" && Option.isSome(kill)
          ? `${ranOutOf(kill.value)} and was killed by the kernel`
          : `was killed (${signal})`;
      return tell(
        `bayma: the toolbelt's install ${how}: it is installed again in ${Duration.toSeconds(retry)} s`,
      ).pipe(
        Effect.andThen(Effect.raceFirst(sandbox.sleep(retry), stopping.await)),
        Effect.andThen(
          install(Option.some("bayma: installing the toolbelt again")),
        ),
      );
    },
    Unfinished: ({ again }) =>
      again
        ? install(
            Option.some(
              "bayma: installing the toolbelt again, as the sandbox was saved while it installed",
            ),
          )
        : Effect.void,
  });

  const running = yield* Effect.forkScoped(install(Option.none()));
  const stop = Effect.andThen(
    stopping.open,
    Effect.asVoid(Fiber.await(running)),
  );
  yield* Effect.addFinalizer(() => stop);
  return { stop } satisfies ToolbeltInstall;
});
