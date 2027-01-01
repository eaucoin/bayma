/**
 * A runtime's process, from its start to its end: what it prints, when it prompts, and how it is
 * written to, interrupted and terminated.
 */
import { failureMessage } from "@bayma/core/failure";
import {
  Cgroup,
  KILL_FIRST,
  killedFirst,
  type Program,
  signalGroup,
} from "@bayma/process";
import { Sandbox } from "@bayma/sandbox";
import {
  Bytes,
  Deferred,
  Duration,
  Effect,
  Fiber,
  Option,
  type PlatformError,
  Predicate,
  PubSub,
  Stream,
  SubscriptionRef,
} from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import {
  NotTerminated,
  ProbeTimedOut,
  PromptTimedOut,
  RuntimeEnded,
  type RuntimeGone,
  RuntimeKilledForMemory,
  RuntimeNeverPrompted,
  RuntimeNotStarted,
  StreamFailed,
} from "./errors.ts";
import { BLANK, hear, listening, plain, read } from "./prompts.ts";
import { type Probe, type RuntimeProfile, type Starting } from "./runtime.ts";

// How much of what it printed last is kept, and how much of that a failure's message holds.
const RECENT_BYTES = 256 * 1024;
const SAID_CHARACTERS = 4000;

const GRACEFUL_TERMINATION = "250 millis";
const FORCED_TERMINATION = Duration.seconds(5);

// Once a runtime has exited, what it wrote is read until its stdio fall quiet for an interval, and for
// no more intervals than these, which bound its session's end where a process it started holds them
// and writes on.
const DRAIN_INTERVAL = "50 millis";
const DRAIN_INTERVALS = 20;

// How long a runtime may take from its start to its first prompt, unless it says otherwise. Bun,
// Python and C prompt within half a second, and C++, which loads Clang to JIT its cells, within 0.9 s,
// and 2.3 s on a CI runner whose every CPU a hog holds busy; a sandbox just restored, which loads its
// memory and files as they are touched, is slower still, and has taken more than 5 s. A runtime that
// exits fails its start at once, so this bounds only one that runs on and never prompts: generous, so
// that no start a loaded machine merely slows fails. Time the server is saved is not counted.
const STARTUP = Duration.seconds(30);
const INTERRUPT = Duration.millis(1500);

/**
 * Runs a runtime, given as its arguments, killed first for memory, once it has written its stdio, as
 * the kernel names them, to descriptor 3, and closed that: the runtime, the same process, may move
 * them as it starts, as the Go host does, and what a snapshot hands new stdio in place of is what they
 * were. The names are read before `>&3` applies, which the shell does in its own descriptors.
 */
const RECORD_STDIO = `${KILL_FIRST}; printf '%s\\n' "$(readlink /proc/$$/fd/0)" "$(readlink /proc/$$/fd/1)" "$(readlink /proc/$$/fd/2)" >&3; exec 3>&-; exec "$0" "$@"`;

/** What comes of a runtime, in the order it did. */
export type RuntimeEvent =
  | { readonly _tag: "Ended"; readonly gone: RuntimeGone }
  | { readonly _tag: "Output"; readonly bytes: Uint8Array };

/** How a runtime is launched. */
export interface Launching {
  readonly starting: Starting;
  readonly program: Program;
  readonly env: Readonly<Record<string, string | undefined>>;
  /** Whether the stdio it starts with are to be noted, as a snapshot of it needs. */
  readonly recordStdio: boolean;
  /**
   * Whether the program is CRIU, restoring the session's tree, which it waits on and exits as it does:
   * with 0, as the kernel kills that.
   */
  readonly restoring: boolean;
}

const systemCode = (error: PlatformError.PlatformError): string => {
  const { cause } = error.reason;
  return Predicate.hasProperty(cause, "code") && typeof cause.code === "string"
    ? cause.code
    : "";
};

const streamReason = (error: PlatformError.PlatformError): string =>
  failureMessage(error.reason.cause ?? error);

/** What was printed last, up to a bound. */
const makeRecent = () => {
  const chunks: Array<Uint8Array> = [];
  let held = 0;
  return {
    add: (bytes: Uint8Array): void => {
      chunks.push(bytes);
      held += bytes.length;
      while (held - (chunks[0]?.length ?? 0) >= RECENT_BYTES) {
        held -= chunks.shift()?.length ?? 0;
      }
    },
    /** The end of it, for a failure's message. */
    said: (): string =>
      plain(new TextDecoder().decode(Bytes.concat(chunks)))
        .trim()
        .slice(-SAID_CHARACTERS),
  };
};

