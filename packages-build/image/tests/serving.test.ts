/**
 * bayma as its users run it: its image, a fresh container for every server, so that a session that
 * keeps its live state from one to the next was restored from its process snapshot, and not made
 * again of its checkpoint.
 */
import { RUNTIME_IDS, type RuntimeId } from "@bayma/model";
import { fakeCollector } from "@bayma/telemetry/testing";
import { expect, slow } from "@bayma/testing";
import { type Session, told } from "@bayma/trial";
import {
  Duration,
  Effect,
  FileSystem,
  Option,
  Path,
  Schedule,
  Schema,
} from "effect";

import { RUNTIMES_LABEL } from "../src/index.ts";
import {
  docker,
  dockerSays,
  type Home,
  home,
  image,
  IN_IMAGE,
  SETTING_PIDS,
  SNAPSHOTTING,
  type Started,
} from "./container.ts";
import { MARKER } from "./marker.ts";
import { peer, PROBE } from "./peer.ts";

const WHY = "bayma is run in its image";
const WHOLE =
  "bayma: this session came back whole after the server it ran in stopped; its live state survived, but its network connections were closed, those over loopback too.";

slow(
  "doctor finds every runtime sound, and names what docker is to be given for process snapshots",
  WHY,
  Effect.gen(function* () {
    const place = yield* home;
    const asked = ["doctor", "--format", "json"];
    const without = yield* place.run(asked);
    expect({
      ...without,
      out: without.out
        .replace(/start \(.*EPERM.*\): .*;/u, "start: <why>;")
        .replace(/(?<=snapshot of )\d+/u, "<pid>"),
      // A home new to bayma is given its toolbelt first, which is told as it goes.
      err: without.err.replaceAll(/^bayma: .*toolbelt.*\n/gmu, ""),
    }).toEqual({
      code: 0,
      out: '{"schemaVersion":1,"status":"passed","runtimes":["bun","python","dotnet-script","rust","c","cpp","lean","go"],"processSnapshots":{"available":false,"reason":"process snapshot of <pid> failed:\\nCRIU could not start: <why>; run bayma\'s container with --cap-add CHECKPOINT_RESTORE --cap-add SYS_PTRACE --security-opt seccomp=unconfined"}}\n',
      err: "",
    });
    const given = yield* place.run(
      [...asked, "--runtime", "bun"],
      SNAPSHOTTING,
    );
    expect(given).toEqual({
      code: 0,
      out: '{"schemaVersion":1,"status":"passed","runtimes":["bun"],"processSnapshots":{"available":true}}\n',
      err: "",
    });
  }),
  IN_IMAGE,
);

/** Runs `code` in a new Python session of a server of `place`, `started` so. */
const inPython = (place: Home, code: string, started?: Started) =>
  Effect.scoped(
    Effect.gen(function* () {
      const server = yield* place.serve(started);
      const session = yield* server.create("python");
      return { id: session.id, came: told(yield* session.run(code)) };
    }),
  );

/** Runs `code` in the session `id` a server of `place` before left, then closes it: how it came back. */
const takenUp = (place: Home, id: string, code: string, started?: Started) =>
  Effect.scoped(
    Effect.gen(function* () {
      const server = yield* place.serve(started);
      const session = yield* server.takeUp(id);
      const came = told(yield* session.run(code));
      yield* session.close;
      return { came, said: yield* server.said };
    }),
  );

slow(
  "what a session runs writes no core file as it crashes, unless it raises its limit, and tini is the container's first process",
  WHY,
  Effect.gen(function* () {
    const place = yield* home;
    // The hard limit the container is given, which the image leaves as it is.
    const hard = yield* dockerSays(
      "run",
      "--rm",
      "--entrypoint=sh",
      yield* image,
      "-c",
      "ulimit -H -c",
    );
    const { came } = yield* inPython(
      place,
      `import resource
soft, hard = resource.getrlimit(resource.RLIMIT_CORE)
resource.setrlimit(resource.RLIMIT_CORE, (hard, hard))
raised = resource.getrlimit(resource.RLIMIT_CORE)[0] == hard
first = open("/proc/1/cmdline").read().split("\\0")[0]
(soft, "unlimited" if hard == resource.RLIM_INFINITY else str(hard), raised, first)`,
    );
    expect(came).toBe(`ok; (0, '${hard}', True, 'tini')`);
  }),
  IN_IMAGE,
);

const Spans = Schema.Struct({
  resourceSpans: Schema.Array(
    Schema.Struct({
      scopeSpans: Schema.Array(
        Schema.Struct({
          spans: Schema.Array(
            Schema.Struct({
              name: Schema.String,
              spanId: Schema.String,
              parentSpanId: Schema.optionalKey(Schema.String),
              attributes: Schema.optionalKey(
                Schema.Record(Schema.String, Schema.Json),
              ),
            }),
          ),
        }),
      ),
    }),
  ),
});

