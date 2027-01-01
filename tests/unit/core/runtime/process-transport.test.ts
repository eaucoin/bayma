import { expect, live, promised, slow } from "@bayma/testing";
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  AdvanceFailed,
  ProcessTransport,
  SESSION_PID_FLOOR,
  snapshotterOf,
  type ProcessSnapshotter,
} from "@bayma/engine";
import { Effect, Option } from "effect";
import { UNASKED_SNAPSHOTTER } from "../../../support/fake-transport.ts";
import { withTempDir } from "../../../support/temp.ts";

live(
  "process transport rejects invalid line-submit delays",
  promised(() => {
    expect(
      () =>
        new ProcessTransport({
          platformId: "test",
          promptRe: /READY>/g,
          lineSubmitDelayMs: -1,
          command: () => ({ file: process.execPath, args: [] }),
        }),
    ).toThrow("line submit delay must be a non-negative integer");
  }),
);

live(
  "a transport offers process snapshots only where it has a snapshotter",
  promised(() => {
    const config = {
      platformId: "test",
      promptRe: /READY>/g,
      command: () => ({ file: process.execPath, args: [] }),
    };
    const snapshotter = snapshotterOf({
      criu: "/opt/criu",
      advancePids: "/opt/advance-pids",
    });

    expect(
      new ProcessTransport({ ...config, snapshotter }).snapshots,
    ).toBeDefined();
    expect(
      new ProcessTransport({ ...config, snapshotter: null }).snapshots,
    ).toBeUndefined();
    expect(
      new ProcessTransport({ ...config, snapshots: false, snapshotter })
        .snapshots,
    ).toBeUndefined();
  }),
);

/**
 * A snapshotter that notes, in `steps`, its finding of whether it can dump
 * here, which it cannot if `unavailable` is given, the PIDs it is asked past,
 * and each check of the counter. Its advances fail with `failure`, and end
 * once `advanced` does; its checks find the counter past the floor as `past`
 * says, in turn, and then always.
 */
function pidAdvancingSnapshotter(
  steps: string[],
  {
    unavailable,
    failure,
    advanced,
    past = [],
  }: {
    unavailable?: string;
    failure?: string;
    advanced?: Promise<void>;
    past?: boolean[];
  } = {},
): ProcessSnapshotter {
  return {
    ...UNASKED_SNAPSHOTTER,
    unavailable: Effect.runSync(
      Effect.cached(
        Effect.sync(() => {
          steps.push("dump");
          return Option.fromUndefinedOr(unavailable);
        }),
      ),
    ),
    counter: Effect.sync(() => {
      steps.push("check");
      return Option.some({
        last: (past.shift() ?? true) ? SESSION_PID_FLOOR : 0,
        max: 4_194_304,
      });
    }),
    advancePast: (pid) =>
      Effect.gen(function* () {
        steps.push(`past ${pid}`);
        yield* Effect.promise(async () => advanced);
        if (failure !== undefined)
          yield* new AdvanceFailed({ past: pid, reason: failure });
      }),
  };
}

/** A transport whose runtime, a shell, prompts once; it notes its steps. */
function promptingTransport(
  steps: string[],
  snapshotter: ProcessSnapshotter,
): ProcessTransport {
  return new ProcessTransport({
    platformId: "test",
    promptRe: /READY> /g,
    prepare: async () => {
      steps.push("prepare");
    },
    command: () => {
      steps.push("start");
      return { file: "/bin/sh", args: ["-c", 'printf "READY> "; sleep 30'] };
    },
    snapshotter,
  });
}

/** Start each of `sessionIds` in `transport`, one after another. */
async function startEach(
  transport: ProcessTransport,
  sessionIds: string[],
): Promise<void> {
  for (const sessionId of sessionIds)
    await transport.waitForInitialPrompt(
      await transport.startSession({
        sessionId,
        title: sessionId,
        cwd: process.cwd(),
        cols: 80,
        rows: 24,
        scratchDir: tmpdir(),
      }),
    );
}

const floor = SESSION_PID_FLOOR;

live(
  "runtimes starting together wait on one advance past the floor, the event loop running on meanwhile",
  promised(async () => {
    const steps: string[] = [];
    let advance!: () => void;
    const advanced = new Promise<void>((resolve) => (advance = resolve));
    const snapshotter = pidAdvancingSnapshotter(steps, {
      advanced,
      past: [false],
    });
    const transports = [
      promptingTransport(steps, snapshotter),
      promptingTransport(steps, snapshotter),
    ];
    try {
      const started = Promise.all([
        startEach(transports[0]!, ["sess_together_first"]),
        startEach(transports[1]!, ["sess_together_second"]),
      ]);
      while (!steps.includes(`past ${floor}`)) await sleep(5);
      // A timer fires while the advance is under way, and no runtime starts.
      await sleep(20);
      expect(steps.filter((step) => step === "start")).toEqual([]);
      advance();
      await started;

      expect(steps.filter((step) => step === `past ${floor}`)).toHaveLength(1);
      expect(steps.filter((step) => step === "start")).toHaveLength(2);
    } finally {
      await Promise.all(transports.map((transport) => transport.shutdown()));
    }
  }),
);

