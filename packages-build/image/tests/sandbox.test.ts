/**
 * bayma saved whole with the sandbox it runs in, and restored in another: every session with its live
 * state, its clients going on where they were.
 */
import { RUNTIME_IDS } from "@bayma/model";
import { expect, slow } from "@bayma/testing";
import { Effect, FileSystem, Path, Record, Schedule } from "effect";

import { dockerSays } from "./container.ts";
import { MARKER } from "./marker.ts";
import { peer, PROBE } from "./peer.ts";
import {
  doingAt,
  IDLE_TIMEOUT_MS,
  IN_SANDBOX,
  movingClient,
  rootSays,
  sandboxes,
  statusOf,
} from "./sandbox.ts";

const WHY = "a sandbox is saved and restored";
const CAME_WHOLE = "bayma: this session came back whole with bayma's sandbox";
/** How long the sandbox stays saved: longer than a client that asks nothing is kept. */
const SAVED_FOR_MS = IDLE_TIMEOUT_MS + 15_000;

slow(
  "saved whole and restored at another address, it goes on: its sessions, the exec that ran, its clients and its clocks",
  WHY,
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const place = yield* sandboxes;
    yield* place.token("first");
    const first = yield* place.run();
    const port = yield* first.port;
    const client = yield* movingClient(port, "first", place.directory);
    // Its stream is of the saved container, which its end closes.
    const { sessions, connected, running } = yield* Effect.scoped(
      Effect.gen(function* () {
        yield* client.stream;
        const made = yield* Effect.all(
          Record.map(MARKER, ({ leave }, runtime) =>
            Effect.gen(function* () {
              const session = yield* client.create(runtime);
              const { status } = yield* session.run(leave);
              expect([runtime, status]).toEqual([runtime, "ok"]);
              return session;
            }),
          ),
        );
        const holds = yield* client.create("python");
        expect((yield* holds.run(yield* peer)).result?.trim()).toBe(
          "('open', 'open')",
        );
        const busy = yield* client.create("bun");
        // Until the test lets it end, once it is restored.
        const exec = yield* busy.start(
          `while (!require("node:fs").existsSync("restored")) await Bun.sleep(100); 42`,
        );
        const { generation: _, ...doing } = yield* Effect.repeat(
          doingAt(port, "first"),
          {
            // It waits for its turn first.
            until: ({ execsQueued }) => execsQueued === 0,
            schedule: Schedule.spaced("20 millis"),
          },
        );
        expect(doing).toEqual({
          execsRunning: 1,
          execsQueued: 0,
          running: [{ sessionId: busy.id, execId: exec.id }],
          idleSinceMs: null,
        });
        return {
          sessions: made,
          connected: holds,
          running: exec,
        };
      }),
    );
    yield* sessions.bun.run("globalThis.savedAt = performance.now()");
    // One that holds no stream open, as a client between requests, is what the idle timeout closes.
    const idle = yield* movingClient(port, "first", place.directory);
    const address = yield* first.address;
    yield* place.save(first.id);
    yield* first.ended;
    yield* Effect.sleep(SAVED_FOR_MS);

    yield* place.token("second");
    const second = yield* place.restorable;
    // On a network of its own, as a pod restored elsewhere is: on the same one Docker would give it
    // the saved container's address again.
    yield* Effect.acquireRelease(
      dockerSays("network", "create", second.name),
      () =>
        Effect.ignore(
          Effect.andThen(
            dockerSays("rm", "--force", second.name),
            dockerSays("network", "rm", second.name),
          ),
        ),
    );
    yield* dockerSays("network", "disconnect", "bridge", second.name);
    yield* dockerSays("network", "connect", second.name, second.name);
    yield* second.restore;
    const next = yield* second.port;
    expect(yield* second.address).not.toBe(address);

    expect((yield* statusOf(next, "first")).status).toBe(401);
    yield* idle.moveTo(next, "second");
    expect(yield* idle.ping).toEqual({});
    yield* client.moveTo(next, "second");
    yield* client.stream;
    yield* fs.writeFileString(path.join(place.directory, "restored"), "");
    const finished = yield* running.ends;
    expect(finished.result?.trim()).toBe("42");
    expect(finished.notice).toStartWith(CAME_WHOLE);
    for (const runtime of RUNTIME_IDS) {
      const came = yield* sessions[runtime].run(MARKER[runtime].read);
      expect([runtime, came.status, came.result?.trim()]).toEqual([
        runtime,
        "ok",
        "42",
      ]);
      expect(came.notice).toStartWith(CAME_WHOLE);
    }
    // Go's host maps the plugins of its module still, and so they are on the disk: the server alone
    // removes them.
    const plugins = path.join(
      place.state,
      "scratch",
      sessions.go.id,
      "go/*/plugins/*.so",
    );
    const kept = yield* sessions.python.run(
      `import glob\nlen(glob.glob(${JSON.stringify(plugins)})) > 0`,
    );
    expect(kept.result?.trim()).toBe("True");
    // The clocks moved on by the time it stayed saved.
    const passed = yield* sessions.bun.run("performance.now() - savedAt");
    expect(Number(passed.result)).toBeGreaterThanOrEqual(SAVED_FOR_MS);
    // gVisor brought back its connection over loopback, and closed the one beyond the sandbox, whose
    // address the sandbox no longer has.
    const probed = yield* connected.run(PROBE);
    expect(probed.result?.trim()).toBe("('open', 'closed')");
    expect(probed.notice).toEndWith(
      " Its connections over loopback, within the sandbox, are as they were too, but those beyond it were closed, unless the sandbox came back at the same address and its host kept them.",
    );
    const { execsRunning, execsQueued } = yield* doingAt(next, "second");
    expect([execsRunning, execsQueued]).toEqual([0, 0]);
  }),
  IN_SANDBOX,
);