slow(
  "the server collects its garbage and its Bun sessions' as a save ends its sandbox, and never as one leaves it running",
  WHY,
  Effect.gen(function* () {
    const place = yield* home;
    const { url, sent } = yield* fakeCollector;
    const spansOf = (name: string) =>
      sent("/v1/traces").flatMap((each) =>
        Option.match(Schema.decodeUnknownOption(Spans)(each), {
          onNone: () => [],
          onSome: ({ resourceSpans }) =>
            resourceSpans
              .flatMap(({ scopeSpans }) => scopeSpans)
              .flatMap(({ spans }) => spans)
              .filter((span) => span.name === name),
        }),
      );
    // Its telemetry goes to the collector, over the network of this machine.
    const server = yield* place.serve({
      options: [
        "--network=host",
        `--env=OTEL_EXPORTER_OTLP_ENDPOINT=${url}`,
        "--env=OTEL_EXPORTER_OTLP_PROTOCOL=http/json",
        "--env=OTEL_BSP_SCHEDULE_DELAY=100",
      ],
    });
    // At its prompt, it collects with the server.
    const bun = yield* server.create("bun");
    yield* bun.run("1");
    // The hook as a host runs it in the server's container.
    for (const args of [
      ["save", "--leave-running"],
      ["resume"],
      ["save"],
      ["resume"],
    ]) {
      yield* dockerSays(
        "exec",
        server.container,
        "/opt/bayma/bayma",
        "sandbox-hook",
        ...args,
        "--state-dir",
        place.state,
      );
    }
    yield* Effect.sync(() => spansOf("bayma.sandbox.save").length > 0).pipe(
      Effect.repeat({
        until: (has) => has,
        schedule: Schedule.spaced("50 millis"),
        times: 200,
      }),
    );
    // The save that left the sandbox running is timed as a metric alone.
    const saves = spansOf("bayma.sandbox.save");
    expect(
      saves.map(
        ({ attributes }) => attributes?.["bayma.sandbox.save.leaves_running"],
      ),
    ).toEqual([false]);
    const collections = spansOf("bayma.sandbox.collect");
    expect(collections.map(({ parentSpanId }) => parentSpanId)).toEqual(
      saves.map(({ spanId }) => spanId),
    );
    const collected = collections[0]?.attributes ?? {};
    expect(collected["bayma.sandbox.collect.runtimes"]).toBe(1);
    const [before, after] = ["before", "after"].map((when) =>
      Number(collected[`bayma.server.heap.${when}`]),
    );
    expect(after).toBeLessThanOrEqual(before ?? Number.NaN);
  }),
  IN_IMAGE,
);

/** What is left of snapshots in the state of `place`. */
const snapshotsLeft = Effect.fnUntraced(function* ({ state }: Home) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return yield* fs.readDirectory(path.join(state, "snapshots"));
});

/** Creates a session of each of `runtimes` in a server of `place`, each left its marker: their ids. */
const marked = (
  place: Home,
  runtimes: ReadonlyArray<RuntimeId>,
  started?: Started,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const server = yield* place.serve(started);
      return yield* Effect.forEach(
        runtimes,
        Effect.fnUntraced(function* (runtime) {
          const session = yield* server.create(runtime);
          const { status } = yield* session.run(MARKER[runtime].leave);
          expect([runtime, status]).toEqual([runtime, "ok"]);
          return [runtime, session.id] as const;
        }),
      );
    }),
  );

slow(
  "a session of every runtime keeps its live state from server to server, again and again",
  WHY,
  Effect.gen(function* () {
    const place = yield* home;
    const sessions = yield* marked(place, RUNTIME_IDS);
    // The second restores what the first dumped, and the third what the second did of that.
    for (const finish of [
      () => Effect.void,
      (session: Session) => session.close,
    ]) {
      yield* Effect.scoped(
        Effect.gen(function* () {
          const server = yield* place.serve();
          for (const [runtime, id] of sessions) {
            const session = yield* server.takeUp(id);
            const { status, result } = yield* session.run(MARKER[runtime].read);
            expect([runtime, status, result?.trim()]).toEqual([
              runtime,
              "ok",
              "42",
            ]);
            yield* finish(session);
          }
        }),
      );
    }
    // A restored snapshot is deleted, and a closed session leaves nothing.
    expect(yield* snapshotsLeft(place)).toEqual([]);
  }),
  IN_IMAGE,
);

/** A release before this one. */
const RELEASED =
  "ghcr.io/eaucoin/bayma@sha256:8dbec5a86ef9767d12e8ad1bed4bbd9ec6e50782ee80bce874db69dda0785a61";

