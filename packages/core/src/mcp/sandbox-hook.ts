import { Buffer } from "node:buffer";
import { rmSync } from "node:fs";
import net from "node:net";
import { getHeapStatistics } from "node:v8";
import { failureMessage } from "@bayma/core/failure";
import { removeTree } from "../remove-tree.ts";
import {
  filesClosed,
  markSandboxResumed,
  SandboxSaveOutlived,
  markSandboxSaved,
  resumesWithin,
  runningTimeout,
} from "../sandbox.ts";
import type { HeldStop } from "./held-stop.ts";
import type { SandboxSave } from "../session/model.ts";
import type { SessionManager } from "../session/session-manager.ts";
import {
  disconnectTelemetry,
  flushTelemetry,
  reconnectTelemetry,
} from "../telemetry/index.ts";
import { histogram, inSpan, report } from "../telemetry/record.ts";
import {
  MAX_STOP_REASON_BYTES,
  parseSandboxHookRequest,
  SANDBOX_HOOK_MODES,
  sandboxHookSocket,
  type SandboxHookRequest,
} from "./sandbox-hook-client.ts";

// The server's side of the sandbox hook (./sandbox-hook-client.ts).

/**
 * What the server does at a save and at a restore, while it is saved (see
 * ../sandbox.ts). A resume, after a save that left the sandbox running or
 * failed, takes nothing of it: the server's timeouts run on as they were.
 */
export interface SandboxHookHandlers {
  /**
   * Before the sandbox is saved, as the server is saved: put what sessions
   * committed on storage, so that falling back to their checkpoints loses
   * nothing, unless the save's host syncs the sandbox's filesystems itself
   * once it is answered (`hostSyncs`), and say what the save catches.
   */
  save: (options: { hostSyncs: boolean }) => Promise<SandboxSave>;
  /**
   * Once a save that ends the sandbox has what it catches, before the server
   * collects its own garbage: have the sessions' runtimes collect theirs,
   * and say how many did.
   */
  collect: () => Promise<number>;
  /**
   * Once a save that ends the sandbox has exported its telemetry, as the
   * server is about to answer it: end the connections the server keeps open
   * idle, which a sandbox restored from the save could not use, and whose
   * ends its server would otherwise read first, before the restore it is
   * asked. Connections in use, and the hook's, are left.
   */
  ending?: () => void;
  /**
   * After the sandbox was restored from what it saved at `savedAtMs`: its
   * connections to the outside are gone, and it may serve another host.
   */
  restore: (savedAtMs: number, stopReason?: string) => Promise<void>;
  /**
   * The stop the server holds for a save, if it holds stops: a restore lets
   * it go, a resume goes on with it, and `stop` goes on with it at once, or
   * with the next, where none is held yet.
   */
  stop?: Pick<HeldStop, "restored" | "resumed" | "goOn">;
}

/**
 * What a server does as its sandbox is saved: it syncs what sessions committed
 * to storage, unless the save's host syncs the sandbox's filesystems itself
 * once the server has answered it (`hostSyncs`), which a sync of the server's
 * own, a process it starts, would only repeat, its pages copied for the start
 * written again by the save; and says what the save catches.
 */
export async function saveSandboxServer(
  manager: Pick<SessionManager, "syncToStorage" | "sandboxSaving">,
  { hostSyncs }: { hostSyncs: boolean },
): Promise<SandboxSave> {
  if (!hostSyncs) await manager.syncToStorage();
  return manager.sandboxSaving();
}

/**
 * What a server does as its sandbox is restored from a save of `savedAtMs`:
 * it refuses the restore, by throwing, where the state directory has moved on
 * since the save, and then does nothing else of it, as the restore fails.
 * Otherwise it tells each live session's next exec how it came back, and why
 * the sandbox stopped where its host said (`stopReason`).
 */
export function restoreSandboxServer(
  manager: Pick<SessionManager, "assertSandboxRestorable" | "sandboxRestored">,
  savedAtMs: number,
  stopReason?: string,
): void {
  manager.assertSandboxRestorable();
  manager.sandboxRestored(savedAtMs, stopReason);
}