/** What a server says once its toolbelt is there. */
const INSTALLED = "bayma: installed the ";

/** A sandbox that has a session of `runtime` and was saved as it ran on, once it had said `once`. */
const savedLive = Effect.fnUntraced(function* (
  runtime: "bun" | "go",
  once: string,
) {
  const place = yield* sandboxes;
  yield* place.token("token");
  const first = yield* place.run();
  yield* first.says(once);
  const port = yield* first.port;
  const client = yield* movingClient(port, "token", place.directory);
  const session = yield* client.create(runtime);
  yield* session.run(MARKER[runtime].leave);
  yield* place.save(first.id, { leavesRunning: true });
  // It runs on, and serves its clients.
  const { generation } = yield* doingAt(port, "token");
  return { place, first, port, client, session, runtime, generation };
});

/**
 * Kills the sandbox, as a host that loses one does, with whatever it held since, and restores what was
 * saved of it. A server that is stopped keeps its sessions as it goes, which would move its state on
 * from what was saved.
 */
const killedThenRestored = Effect.fnUntraced(function* ({
  place,
  first,
  client,
  session,
  runtime,
}: Effect.Success<ReturnType<typeof savedLive>>) {
  yield* first.kill;
  const second = yield* place.restorable;
  yield* second.restore;
  yield* client.moveTo(yield* second.port, "token");
  const came = yield* session.run(MARKER[runtime].read);
  expect([came.status, came.result?.trim()]).toEqual(["ok", "42"]);
  return second;
});

for (const runtime of ["bun", "go"] as const) {
  slow(
    `saved live with a ${runtime} session, then killed, it comes back from the save`,
    WHY,
    Effect.gen(function* () {
      yield* killedThenRestored(yield* savedLive(runtime, INSTALLED));
    }),
    IN_SANDBOX,
  );
}

slow(
  "saved live while it installs the toolbelt, then killed, it comes back and installs it again",
  WHY,
  Effect.gen(function* () {
    const second = yield* killedThenRestored(
      yield* savedLive("bun", "bayma: installing the "),
    );
    yield* second.says(
      "bayma: installing the toolbelt again, as the sandbox was saved while it installed",
    );
    yield* second.says(INSTALLED);
  }),
  IN_SANDBOX,
);