const Digests = Schema.fromJsonString(
  Schema.Record(Schema.Literals(RUNTIME_IDS), Schema.String),
);

/** The digest of each runtime of `of`, an image. */
const digestsOf = Effect.fnUntraced(function* (of: string) {
  return yield* Effect.flatMap(
    dockerSays(
      "image",
      "inspect",
      `--format={{index .Config.Labels "${RUNTIMES_LABEL}"}}`,
      of,
    ),
    Schema.decodeEffect(Digests),
  );
});

slow(
  "a session another version of bayma left comes back whole where its runtime is the same, and from its checkpoint, saying why, where it is not",
  WHY,
  Effect.gen(function* () {
    const place = yield* home;
    // Before its server is waited for, which is for a minute alone.
    yield* dockerSays("pull", "--quiet", RELEASED);
    const [here, there] = yield* Effect.all([
      digestsOf(yield* image),
      digestsOf(RELEASED),
    ]);
    // Lean's sessions are never snapshotted.
    const sessions = yield* marked(
      place,
      RUNTIME_IDS.filter((id) => id !== "lean"),
      { of: RELEASED },
    );
    yield* Effect.scoped(
      Effect.gen(function* () {
        const server = yield* place.serve();
        for (const [runtime, id] of sessions) {
          const session = yield* server.takeUp(id);
          const came = yield* session.run(MARKER[runtime].read);
          if (here[runtime] === there[runtime]) {
            expect([runtime, told(came)]).toEqual([
              runtime,
              `ok; 42; told ${JSON.stringify(WHOLE)}`,
            ]);
          } else {
            expect(came.notice).toContain("cannot be restored here");
          }
          yield* session.close;
        }
      }),
    );
    expect(yield* snapshotsLeft(place)).toEqual([]);
  }),
  IN_IMAGE,
);

slow(
  "a session restored from its process snapshot finds its connections closed, over loopback too, as it is told",
  WHY,
  Effect.gen(function* () {
    const place = yield* home;
    const held = yield* inPython(place, yield* peer);
    expect(held.came).toBe("ok; ('open', 'open')");
    const { came } = yield* takenUp(place, held.id, PROBE);
    expect(came).toBe(
      `ok; ('closed', 'closed'); told ${JSON.stringify(WHOLE)}`,
    );
  }),
  IN_IMAGE,
);

const Snapshotted = Schema.fromJsonString(
  Schema.Struct({
    status: Schema.String,
    processSnapshot: Schema.Struct({
      pid: Schema.Number,
      maxPid: Schema.Number,
      bootId: Schema.String,
    }),
  }),
);

/** The entry of the session `id` in the state of `place`: its file, what that says, and what of it is read. */
const entryOf = Effect.fnUntraced(function* ({ state }: Home, id: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = path.join(state, "sessions", `${id}.json`);
  const text = yield* fs.readFileString(file);
  const entry = yield* Schema.decodeEffect(Snapshotted)(text);
  return { file, text, ...entry };
});

slow(
  "a session comes back whole to a server whose own threads start where its processes would lie, had its server started them low",
  WHY,
  Effect.gen(function* () {
    const place = yield* home;
    // A thread of its own, so that its processes' PIDs are more than one.
    const { id } = yield* inPython(
      place,
      "import threading\nthreading.Thread(target=threading.Event().wait, daemon=True).start()\nmarker = 41",
    );
    const { processSnapshot } = yield* entryOf(place, id);
    // As far up as a container's first processes reach: the server's own threads, which start before
    // it can reserve any PID, take those that processes started that low need.
    const { came } = yield* takenUp(place, id, "marker + 1", {
      firstPid: Math.min(processSnapshot.pid, 1000),
    });
    expect(came).toBe(`ok; 42; told ${JSON.stringify(WHOLE)}`);
  }),
  IN_IMAGE,
);

/** A PID after a container's have climbed for days. */
const FAR = 3_000_000;

slow(
  "a session snapshotted with PIDs in the millions comes back whole to a server that starts at once, its PID counter left low",
  WHY,
  Effect.gen(function* () {
    const place = yield* home;
    // Set at once where the helper may write the counter, and not climbed to, which takes minutes.
    const set = yield* dockerSays(
      "run",
      "--rm",
      ...SNAPSHOTTING,
      ...SETTING_PIDS,
      "--entrypoint=sh",
      yield* image,
      "-c",
      `timeout 20 bayma-advance-pids ${FAR} && sh -c 'echo $$'`,
    );
    expect(set).toBe(String(FAR));
    const { id } = yield* inPython(place, "marker = 41", {
      firstPid: FAR,
      setsPids: true,
    });
    const { processSnapshot } = yield* entryOf(place, id);
    expect(processSnapshot.maxPid).toBeGreaterThanOrEqual(FAR);

    // A fresh container, its /proc/sys read-only and its counter low. A server that moved its counter
    // there a process a PID would serve after some four minutes.
    const [took, { came, said }] = yield* Effect.timed(
      takenUp(place, id, "marker + 1"),
    );
    expect(Duration.toSeconds(took)).toBeLessThan(60);
    expect(came).toBe(`ok; 42; told ${JSON.stringify(WHOLE)}`);
    expect(said).toContain(
      "1 process snapshot(s) lie further ahead of the PID counter than a start moves it",
    );
  }),
  IN_IMAGE,
);

