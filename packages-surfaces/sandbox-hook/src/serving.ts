/** The server's side: what it does as its sandbox is saved and restored. */
import { failureMessage } from "@bayma/core/failure";
import { Sandbox } from "@bayma/sandbox";
import { type Sessions } from "@bayma/sessions";
import { report, Telemetry } from "@bayma/telemetry";
import { make as listen } from "@effect/platform-node/NodeSocketServer";
import {
  Clock,
  Duration,
  Effect,
  Exit,
  FiberHandle,
  FileSystem,
  Latch,
  Metric,
  Option,
  type Path,
  type PlatformError,
  Predicate,
  Ref,
  Scope,
  Semaphore,
} from "effect";
import { type Socket, type SocketServer } from "effect/socket";

import { type HeldStop } from "./held-stop.ts";
import {
  formatDone,
  HookRefused,
  type HookRequest,
  hookSocket,
  MAX_REQUEST_BYTES,
  MODES,
  parseRequest,
} from "./protocol.ts";

/** A Unix socket's path is at most this many bytes long. */
const MAX_SOCKET_PATH_BYTES = 107;

/**
 * The hook asks as soon as it connects: a connection that has asked nothing within this long is
 * closed. So is one that stays open this long after it was answered.
 */
const ASKS_WITHIN = Duration.seconds(5);

/**
 * A save that no restore or resume follows within this much of the time the server runs, as where its
 * host's checkpoint failed and it ran no resume, is given up on: no save takes this long.
 */
const SAVE_EXPIRES_AFTER = Duration.minutes(10);

/**
 * How long a save that ends the sandbox waits at the most for telemetry to export what it holds, which
 * the sandbox's end would lose: its own span among it.
 */
const FLUSHES_WITHIN = Duration.seconds(1);

/** Seconds, from a save's few milliseconds to its bound. */
const HOOK_SECONDS = [
  0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30,
];

/**
 * A save that leaves the sandbox running, and the resume after it, are timed as metrics rather than as
 * spans: a span is exported within seconds of its end, and what the export writes is in the next save,
 * ~1.5 MiB of an idle session's. Metrics go out on their own interval, saves or not.
 */
const liveSaveDuration = Metric.histogram("bayma.sandbox.save.duration", {
  description:
    "How long the server took to ready a save that left its sandbox running, by outcome.",
  boundaries: HOOK_SECONDS,
  attributes: { unit: "s" },
});
const resumeDuration = Metric.histogram("bayma.sandbox.resume.duration", {
  description:
    "How long the server took to run on after a save that left its sandbox running, by outcome.",
  boundaries: HOOK_SECONDS,
  attributes: { unit: "s" },
});