slow(
  "stale transport handles cannot affect a replacement child",
  "a process is started",
  promised(async () => {
    const transport = new ProcessTransport({
      platformId: "test",
      promptRe: /(?:^|[\r\n])READY> /g,
      command: () => ({
        file: process.execPath,
        args: [
          "-e",
          'process.stdout.write("READY> "); setInterval(() => {}, 1_000)',
        ],
      }),
    });
    const input = {
      sessionId: "sess_recycled",
      title: "recycled",
      cwd: process.cwd(),
      cols: 80,
      rows: 24,
      scratchDir: tmpdir(),
    };
    const staleHandle = await transport.startSession(input);
    await transport.waitForInitialPrompt(staleHandle);
    await expect(transport.startSession(input)).rejects.toThrow(
      "transport session sess_recycled already exists",
    );
    await transport.terminate(staleHandle);

    const replacementHandle = await transport.startSession(input);
    try {
      await transport.waitForInitialPrompt(replacementHandle);
      await transport.terminate(staleHandle);

      expect(() => process.kill(replacementHandle.pid, 0)).not.toThrow();
      expect(() => transport.promptCount(staleHandle)).toThrow(
        "unknown or stale transport session sess_recycled",
      );
      expect(transport.promptCount(replacementHandle)).toBeGreaterThan(0);
    } finally {
      await transport.terminate(replacementHandle);
    }
  }),
);

live(
  "a runtime the kernel kills for its memory, as the server's cgroup counts a kill since it started, says so, with the cgroup's limit where it has one; one killed otherwise, or under a cgroup it cannot read, as it was",
  promised(async () => {
    await withTempDir(async (root) => {
      // Cgroups of the test's own, limited and not, each counting two kills.
      const limited = join(root, "limited");
      const unlimited = join(root, "unlimited");
      for (const [dir, max] of [
        [limited, String(1536 * 2 ** 20)],
        [unlimited, "max"],
      ] as const) {
        mkdirSync(dir);
        writeFileSync(join(dir, "memory.events"), "oom 0\noom_kill 2\n");
        writeFileSync(join(dir, "memory.max"), `${max}\n`);
      }
      // A runtime that counts its cgroup's kills at `kills`, then is killed.
      const killed = async (
        sessionId: string,
        cgroupDir: string,
        kills: number,
      ) => {
        const transport = new ProcessTransport({
          platformId: "test",
          promptRe: /(?:^|[\r\n])READY> /g,
          startupTimeoutMs: 2_000,
          command: () => ({
            file: "/bin/sh",
            args: [
              "-c",
              `printf 'oom 1\\noom_kill ${kills}\\n' > '${join(cgroupDir, "memory.events")}' 2>/dev/null; kill -9 $$`,
            ],
          }),
          snapshots: false,
          cgroupDir,
        });
        const handle = await transport.startSession({
          sessionId,
          title: "killed",
          cwd: process.cwd(),
          cols: 80,
          rows: 24,
          scratchDir: tmpdir(),
        });
        try {
          return await transport.waitForInitialPrompt(handle).then(
            () => "it prompted",
            // Its name too, as the session manager tells a kill for memory by it.
            (error: unknown) =>
              `${(error as Error).name}: ${(error as Error).message}`,
          );
        } finally {
          await transport.shutdown();
        }
      };
      expect(await killed("sess_oom", limited, 3)).toContain(
        "RuntimeMemoryKilled: transport session sess_oom ran out of its memory (1536Mi) and was killed by the kernel (code=null, signal=SIGKILL)",
      );
      // No kill counted since it started.
      expect(await killed("sess_killed", limited, 3)).toContain(
        "Error: transport session sess_killed exited unexpectedly (code=null, signal=SIGKILL)",
      );
      expect(await killed("sess_free", unlimited, 3)).toContain(
        "RuntimeMemoryKilled: transport session sess_free ran out of memory and was killed by the kernel",
      );
      // Under cgroup v1, or none: nothing said of memory.
      expect(await killed("sess_unread", join(root, "none"), 3)).toContain(
        "transport session sess_unread exited unexpectedly (code=null, signal=SIGKILL)",
      );
    });
  }),
);