slow(
  "the PID helper refuses a PID its namespace cannot reach, and leaves the counter where it was",
  WHY,
  Effect.gen(function* () {
    const { code, out, err } = yield* docker(
      "run",
      "--rm",
      "--entrypoint=sh",
      yield* image,
      "-c",
      [
        "before=$(sh -c 'echo $$')",
        "bayma-advance-pids $(cat /proc/sys/kernel/pid_max)",
        'echo "status $?"',
        "after=$(sh -c 'echo $$')",
        'echo "moved $((after - before))"',
      ].join("; "),
    );
    // By cat, the helper itself, and the shell that echoes `after`.
    expect([code, out]).toEqual([0, "status 1\nmoved 3\n"]);
    expect(err).toMatch(
      /^bayma-advance-pids: PID \d+ is not below this namespace's pid_max, \d+\n$/u,
    );
  }),
  IN_IMAGE,
);

slow(
  "a session snapshotted before the machine restarted comes back from its checkpoint",
  WHY,
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const place = yield* home;
    const { id } = yield* inPython(
      place,
      'marker = 41\nbayma_write_checkpoint({"marker": 41})',
    );
    // As if the machine had restarted since the snapshot was taken.
    const { file, text, status, processSnapshot } = yield* entryOf(place, id);
    expect(status).toBe("suspended");
    yield* fs.writeFileString(
      file,
      text.replaceAll(
        processSnapshot.bootId,
        "00000000-0000-0000-0000-000000000000",
      ),
    );
    const { came } = yield* takenUp(
      place,
      id,
      '("marker" in globals(), bayma_read_checkpoint()["marker"] + 1)',
    );
    expect(came).toStartWith("ok; (False, 42); told ");
  }),
  IN_IMAGE,
);

/** What an exec that came to hold more than its container's memory is told, and how what ran it ended. */
const killed = (ending: string): string =>
  `ran out of its memory (768Mi) and was killed by the kernel ${ending}`;

/** What the next is told. */
const startedAgain = (from: string): string =>
  `ran out of its container's memory (768Mi) and was killed by the kernel, so it was started again ${from}`;

slow(
  "a runtime the kernel kills for its memory, started fresh or restored, is said to have run out of its container's, and comes back",
  WHY,
  Effect.gen(function* () {
    const place = yield* home;
    // Limited, as a pod is, below what the runtime comes to hold, with no swap to hold it instead.
    const limited = { options: ["--memory=768m", "--memory-swap=768m"] };
    const hog =
      "held = bytearray(1024 << 20)\nfor at in range(0, len(held), 4096): held[at] = 1";

    const id = yield* Effect.scoped(
      Effect.gen(function* () {
        const server = yield* place.serve(limited);
        const fresh = yield* server.create("python");
        const ended = yield* fresh.run(hog);
        expect(ended.status).toBe("error");
        expect(ended.error).toContain(killed("(code=null, signal=SIGKILL)"));
        // Its only exec ended so, and it committed no checkpoint.
        const next = yield* fresh.run("1 + 1");
        expect(next.result).toBe("2");
        expect(next.notice).toContain(startedAgain("afresh"));
        yield* fresh.close;
        // One that holds what the stop snapshots, for the next server to restore.
        const kept = yield* server.create("python");
        yield* kept.run("marker = 41");
        return kept.id;
      }),
    );

    // CRIU restores it, and runs it. How what ran it ended is CRIU's own end, as its processes did, or
    // the kernel's SIGKILL too, where the server asks for memory while theirs is still being freed.
    const server = yield* place.serve(limited);
    const restored = yield* server.takeUp(id);
    expect((yield* restored.run("marker + 1")).result).toBe("42");
    const ended = yield* restored.run(hog);
    expect(ended.status).toBe("error");
    expect(
      ended.error
        ?.replace("(code=0, signal=none)", "<ended>")
        .replace("(code=null, signal=SIGKILL)", "<ended>"),
    ).toContain(killed("<ended>"));
    const next = yield* restored.run("1 + 1");
    expect(next.result).toBe("2");
    expect(next.notice).toContain(
      startedAgain("from its checkpoint committed at"),
    );
    yield* restored.close;
  }),
  IN_IMAGE,
);