/** Starts a runtime, leading a process group of its own, so that it is one tree, signalled together. */
export const launch = Effect.fnUntraced(function* <E>(
  profile: RuntimeProfile<E>,
  { starting, program, env, recordStdio, restoring }: Launching,
) {
  const session = starting.sessionId;
  const cgroup = yield* Cgroup;
  const sandbox = yield* Sandbox;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

  // Counted as it starts, so no kill before it started is taken for its own.
  const killedForMemory = yield* cgroup.watchKills;
  // The kernel kills the session's processes before the server: this one, what it starts, and what
  // CRIU restores, which keeps the adjustment its snapshot caught.
  const run = recordStdio
    ? {
        file: "/bin/sh",
        args: ["-c", RECORD_STDIO, program.file, ...program.args],
      }
    : killedFirst(program);
  const child = yield* spawner
    .spawn(
      ChildProcess.make(run.file, run.args, {
        cwd: starting.cwd,
        env,
        extendEnv: true,
        detached: true,
        killSignal: "SIGKILL",
        stdin: { stream: "pipe", endOnDone: false },
        additionalFds: recordStdio ? { fd3: { type: "output" } } : {},
      }),
    )
    .pipe(
      Effect.mapError((error) => {
        const code = systemCode(error);
        return new RuntimeNotStarted({
          session,
          code,
          reason: code === "" ? error.message : `spawn ${run.file} ${code}`,
        });
      }),
    );

  // What it started lives on once it has exited of itself, until it is terminated, or its scope ends.
  const reref = yield* Effect.orDie(child.unref);
  yield* Effect.addFinalizer(() => Effect.ignore(reref));

  const events = yield* PubSub.unbounded<RuntimeEvent>();
  /** What it prints to its stdout, which its prompts and its answers come on. */
  const printed = yield* PubSub.unbounded<string>();
  const prompts = yield* SubscriptionRef.make(0);
  const gone = yield* Deferred.make<never, RuntimeGone>();
  const recent = makeRecent();
  /** Its root, which for a restored one is not the process started here. */
  let pid: number = child.pid;
  let chunksRead = 0;
  // Whether the server has sent it SIGKILL itself, as a termination does: such a death is never taken
  // for a kill for memory.
  let killed = false;
  let interrupting = false;

  const end = (error: RuntimeGone): Effect.Effect<void> =>
    Effect.suspend(() => {
      // An end that an interrupt caused is its asker's to answer for, and the interrupt is over once
      // it is told of the end.
      const asked = interrupting;
      return Effect.flatMap(Deferred.fail(gone, error), (first) =>
        first && !asked
          ? PubSub.publish(events, { _tag: "Ended", gone: error })
          : Effect.void,
      );
    }).pipe(Effect.uninterruptible);

  const reading = (stream: "stderr" | "stdout") => {
    const decoder = new TextDecoder();
    let screen = BLANK;
    return child[stream].pipe(
      Stream.runForEach((bytes) =>
        Effect.gen(function* () {
          chunksRead += 1;
          recent.add(bytes);
          yield* PubSub.publish(events, { _tag: "Output", bytes });
          if (stream === "stderr") {
            return;
          }
          const text = decoder.decode(bytes, { stream: true });
          screen = read(screen, text, profile.prompt);
          yield* PubSub.publish(printed, text);
          yield* screen.prompts === SubscriptionRef.getUnsafe(prompts)
            ? Effect.void
            : SubscriptionRef.set(prompts, screen.prompts);
        }),
      ),
      Effect.catch((error) =>
        end(new StreamFailed({ session, stream, reason: streamReason(error) })),
      ),
      Effect.forkScoped,
    );
  };
  const readers = [yield* reading("stdout"), yield* reading("stderr")];

  /** Waits for its stdio to have fallen quiet, or for long enough. */
  const quiet = (intervals: number): Effect.Effect<void> =>
    Effect.suspend(() => {
      const before = chunksRead;
      return Effect.andThen(
        Effect.sleep(DRAIN_INTERVAL),
        Effect.suspend(() =>
          chunksRead > before && intervals > 1
            ? quiet(intervals - 1)
            : Effect.void,
        ),
      );
    });

  const exited = Effect.orDie(child.exitStatus);
  yield* Effect.gen(function* () {
    const status = yield* exited;
    // A process the runtime started holds its stdio for as long as it lives, and they end only with
    // it: the session ends instead once what the runtime wrote before it exited, an exec's output
    // among it, is read.
    yield* Effect.raceFirst(Fiber.awaitAll(readers), quiet(DRAIN_INTERVALS));
    const how = Predicate.isTagged(status, "Signaled")
      ? { code: Option.none(), signal: Option.some(status.signal) }
      : { code: Option.some(status.code), signal: Option.none() };
    const kill =
      !killed && (restoring || Option.contains(how.signal, "SIGKILL"))
        ? yield* killedForMemory
        : Option.none();
    if (Option.isNone(kill)) {
      return yield* end(new RuntimeEnded({ session, ...how }));
    }
    // Said once the kernel has freed what it held, so that its session's runtime started again is not
    // what the kernel kills meanwhile.
    yield* cgroup.freed;
    return yield* end(
      new RuntimeKilledForMemory({
        session,
        ...how,
        limit: kill.value.limit,
      }),
    );
  }).pipe(Effect.forkScoped);

  let stdio = Option.none<ReadonlyArray<string>>();
  if (recordStdio) {
    // Unrecorded stdio only make the session's snapshot fail.
    yield* Stream.mkString(Stream.decodeText(child.getOutputFd(3))).pipe(
      Effect.map((recorded) => {
        stdio = Option.some(recorded.split("\n").filter(Boolean));
      }),
      Effect.ignore,
      Effect.forkScoped,
    );
  }

  const ended = Deferred.await(gone);
  const isGone = Deferred.isDone(gone);
  const whileItRuns = <A, F, R>(effect: Effect.Effect<A, F, R>) =>
    Effect.raceFirst(ended, effect);

  const send = (bytes: Uint8Array) =>
    Stream.run(Stream.make(bytes), child.stdin).pipe(
      Effect.catch((error) =>
        Effect.andThen(
          end(
            new StreamFailed({
              session,
              stream: "stdin",
              reason: streamReason(error),
            }),
          ),
          ended,
        ),
      ),
    );
  const write = Effect.fnUntraced(function* (data: Uint8Array | string) {
    const bytes =
      typeof data === "string" ? new TextEncoder().encode(data) : data;
    const last = bytes.length - 1;
    if (
      profile.lineSubmitDelay === undefined ||
      last < 1 ||
      bytes[last] !== 0x0a
    ) {
      return yield* send(bytes);
    }
    yield* send(bytes.subarray(0, last));
    yield* Effect.sleep(profile.lineSubmitDelay);
    return yield* send(bytes.subarray(last));
  }, whileItRuns);

  /** Waits for it to have prompted more often than `seen`, for no longer than `within`. */
  const promptedPast = (seen: number, within: Duration.Duration) =>
    SubscriptionRef.changes(prompts).pipe(
      Stream.takeUntil((count) => count > seen),
      Stream.runDrain,
      whileItRuns,
      Effect.mapError(
        (error) =>
          new RuntimeNeverPrompted({ gone: error, said: recent.said() }),
      ),
      Effect.raceFirst(
        Effect.andThen(
          sandbox.sleep(within),
          new PromptTimedOut({ session, millis: Duration.toMillis(within) }),
        ),
      ),
    );

  /**
   * Writes the line `make` makes of a fresh nonce to it at its prompt, and waits for it to print what
   * the probe expects and prompt again, until `timeout` ends.
   */
  const probe = (
    make: (nonce: string) => Probe,
    timeout: Effect.Effect<void>,
  ) =>
    Effect.gen(function* () {
      const { input, expectedOutput } = make(crypto.randomUUID());
      const heard = yield* PubSub.subscribe(printed);
      const answered = Stream.fromSubscription(heard).pipe(
        Stream.scan(
          () => listening(expectedOutput),
          (hearing, text) => hear(hearing, text, profile.prompt),
        ),
        Stream.takeUntil((hearing) => hearing.answered),
        Stream.runDrain,
      );
      yield* Effect.all([write(input), whileItRuns(answered)], {
        concurrency: "unbounded",
      }).pipe(
        Effect.raceFirst(
          Effect.andThen(timeout, new ProbeTimedOut({ session })),
        ),
      );
    }).pipe(Effect.scoped);

  const signal = (name: "SIGINT" | "SIGKILL" | "SIGTERM") =>
    Effect.suspend(() => {
      killed ||= name === "SIGKILL";
      return signalGroup(pid, name);
    });
  const exitsWithin = (duration: Duration.Input) =>
    Effect.map(Effect.timeoutOption(exited, duration), Option.isSome);

  const interrupt = (within: Duration.Input = INTERRUPT) =>
    Effect.acquireUseRelease(
      Effect.sync(() => {
        interrupting = true;
      }),
      () =>
        Effect.gen(function* () {
          const seen = SubscriptionRef.getUnsafe(prompts);
          const limit = Duration.fromInputUnsafe(within);
          yield* profile.interrupt === "sigint"
            ? signal("SIGINT")
            : write("\u0003");
          yield* promptedPast(seen, limit);
          yield* profile.interruptProbe === undefined
            ? Effect.void
            : probe(profile.interruptProbe, sandbox.sleep(limit));
          return (yield* isGone) ? "recycle" : "soft";
        }).pipe(Effect.orElseSucceed(() => "recycle" as const)),
      () =>
        Effect.sync(() => {
          interrupting = false;
        }),
    );

  const terminate = Effect.gen(function* () {
    if (!(yield* Effect.orDie(child.isRunning))) {
      // What it started may hold its stdio still: that goes too. Its group keeps the runtime's PID as
      // long as any of it lives.
      yield* readers.every((reader) => reader.pollUnsafe() !== undefined)
        ? Effect.void
        : signal("SIGKILL");
      return;
    }
    yield* signal("SIGTERM");
    yield* exitsWithin(GRACEFUL_TERMINATION);
    // Whatever the session started goes with it.
    yield* signal("SIGKILL");
    // A restored session's CRIU exits once its tree has; it goes too.
    yield* Effect.ignore(signalGroup(child.pid, "SIGKILL"));
    yield* (yield* exitsWithin(FORCED_TERMINATION))
      ? Effect.void
      : new NotTerminated({
          session,
          millis: Duration.toMillis(FORCED_TERMINATION),
        });
  });

  return {
    session,
    /** What comes of it from now on. */
    events: PubSub.subscribe(events),
    /** Fails, as it is no more, once it is. */
    ended,
    isGone,
    exited,
    exitsWithin,
    /** The PID of its root, which leads the group its processes are of. */
    pid: Effect.sync(() => pid),
    /** It is the process that CRIU restored, and no longer CRIU. */
    restoredAs: (root: number) =>
      Effect.sync(() => {
        pid = root;
      }),
    /** The stdio it was started with, as the kernel names them, where they were recorded. */
    stdio: Effect.sync(() => stdio),
    said: Effect.sync(recent.said),
    /** How often it has prompted. */
    prompts: SubscriptionRef.get(prompts),
    write,
    /** Waits for it to have prompted at all. */
    prompted: (within: Duration.Input = profile.startup ?? STARTUP) =>
      Effect.gen(function* () {
        if (SubscriptionRef.getUnsafe(prompts) === 0) {
          yield* promptedPast(0, Duration.fromInputUnsafe(within));
          yield* Effect.sleep("10 millis");
        }
      }),
    /**
     * Interrupts what it runs: softly, where it then prompts and answers as before, or not at all, for
     * it to be recycled.
     */
    interrupt: (within?: Duration.Input) =>
      profile.interrupt === "recycle"
        ? Effect.succeed("recycle" as const)
        : interrupt(within),
    /**
     * Has it, idle at its prompt, collect its garbage whole, within a time that runs on while the
     * server is saved, as it is asked for then.
     */
    collectGarbage: (within: Duration.Input) =>
      profile.garbageProbe === undefined
        ? Effect.void
        : probe(profile.garbageProbe, Effect.sleep(within)),
    /** Ends it, and whatever it started. */
    terminate,
  };
});
export type Running = Effect.Success<ReturnType<typeof launch>>;