// A Unix socket's path is at most this many bytes long.
const MAX_SOCKET_PATH_BYTES = 107;
// The longest request the hook sends: its mode, a restore's reason the
// sandbox stopped after a space, and a newline.
const MAX_REQUEST_BYTES = 16 + MAX_STOP_REASON_BYTES;
// The hook sends its request as soon as it connects: a connection that has
// sent none within this long is closed.
const REQUEST_TIMEOUT_MS = 5_000;
// A save that no restore or resume follows within this much of the time the
// server runs, as when its host's checkpoint failed and it ran no resume, is
// given up on: no save takes this long.
const SAVE_EXPIRY_MS = 10 * 60_000;
// How long a save that ends the sandbox waits at the most for telemetry to
// export what it holds, which the sandbox's end would lose: its own span
// among it.
const TELEMETRY_FLUSH_TIMEOUT_MS = 1_000;

/** Seconds, from a save's few milliseconds to its bound. */
const HOOK_SECONDS = [
  0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30,
];

// A save that leaves the sandbox running, and the resume after it, are
// timed as metrics rather than as spans: a span is exported within seconds
// of its end, and what the export writes is in the next save, ~1.5 MiB of an
// idle session's; metrics go out on their own interval, saves or not.
const liveSaveDuration = histogram("bayma.sandbox.save.duration", {
  unit: "s",
  description:
    "How long the server took to ready a save that left its sandbox running, by outcome.",
  advice: { explicitBucketBoundaries: HOOK_SECONDS },
});
const resumeDuration = histogram("bayma.sandbox.resume.duration", {
  unit: "s",
  description:
    "How long the server took to run on after a save that left its sandbox running, by outcome.",
  advice: { explicitBucketBoundaries: HOOK_SECONDS },
});

/**
 * Runs `work`, recording how long it took in `duration`, with its outcome,
 * ok or failed, as `bayma.sandbox.outcome`.
 */
async function timed<T>(
  duration: ReturnType<typeof histogram>,
  work: () => Promise<T>,
): Promise<T> {
  const start = performance.now();
  let outcome = "failed";
  try {
    const done = await work();
    outcome = "ok";
    return done;
  } finally {
    duration.record((performance.now() - start) / 1000, {
      "bayma.sandbox.outcome": outcome,
    });
  }
}

/** The mode a request's line names, as the server's log says it: "request" where it names none it knows. */
function modeOf(line: string): string {
  const mode = line.split(" ", 1)[0];
  return (SANDBOX_HOOK_MODES as readonly string[]).includes(mode ?? "")
    ? mode!
    : "request";
}

/**
 * Hears the hook for the server whose state directory, which it holds the
 * lease of, is `stateDir`, the span `bayma.sandbox.<mode>` recording each
 * mode's work. Returns what stops it.
 */