/** Records how long `work` took, and whether it did as it should. */
const timed = <A, E, R>(
  duration: typeof liveSaveDuration,
  work: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  Effect.gen(function* () {
    const from = yield* Clock.monotonicTimeNanos;
    return yield* Effect.onExit(work, (exit) =>
      Effect.flatMap(Clock.monotonicTimeNanos, (to) =>
        Metric.update(
          Metric.withAttributes(duration, {
            "bayma.sandbox.outcome": Exit.isSuccess(exit) ? "ok" : "failed",
          }),
          Number(to - from) / 1e9,
        ),
      ),
    );
  });

/** What a server collects of its own garbage: all of it. */
const collectOwn = Effect.sync(() => {
  Bun.gc(true);
});

// eslint-disable-next-line no-restricted-globals -- what this process's heap holds, no Effect says
const heapTotal = Effect.sync(() => process.memoryUsage().heapTotal);

/** What the server whose sandbox is saved has the hook do for it. */
export interface Hooked {
  /** The server's state directory, which it alone writes. */
  readonly stateDir: string;
  readonly sessions: Pick<
    Sessions["Service"],
    "assertRestorable" | "collectGarbage" | "restoredWithin" | "saving" | "sync"
  >;
  /**
   * Ends the connections the server keeps open idle, which a sandbox restored from the save could not
   * use, and whose ends its server would otherwise read first, before the restore it is asked. Those
   * in use are left.
   */
  readonly endIdle: Effect.Effect<void>;
  /** What else a restore asks of the server, whose clients lost their connections. */
  readonly restored: Effect.Effect<void, Error>;
  /** The stop it holds, if it holds stops. */
  readonly stop: Option.Option<Pick<HeldStop, "goOn" | "restored" | "resumed">>;
  /** Collects the server's own garbage. */
  readonly collectOwn?: Effect.Effect<void>;
}

/** Does `use` of the stop the server holds, where it holds stops. */
const withStop = (
  stop: Hooked["stop"],
  use: (held: Option.Option.Value<Hooked["stop"]>) => Effect.Effect<void>,
): Effect.Effect<void> =>
  Option.match(stop, { onNone: () => Effect.void, onSome: use });

/** Asks one mode of the server at a time, in the order they came: what it answers, past its "ok". */
const makeModes = ({
  sessions,
  endIdle,
  restored,
  stop,
  collectOwn: collect = collectOwn,
}: Hooked) =>
  Effect.gen(function* () {
    const sandbox = yield* Sandbox;
    const telemetry = yield* Telemetry;
    const one = yield* Semaphore.make(1);
    const expiring = yield* FiberHandle.make();
    // When the server last saved, while it is saved.
    const savedAt = yield* Ref.make(Option.none<number>());
    // Whether the last save left the sandbox running, which its resume is timed as.
    const wasLive = yield* Ref.make(false);
    // Whether the server was restored from a save its state directory had moved on from.
    const isOutlived = yield* Ref.make(false);
    // Whether a stop was asked while the server was saved, which waits for it to run on: a server
    // restored from the save leaves it as its old pod's.
    const isStopAsked = yield* Ref.make(false);

    const resume = Effect.andThen(
      Ref.set(savedAt, Option.none()),
      sandbox.resume,
    );
    // After a save that failed, or left the sandbox running: the stop held goes on, as one asked
    // meanwhile does.
    const runOn = Effect.gen(function* () {
      yield* resume;
      yield* withStop(stop, (held) => held.resumed);
      if (yield* Ref.getAndSet(isStopAsked, false)) {
        yield* withStop(stop, (held) =>
          held.goOn("sandbox-hook stop asked it to as the server was saved"),
        );
      }
    });

    /**
     * Has the sessions' runtimes collect their garbage, then collects the server's whole, as a save
     * that ends the sandbox is about to take their memory, which then holds none of the pages the
     * collections empty. Never as a save leaves the sandbox running: a collection rewrites pages,
     * which the next such save writes again, so bayma's image has Bun make none as the server idles
     * either (BUN_IDLE_GC_SECONDS).
     */
    const collectGarbage = Effect.gen(function* () {
      yield* Effect.annotateCurrentSpan(
        "bayma.sandbox.collect.runtimes",
        yield* sessions.collectGarbage,
      );
      const before = yield* heapTotal;
      yield* collect;
      yield* Effect.annotateCurrentSpan({
        "bayma.server.heap.before": before,
        "bayma.server.heap.after": yield* heapTotal,
      });
    }).pipe(Effect.withSpan("bayma.sandbox.collect"));

    const expire = Effect.gen(function* () {
      if (
        Option.isNone(yield* Ref.get(savedAt)) ||
        (yield* Ref.get(isOutlived))
      ) {
        return;
      }
      yield* report(
        `bayma: the server runs on, saved ${Duration.toSeconds(SAVE_EXPIRES_AFTER)} s ago and neither restored nor resumed since`,
      );
      yield* runOn;
    });

    const save = Effect.fnUntraced(function* ({
      leavesRunning,
      hostSyncs,
    }: Extract<HookRequest, { readonly mode: "save" }>) {
      yield* sandbox.save;
      yield* Ref.set(wasLive, leavesRunning);
      // What sessions committed goes to storage, so that falling back to their checkpoints loses
      // nothing, unless the host syncs the sandbox's filesystems itself once it is answered: a sync of
      // the server's own, a process it starts, would only repeat it, its pages copied for the start
      // written again by the save.
      const ready = Effect.gen(function* () {
        // No file is held open by work that would move on with it.
        yield* sandbox.filesClosed;
        yield* hostSyncs ? Effect.void : sessions.sync;
        const caught = yield* sessions.saving;
        yield* leavesRunning ? Effect.void : collectGarbage;
        return caught;
      });
      const caught = yield* (
        leavesRunning
          ? timed(liveSaveDuration, ready)
          : Effect.withSpan(ready, "bayma.sandbox.save", {
              attributes: {
                "bayma.sandbox.save.leaves_running": false,
                "bayma.sandbox.save.host_syncs": hostSyncs,
              },
            })
      ).pipe(Effect.onError(() => runOn));
      if (!leavesRunning) {
        yield* telemetry.flush(FLUSHES_WITHIN);
        // None of the connections kept idle outlives the sandbox's end: a server restored from the
        // save would read their ends first.
        yield* telemetry.disconnect;
        yield* endIdle;
      }
      yield* Ref.set(savedAt, Option.some(yield* Clock.currentTimeMillis));
      // A save after this one is given up on by itself.
      yield* FiberHandle.run(
        expiring,
        Effect.flatMap(
          sandbox.resumesWithin(Duration.toSeconds(SAVE_EXPIRES_AFTER)),
          (isResumed) =>
            isResumed ? Effect.void : Semaphore.withPermit(one, expire),
        ),
      );
      return Option.some(JSON.stringify(caught));
    });

    // A stop held or asked as the server was saved was its old pod's.
    const runOnRestored = Effect.gen(function* () {
      yield* Ref.set(isStopAsked, false);
      yield* resume;
      yield* withStop(stop, (held) => held.restored);
    });

    const restore = Effect.fnUntraced(function* (
      stopReason: Option.Option<string>,
    ) {
      // Whatever comes of the restore, the connections telemetry kept are gone with the sandbox's old
      // network, which would hold what it exports next, this restore's span among it, until they
      // timed out.
      yield* telemetry.reconnect;
      const from = yield* Effect.mapError(
        Effect.fromOption(yield* Ref.get(savedAt)),
        () =>
          new HookRefused({
            reason: "the server was not saved, to be restored",
          }),
      );
      const now = yield* Clock.currentTimeMillis;
      yield* sessions.assertRestorable.pipe(
        Effect.andThen(
          sessions.restoredWithin(from, Option.getOrUndefined(stopReason)),
        ),
        // Clients lost their connections, whatever their sessions were told.
        Effect.andThen(restored),
        Effect.withSpan("bayma.sandbox.restore", {
          attributes: {
            "bayma.sandbox.saved.duration": (now - from) / 1000,
          },
        }),
        Effect.matchEffect({
          onSuccess: () => runOnRestored,
          onFailure: (error) =>
            // Restored from a save its state directory has moved on from, the server stays saved, for
            // good: running on, it would write over what is newer, as the sandbox the save was taken
            // of did since.
            Predicate.isTagged(error, "SaveOutlived")
              ? Ref.set(isOutlived, true).pipe(
                  Effect.andThen(
                    report(
                      `bayma: the server stays saved, as the save it was restored from is outlived: ${error.message}`,
                    ),
                  ),
                  Effect.andThen(Effect.fail(error)),
                )
              : Effect.andThen(runOnRestored, Effect.fail(error)),
        }),
      );
      return Option.none<string>();
    });

    return (
      request: HookRequest,
    ): Effect.Effect<Option.Option<string>, Error> => {
      if (request.mode === "save") {
        return save(request);
      }
      if (request.mode === "restore") {
        return restore(request.stopReason);
      }
      return Effect.as(
        request.mode === "resume"
          ? Effect.flatMap(Ref.get(wasLive), (isLive) =>
              isLive
                ? timed(resumeDuration, runOn)
                : Effect.withSpan(runOn, "bayma.sandbox.resume"),
            )
          : // Saved, the server waits to run on: going on with its stop now would write over what the
            // save caught.
            Effect.flatMap(Ref.get(savedAt), (saved) =>
              Option.isSome(saved)
                ? Ref.set(isStopAsked, true)
                : withStop(stop, (held) =>
                    held.goOn("sandbox-hook stop asked it to"),
                  ),
            ),
        Option.none(),
      );
    };
  });

/** The mode a line names, as the server's log says it: "request" where it names none it knows. */
const modeOf = (line: string): string =>
  MODES.find((mode) => mode === line.split(" ", 1)[0]) ?? "request";

/** The line a connection asks with, none where it ends before it, or where it is too long. */
const readLine = (reader: Socket.Reader) =>
  Effect.gen(function* () {
    const decoder = new TextDecoder();
    const encoder = new TextEncoder();
    const chunks: Array<Uint8Array> = [];
    let length = 0;
    for (;;) {
      for (const chunk of yield* reader.pull) {
        const bytes = typeof chunk === "string" ? encoder.encode(chunk) : chunk;
        const end = bytes.indexOf(10);
        length += end === -1 ? bytes.length : end + 1;
        if (length > MAX_REQUEST_BYTES) {
          return Option.none<string>();
        }
        chunks.push(end === -1 ? bytes : bytes.subarray(0, end));
        if (end !== -1) {
          return Option.some(
            chunks
              .map((each) => decoder.decode(each, { stream: true }))
              .join(""),
          );
        }
      }
    }
  });

/**
 * Hears the hook for the server of `hooked.stateDir`, until the scope ends, the span
 * `bayma.sandbox.<mode>` recording each mode's work. As it ends, those who have asked are answered.
 */
export const serveHook = (
  hooked: Hooked,
): Effect.Effect<
  void,
  PlatformError.PlatformError | SocketServer.SocketServerError,
  FileSystem.FileSystem | Path.Path | Sandbox | Scope.Scope | Telemetry
> =>
  Effect.gen(function* () {
    const files = yield* FileSystem.FileSystem;
    const sandbox = yield* Sandbox;
    const path = yield* hookSocket(hooked.stateDir);
    if (new TextEncoder().encode(path).byteLength > MAX_SOCKET_PATH_BYTES) {
      yield* report(
        `bayma: no sandbox hook is served: its socket, ${path}, would be longer than a Unix socket's path may be`,
      );
      return;
    }
    const answer = yield* makeModes(hooked);

    const answerTo = (line: string): Effect.Effect<string> =>
      Effect.flatMap(parseRequest(line), answer).pipe(
        Effect.map(formatDone),
        // Said in the server's log too: a host may keep nothing of what its hook was answered, as
        // runsc keeps nothing of a hook's output once it fails.
        Effect.catch((error) => {
          const why = failureMessage(error);
          return Effect.as(
            report(`bayma: the sandbox hook's ${modeOf(line)} failed: ${why}`),
            `${why}\n`,
          );
        }),
      );

    // A connection that asks nothing in time is closed, once the server has read what came by then: a
    // restored server stops running while its pages come in, and the hook may ask meanwhile. What its
    // mode takes may take longer.
    const serve = Effect.fnUntraced(function* (socket: Socket.Socket) {
      const reader = yield* socket.reader;
      const writing = yield* Scope.make();
      const writer = yield* Scope.provide(socket.writer, writing);
      const asked = yield* Effect.raceFirst(
        Effect.asSome(readLine(reader)),
        Effect.as(sandbox.sleep(ASKS_WITHIN), Option.none()),
      );
      if (Option.isNone(asked)) {
        return;
      }
      const said = yield* Option.match(asked.value, {
        onNone: () =>
          Effect.as(
            report(
              "bayma: the sandbox hook's request was refused: it is too long",
            ),
            "the sandbox hook's request is too long\n",
          ),
        onSome: answerTo,
      });
      yield* writer.write(said);
      yield* Scope.close(writing, Exit.void);
      // Until the other side has read it all, and ended.
      yield* Effect.raceFirst(
        Effect.forever(reader.pull),
        sandbox.sleep(ASKS_WITHIN),
      );
    }, Effect.scoped);

    // The lease on the state directory makes any socket left there a dead server's.
    const remove = files.remove(path, { force: true });
    yield* remove;
    yield* Effect.addFinalizer(() =>
      Effect.catch(remove, (error) =>
        report(
          `bayma: could not remove the sandbox hook's socket ${path}: ${failureMessage(error)}`,
        ),
      ),
    );
    const server = yield* listen({ path, allowHalfOpen: true });
    const idle = yield* Latch.make(true);
    let open = 0;
    yield* Effect.forkScoped(
      server.run((socket) =>
        Effect.acquireUseRelease(
          Effect.sync(() => {
            open += 1;
            idle.closeUnsafe();
          }),
          // A connection that fails has no one left to answer.
          () => Effect.ignore(serve(socket)),
          () =>
            Effect.sync(() => {
              open -= 1;
              if (open === 0) {
                idle.openUnsafe();
              }
            }),
        ),
      ),
    );
    yield* Effect.addFinalizer(() => idle.await);
  });
