/** A server that hears the hook, and what it was asked. */
import { Sandbox, layer as sandboxLayer } from "@bayma/sandbox";
import { Telemetry } from "@bayma/telemetry";
import { makeNet } from "@effect/platform-node/NodeSocket";
import { Effect, FileSystem, Option } from "effect";

import {
  askServer,
  type HeldStop,
  type Hooked,
  type HookRequest,
  hookSocket,
  serveHook,
} from "../src/index.ts";

/** What a save of a test's catches. */
export const CAUGHT = {
  generation: 7,
  running: [{ sessionId: "sess_a", execId: "exec_b" }],
};

/** What a test has the server do, besides saying that it was asked to. */
interface Doing {
  saving: Hooked["sessions"]["saving"];
  assertRestorable: Hooked["sessions"]["assertRestorable"];
  /** What is waited for before what the sessions committed is on storage. */
  syncing: Effect.Effect<void>;
}

/** A server of a directory of its own, which says what it is asked, and whether it is saved then. */
export const hearing = Effect.gen(function* () {
  const calls: Array<string> = [];
  const sandbox = yield* Sandbox;
  const files = yield* FileSystem.FileSystem;
  const call = (what: string) =>
    Effect.map(sandbox.isSaved, (isSaved) => {
      calls.push(`${what}, ${isSaved ? "saved" : "running"}`);
    });
  const doing: Doing = {
    saving: Effect.succeed(CAUGHT),
    assertRestorable: Effect.void,
    syncing: Effect.void,
  };
  // A directory's path is short enough for a socket's wherever the tests keep theirs.
  const stateDir = yield* files.makeTempDirectoryScoped({
    directory: "/tmp",
    prefix: "hook-",
  });
  const stop: Omit<HeldStop, "begin"> = {
    goOn: (reason) => call(`stop goes on, as ${reason}`),
    restored: call("stop let go"),
    resumed: call("stop resumed"),
  };
  yield* serveHook({
    stateDir,
    sessions: {
      sync: Effect.andThen(
        Effect.suspend(() => doing.syncing),
        call("synced"),
      ),
      saving: Effect.tap(
        Effect.suspend(() => doing.saving),
        () => call("caught"),
      ),
      collectGarbage: Effect.as(call("runtimes collected"), 2),
      assertRestorable: Effect.suspend(() => doing.assertRestorable),
      restoredWithin: (atMs, reason) =>
        call(
          `restored${atMs > 0 ? "" : " from no time"}${reason === undefined ? "" : `, stopped as ${reason}`}`,
        ),
    },
    endIdle: call("idle ended"),
    restored: call("clients told"),
    stop: Option.some(stop),
    collectOwn: call("collected its own"),
  }).pipe(
    Effect.provideService(Telemetry, {
      flush: () => call("flushed"),
      disconnect: call("disconnected"),
      reconnect: call("reconnected"),
      observe: () => Effect.void,
    }),
  );
  return {
    stateDir,
    calls,
    doing,
    sandbox,
    /** Has the hook ask `request`. */
    ask: (request: HookRequest) => askServer(stateDir, request),
  };
}).pipe(Effect.provide(sandboxLayer));

/** The modes as a host asks them most often. */
export const SAVE = {
  mode: "save",
  leavesRunning: false,
  hostSyncs: false,
} as const;
export const LIVE_SAVE = { ...SAVE, leavesRunning: true } as const;
export const RESTORE = { mode: "restore", stopReason: Option.none() } as const;
export const RESUME = { mode: "resume" } as const;

/** What the server of `stateDir` answers `text`, sent as it is. */
export const answered = (stateDir: string, text: string) =>
  Effect.scoped(
    Effect.gen(function* () {
      const socket = yield* makeNet({ path: yield* hookSocket(stateDir) });
      const reader = yield* socket.reader;
      const writer = yield* socket.writer;
      yield* writer.write(text);
      const heard: Array<string> = [];
      yield* reader.pull.pipe(
        Effect.map((chunks) => {
          for (const chunk of chunks) {
            heard.push(
              typeof chunk === "string"
                ? chunk
                : new TextDecoder().decode(chunk),
            );
          }
        }),
        Effect.forever,
        Effect.ignore,
      );
      return heard.join("");
    }),
  );