export async function serveSandboxHook(
  stateDir: string,
  handlers: SandboxHookHandlers,
): Promise<() => Promise<void>> {
  const path = sandboxHookSocket(stateDir);
  if (Buffer.byteLength(path) > MAX_SOCKET_PATH_BYTES) {
    report(
      `bayma: no sandbox hook is served: its socket, ${path}, would be longer than a Unix socket's path may be`,
    );
    return async () => undefined;
  }
  // When the server last saved, while it is saved.
  let savedAtMs: number | undefined;
  // How many saves the server made: a save given up on is the last one.
  let saves = 0;
  // Whether the last save left the sandbox running, which its resume is
  // timed as.
  let leftRunning = false;
  // Whether the server was restored from a save its state directory had moved
  // on from.
  let outlived = false;
  // Whether `stop` was asked while the server was saved, which waits for it
  // to run on: a server restored from the save leaves it as its old pod's.
  let stopAsked = false;
  // One mode at a time, in the order they came.
  let tail: Promise<unknown> = Promise.resolve();
  const queue = <T>(work: () => Promise<T>): Promise<T> => {
    const done = tail.then(work);
    tail = done.catch(() => undefined);
    return done;
  };
  const resume = () => {
    savedAtMs = undefined;
    markSandboxResumed();
  };
  // The server runs on after a save, which failed or left the sandbox
  // running: the stop held goes on, as one asked meanwhile does.
  const runOn = () => {
    resume();
    handlers.stop?.resumed();
    if (stopAsked) {
      stopAsked = false;
      handlers.stop?.goOn(
        "sandbox-hook stop asked it to as the server was saved",
      );
    }
  };
  // Whether the server has said that it collects none of its garbage, as it
  // says once.
  let collectsNoneSaid = false;
  // Has the sessions' runtimes collect their garbage, then collects the
  // server's whole, as V8 does before it would run out of memory, in the
  // span bayma.sandbox.collect, which says how many runtimes did, and what
  // the server's heap committed before and after: as a save that ends the
  // sandbox is about to take their memory, which then holds none of the
  // pages the collections empty, ~15 MiB of a small session's image for the
  // server's, a quarter of a Bun session's. Never as a save leaves the
  // sandbox running: a collection rewrites the pages it moves, which the
  // next such save writes again, three or four times what it would. Node
  // exposes the collection to a server it runs with --expose-gc, as the
  // image's entrypoint does; without it, the server collects nothing of its
  // own, said once.
  const collectGarbage = () =>
    inSpan("bayma.sandbox.collect", {}, async (span) => {
      span.setAttribute(
        "bayma.sandbox.collect.runtimes",
        await handlers.collect(),
      );
      if (globalThis.gc === undefined) {
        if (!collectsNoneSaid)
          report(
            "bayma: a save that ends the sandbox collects none of the server's garbage: Node runs the server without --expose-gc",
          );
        collectsNoneSaid = true;
        return;
      }
      const before = getHeapStatistics().total_heap_size;
      globalThis.gc({
        type: "major",
        execution: "sync",
        flavor: "last-resort",
      });
      span.setAttributes({
        "bayma.server.heap.before": before,
        "bayma.server.heap.after": getHeapStatistics().total_heap_size,
      });
    });
  // What each mode answers, past its "ok": a save, what it caught.
  const handle = async (
    request: SandboxHookRequest,
  ): Promise<string | undefined> => {
    switch (request.mode) {
      case "save": {
        markSandboxSaved();
        let caught: SandboxSave;
        try {
          // No file is held open by work that would move on with it.
          const readying = async () => {
            await filesClosed();
            const saving = await handlers.save({
              hostSyncs: request.hostSyncs,
            });
            if (!request.leavesRunning) await collectGarbage();
            return saving;
          };
          leftRunning = request.leavesRunning;
          caught = request.leavesRunning
            ? await timed(liveSaveDuration, readying)
            : await inSpan(
                "bayma.sandbox.save",
                {
                  "bayma.sandbox.save.leaves_running": false,
                  "bayma.sandbox.save.host_syncs": request.hostSyncs,
                },
                readying,
              );
        } catch (error) {
          runOn();
          throw error;
        }
        if (!request.leavesRunning) {
          await flushTelemetry(TELEMETRY_FLUSH_TIMEOUT_MS);
          // None of the connections kept idle outlives the sandbox's end: a
          // server restored from the save would read their ends first.
          disconnectTelemetry();
          handlers.ending?.();
        }
        savedAtMs = Date.now();
        const save = ++saves;
        void resumesWithin(SAVE_EXPIRY_MS).then((resumed) => {
          if (resumed) return;
          void queue(async () => {
            // Saved again since, the server waits for that save's expiry;
            // restored from an outlived save, it waits for good.
            if (savedAtMs === undefined || saves !== save || outlived) return;
            report(
              `bayma: the server runs on, saved ${SAVE_EXPIRY_MS / 1000} s ago and neither restored nor resumed since`,
            );
            runOn();
          });
        });
        return JSON.stringify(caught);
      }
      case "restore": {
        // Whatever comes of the restore, the connections telemetry kept are
        // gone with the sandbox's old network, which would hold what it
        // exports next, this restore's span among it, until they timed out.
        reconnectTelemetry();
        const restoredFrom = savedAtMs;
        if (restoredFrom === undefined)
          throw new Error("the server was not saved, to be restored");
        try {
          await inSpan(
            "bayma.sandbox.restore",
            {
              "bayma.sandbox.saved.duration":
                (Date.now() - restoredFrom) / 1000,
            },
            () => handlers.restore(restoredFrom, request.stopReason),
          );
        } catch (error) {
          // Restored from a save its state directory has moved on from, the
          // server stays saved, for good: running on, it would write over what
          // is newer, as the sandbox the save was taken of did since.
          if (error instanceof SandboxSaveOutlived) {
            outlived = true;
            report(
              `bayma: the server stays saved, as the save it was restored from is outlived: ${error.message}`,
            );
            throw error;
          }
          // Restored all the same: a stop held or asked as it was saved was
          // its old pod's.
          stopAsked = false;
          resume();
          handlers.stop?.restored();
          throw error;
        }
        stopAsked = false;
        resume();
        handlers.stop?.restored();
        return undefined;
      }
      case "resume":
        if (leftRunning) await timed(resumeDuration, async () => runOn());
        else await inSpan("bayma.sandbox.resume", {}, async () => runOn());
        return undefined;
      case "stop":
        // Saved, the server waits to run on: going on with its stop now would
        // write over what the save caught.
        if (savedAtMs !== undefined) stopAsked = true;
        else handlers.stop?.goOn("sandbox-hook stop asked it to");
        return undefined;
    }
  };
  const server = net.createServer((socket) => {
    let request = Buffer.alloc(0);
    // A connection that sends nothing in time is closed, once the server has
    // read what came by then (runningTimeout): a restored server stops
    // running while its pages come in, and the hook's request may come
    // meanwhile.
    const sendsNothing = runningTimeout(
      () => socket.destroy(),
      REQUEST_TIMEOUT_MS,
    );
    socket.on("close", () => sendsNothing.clear());
    socket.on("data", (chunk: Buffer) => {
      request = Buffer.concat([request, chunk]);
      const end = request.indexOf("\n");
      if ((end === -1 ? request.length : end + 1) > MAX_REQUEST_BYTES) {
        socket.removeAllListeners("data");
        sendsNothing.clear();
        report("bayma: the sandbox hook's request was refused: it is too long");
        socket.end("the sandbox hook's request is too long\n");
        return;
      }
      if (end === -1) return;
      socket.removeAllListeners("data");
      // What the mode takes may take longer than a request may.
      sendsNothing.clear();
      const line = request.subarray(0, end).toString();
      queue(() => handle(parseSandboxHookRequest(line))).then(
        (answer) =>
          socket.end(answer === undefined ? "ok\n" : `ok ${answer}\n`),
        (error: unknown) => {
          // Said in the server's log too: a host may keep nothing of what
          // its hook was answered, as runsc keeps nothing of a hook's
          // output once it fails.
          const why = failureMessage(error);
          report(`bayma: the sandbox hook's ${modeOf(line)} failed: ${why}`);
          socket.end(`${why}\n`);
        },
      );
    });
    socket.on("error", () => socket.destroy());
  });
  // The lease on the state directory makes any socket left there a dead
  // server's.
  rmSync(path, { force: true });
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(path, () => {
      server.off("error", rejectListen);
      resolveListen();
    });
  });
  return () =>
    new Promise<void>((resolveClose) => {
      server.close(() => {
        // A cleanup, which says what it could not do and never stops the close.
        const failure = removeTree(path);
        if (failure)
          report(
            `bayma: could not remove the sandbox hook's socket ${path}: ${failureMessage(failure)}`,
          );
        resolveClose();
      });
    });
}