slow(
  "saved live, and then having told a client of a change, it is not restored from that save, but starts afresh",
  WHY,
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const { place, first, port, session, generation } = yield* savedLive(
      "go",
      INSTALLED,
    );
    // The module the save caught Go's host mapping its plugins in.
    const scratch = path.join(place.state, "scratch", session.id, "go");
    const modules = Effect.map(rootSays("ls", scratch), (said) =>
      said.split("\n"),
    );
    const caught = yield* modules;
    expect(caught).toHaveLength(1);
    yield* session.start("for {\n}", 1000);
    yield* session.interrupt;
    expect((yield* doingAt(port, "token")).generation).toBeGreaterThan(
      generation,
    );
    // The host was started again, and the server removes what its last had once the state moved on.
    const left = yield* modules.pipe(
      Effect.repeat({
        until: (now) => !now.includes(caught[0] ?? ""),
        schedule: Schedule.spaced("100 millis"),
        times: 100,
      }),
    );
    expect(left).not.toContain(caught[0]);
    yield* first.kill;

    // runsc finds the module gone before bayma's own hook would refuse the restore.
    const second = yield* place.restorable;
    const refused = yield* Effect.flip(second.restore);
    expect(refused.message).toMatch(
      new RegExp(
        `failed to walk "[^"]*/scratch/${session.id}/go/[0-9]+-[0-9a-f]+"`,
        "u",
      ),
    );
    yield* second.start;
    // Started afresh, it knows no client of before, and the session comes of its checkpoint, which
    // keeps no variable.
    const client = yield* movingClient(
      yield* second.port,
      "token",
      place.directory,
    );
    const again = yield* client.takeUp(session.id);
    expect((yield* again.run(MARKER.go.read)).status).toBe("error");
  }),
  IN_SANDBOX,
);

/** How many bytes the state of a sandbox saved after `cells` cells of Go is. */
const stateAfter = (cells: number) =>
  Effect.scoped(
    Effect.gen(function* () {
      const place = yield* sandboxes;
      yield* place.token("token");
      const only = yield* place.run();
      const client = yield* movingClient(
        yield* only.port,
        "token",
        place.directory,
      );
      const session = yield* client.create("go");
      for (let cell = 0; cell < cells; cell += 1) {
        const { status } = yield* session.run(`var cell${cell} = ${cell}`);
        expect([cell, status]).toEqual([cell, "ok"]);
      }
      yield* place.save(only.id);
      return yield* place.stateBytes;
    }),
  );

slow(
  "a Go session's cells add nothing to the state of a save",
  WHY,
  Effect.gen(function* () {
    // Each is a plugin of two to four megabytes, which the host keeps mapped: one that was deleted
    // would be copied whole into the state of every save.
    const growth = (yield* stateAfter(100)) - (yield* stateAfter(1));
    expect(growth).toBeLessThan(32 * 1024 * 1024);
  }),
  IN_SANDBOX,
);

slow(
  "Go's host past the runtime memory budget is started again there too, where /proc says its memory in smaps alone",
  WHY,
  Effect.gen(function* () {
    const place = yield* sandboxes;
    yield* place.token("token");
    const only = yield* place.run("--runtime-memory-budget-mb", "96");
    const client = yield* movingClient(
      yield* only.port,
      "token",
      place.directory,
    );
    const session = yield* client.create("go");
    const grown = yield* session.run(`bayma_write_checkpoint(41)
var held = make([]byte, 256<<20)
for i := range held {
	held[i] = 1
}
os.Getpid()`);
    expect([grown.status, grown.notice]).toEqual(["ok", undefined]);
    const next = yield* session.run(`import "fmt"
var answer int
bayma_read_checkpoint(&answer)
fmt.Sprintf("%d %d", answer+1, os.Getpid())`);
    expect(next.notice?.replace(/hold \d+ MiB/u, "hold <many> MiB")).toBe(
      "bayma: this session's runtime came to hold <many> MiB more than it held as it started, past the server's runtime memory budget of 96 MiB, as it keeps each cell's plugin loaded, which Go never unloads, so it was started again from its checkpoint: only its checkpointed state survived, and the rest of its live state is gone.",
    );
    const [answer, pid] = (next.result ?? "")
      .replaceAll('"', "")
      .trim()
      .split(" ");
    expect(answer).toBe("42");
    expect(pid).not.toBe(grown.result?.trim());
    expect(yield* only.logs).not.toContain("says nothing of its memory");
  }),
  IN_SANDBOX,
);
