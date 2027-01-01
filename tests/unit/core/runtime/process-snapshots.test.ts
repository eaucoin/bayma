import { expect, live, promised, slow } from "@bayma/testing";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  BAYMA_VERSION,
  criuEnding,
  CriuSnapshotter,
  PID_ADVANCE_BUDGET,
  pidReservation,
  pidsBefore,
  processSnapshotter,
  restoreFailure,
  restoreLostPids,
  snapshotsUnavailableHere,
  snapshotsUnavailableReason,
  type ProcessSnapshot,
} from "@bayma/engine";
import { withTempDir } from "../../../support/temp.ts";

const BOOT_ID = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();

const snapshot: ProcessSnapshot = {
  pid: 4_100,
  maxPid: 4_142,
  stdio: ["socket:[11]", "pipe:[12]", "pipe:[13]"],
  stdioFds: [0, 1, 2],
  bootId: BOOT_ID,
  baymaVersion: BAYMA_VERSION,
  createdAtMs: 1,
};

/** An executable shell script at `path`. */
function writeScript(path: string, body: string): string {
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
}

/**
 * A stand-in for CRIU that records its arguments in `dir`, one per line,
 * writes `log` into the images directory it is given, as CRIU writes its
 * log, and exits with `status`.
 */
function fakeCriu(dir: string, log: string, status: number): string {
  return writeScript(
    join(dir, "criu"),
    [
      `printf '%s\\n' "$@" > ${JSON.stringify(join(dir, "criu-args"))}`,
      'while [ "$#" -gt 0 ]; do',
      '  if [ "$1" = --images-dir ]; then images="$2"; fi',
      "  shift",
      "done",
      `printf '%s\\n' ${JSON.stringify(log)} > "$images/dump.log"`,
      `exit ${status}`,
    ].join("\n"),
  );
}

live(
  "there is no snapshotter without CRIU and bayma's PID helper on PATH",
  promised(async () => {
    await withTempDir((dir) => {
      const bin = join(dir, "bin");
      mkdirSync(bin);

      expect(processSnapshotter({ PATH: bin })).toBeNull();
      writeScript(join(bin, "criu"), "exit 0");
      expect(processSnapshotter({ PATH: bin })).toBeNull();
      writeScript(join(bin, "bayma-advance-pids"), "exit 0");
      expect(processSnapshotter({ PATH: bin })).toBeInstanceOf(CriuSnapshotter);
    });
  }),
);

live(
  "a restore hands the tree new stdio in place of the ones it was dumped with",
  promised(async () => {
    await withTempDir((dir) => {
      const pidFile = join(dir, "restored.pid");
      writeFileSync(pidFile, "4100\n");
      const snapshotter = new CriuSnapshotter("/opt/criu", "/opt/advance-pids");

      expect(snapshotter.restoreCommand(snapshot, dir)).toEqual({
        file: "/opt/criu",
        args: [
          "restore",
          "--images-dir",
          dir,
          "--log-file",
          "restore.log",
          "--pidfile",
          pidFile,
          "--inherit-fd",
          "fd[0]:socket:[11]",
          "--inherit-fd",
          "fd[1]:pipe:[12]",
          "--inherit-fd",
          "fd[2]:pipe:[13]",
          "--unprivileged",
          "--file-locks",
          "--tcp-close",
          "--ext-unix-sk",
        ],
      });
      // An earlier restore's PID file cannot pass for this one's.
      expect(existsSync(pidFile)).toBe(false);
    });
  }),
);

live(
  "the restored PID is known once the restore writes it",
  promised(async () => {
    await withTempDir((dir) => {
      const snapshotter = new CriuSnapshotter("/opt/criu", "/opt/advance-pids");
      const pidFile = join(dir, "restored.pid");

      expect(snapshotter.restoredPid(dir)).toBeUndefined();
      writeFileSync(pidFile, "");
      expect(snapshotter.restoredPid(dir)).toBeUndefined();
      writeFileSync(pidFile, "4100\n");
      expect(snapshotter.restoredPid(dir)).toBe(4_100);
    });
  }),
);

live(
  "a snapshot from a bayma with another runtime, or from another boot, cannot be restored",
  promised(() => {
    const snapshotter = new CriuSnapshotter("/opt/criu", "/opt/advance-pids");

    expect(snapshotter.unrestorable(snapshot, false)).toBeUndefined();
    const another = { ...snapshot, baymaVersion: "0.0.1" };
    expect(snapshotter.unrestorable(another, false)).toEqual({
      reason: `it was taken by bayma 0.0.1, whose runtime is not the one this bayma, ${BAYMA_VERSION}, has`,
      elsewhere: true,
    });
    // Its runtime is this bayma's too, whatever else of it changed.
    expect(snapshotter.unrestorable(another, true)).toBeUndefined();
    expect(
      snapshotter.unrestorable({ ...snapshot, bootId: "another-boot" }, true),
    ).toEqual({
      reason: "the machine has restarted since it was taken",
      elsewhere: false,
    });
  }),
);

live(
  "a failed restore is explained by how CRIU ended, what it printed, and its log's errors",
  promised(async () => {
    await withTempDir((dir) => {
      expect(restoreFailure(dir, "CRIU exited with status 1", "")).toBe(
        "CRIU exited with status 1",
      );
      expect(
        restoreFailure(
          dir,
          "CRIU exited with status 1",
          "Error (criu/crtools.c:1): unknown option\n",
        ),
      ).toBe(
        "CRIU exited with status 1\nError (criu/crtools.c:1): unknown option",
      );

      writeFileSync(
        join(dir, "restore.log"),
        [
          "(00.000001) Version: 4.1",
          "(00.000200) Error (criu/cr-restore.c:1): PID 4100 is taken",
          "(00.000300) Restoring FAILED.",
        ].join("\n"),
      );
      expect(restoreFailure(dir, "CRIU exited with status 1", "")).toBe(
        "CRIU exited with status 1\n(00.000200) Error (criu/cr-restore.c:1): PID 4100 is taken",
      );
    });
  }),
);

live(
  "how CRIU ended says what kept it from running, and what changes that",
  promised(() => {
    const exited = { status: null, signal: null };
    const failure = (code: string, message: string) =>
      Object.assign(new Error(message), { code });

    expect(criuEnding({ status: 1, signal: null })).toBe(
      "CRIU exited with status 1",
    );
    expect(criuEnding({ status: null, signal: "SIGKILL" })).toBe(
      "CRIU was killed by SIGKILL",
    );
    expect(
      criuEnding({
        ...exited,
        error: failure("ENOENT", "spawnSync /opt/criu ENOENT"),
      }),
    ).toBe("CRIU could not start: spawnSync /opt/criu ENOENT");
    // The kernel refuses to run CRIU, which holds capabilities, for a process
    // whose bounding set lacks them, as a container's does without --cap-add.
    expect(
      criuEnding({
        ...exited,
        error: failure("EPERM", "spawnSync /opt/criu EPERM"),
      }),
    ).toBe(
      "CRIU could not start (spawnSync /opt/criu EPERM): the capabilities it runs with are not all in this process's bounding set; run bayma's container with --cap-add CHECKPOINT_RESTORE --cap-add SYS_PTRACE --security-opt seccomp=unconfined",
    );
    // As spawnSync reports a run its timeout ended.
    expect(
      criuEnding({
        error: failure("ETIMEDOUT", "spawnSync /opt/criu ETIMEDOUT"),
        status: null,
        signal: "SIGTERM",
      }),
    ).toBe("CRIU did not finish within 120000 ms");
  }),
);

live(
  "a dump records what its restore needs, and a failed one leaves no images",
  promised(async () => {
    await withTempDir(async (dir) => {
      const images = join(dir, "images");
      const tree = Bun.spawn(["sleep", "30"], {
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
      });
      const stdio = [0, 1, 2].map((fd) =>
        readlinkSync(`/proc/${tree.pid}/fd/${fd}`),
      ) as [string, string, string];
      try {
        const dumped = new CriuSnapshotter(
          fakeCriu(dir, "(00.1) Dumping finished successfully", 0),
          "/opt/advance-pids",
        ).dump(tree.pid, images, stdio);

        expect(dumped).toEqual({
          pid: tree.pid,
          maxPid: tree.pid,
          stdio,
          stdioFds: [0, 1, 2],
          bootId: BOOT_ID,
          baymaVersion: BAYMA_VERSION,
          createdAtMs: expect.any(Number),
        });
        expect(existsSync(join(images, "dump.log"))).toBe(true);
        // The server's ends of the tree's stdio sockets are outside the tree.
        const externals = dumped.stdio.flatMap((link) => {
          const inode = /^socket:\[(\d+)\]$/.exec(link)?.[1];
          return inode ? ["--external", `unix[${inode}]`] : [];
        });
        expect(
          readFileSync(join(dir, "criu-args"), "utf8").trimEnd().split("\n"),
        ).toEqual([
          "dump",
          "--tree",
          String(tree.pid),
          "--images-dir",
          images,
          "--log-file",
          "dump.log",
          "--ghost-limit",
          "1G",
          ...externals,
          "--unprivileged",
          "--file-locks",
          "--tcp-close",
          "--ext-unix-sk",
        ]);

        expect(() =>
          new CriuSnapshotter(
            fakeCriu(dir, "(00.1) Error (criu/cr-dump.c:1): simulated", 1),
            "/opt/advance-pids",
          ).dump(tree.pid, images, stdio),
        ).toThrow(
          `process snapshot of ${tree.pid} failed:\nCRIU exited with status 1\n(00.1) Error (criu/cr-dump.c:1): simulated`,
        );
        expect(existsSync(images)).toBe(false);
      } finally {
        tree.kill("SIGKILL");
        await tree.exited;
      }
    });
  }),
);

live(
  "a dump CRIU did not get to log says how CRIU ended and what it printed",
  promised(async () => {
    await withTempDir(async (dir) => {
      const images = join(dir, "images");
      const tree = Bun.spawn(["sleep", "30"], {
        stdio: ["pipe", "pipe", "pipe"],
      });
      const stdio = [0, 1, 2].map((fd) =>
        readlinkSync(`/proc/${tree.pid}/fd/${fd}`),
      ) as [string, string, string];
      const dump = (criu: string) => () =>
        new CriuSnapshotter(criu, "/opt/advance-pids").dump(
          tree.pid,
          images,
          stdio,
        );
      const notExecutable = join(dir, "not-executable");
      writeFileSync(notExecutable, "#!/bin/sh\nexit 0\n");
      try {
        expect(dump(join(dir, "missing"))).toThrow(
          /^process snapshot of \d+ failed:\nCRIU could not start: .*ENOENT/,
        );
        expect(dump(notExecutable)).toThrow(
          /^process snapshot of \d+ failed:\nCRIU could not start: .*EACCES/,
        );
        expect(dump(writeScript(join(dir, "killed"), "kill -KILL $$"))).toThrow(
          `process snapshot of ${tree.pid} failed:\nCRIU was killed by SIGKILL`,
        );
        // CRIU reports what fails before its log is open on stderr.
        expect(
          dump(
            writeScript(
              join(dir, "refused"),
              "echo 'Error (criu/crtools.c:1): unknown option' >&2; exit 1",
            ),
          ),
        ).toThrow(
          `process snapshot of ${tree.pid} failed:\nCRIU exited with status 1\nError (criu/crtools.c:1): unknown option`,
        );
        expect(existsSync(images)).toBe(false);
      } finally {
        tree.kill("SIGKILL");
        await tree.exited;
      }
    });
  }),
);

live(
  "whether sessions can be snapshotted is found by dumping a process",
  promised(async () => {
    await withTempDir(async (dir) => {
      expect(await snapshotsUnavailableReason(null)).toBe(
        "criu and bayma-advance-pids are not both on PATH, as bayma's image puts them",
      );
      expect(
        await snapshotsUnavailableReason(
          new CriuSnapshotter(
            fakeCriu(dir, "(00.1) Dumping finished", 0),
            "/opt/advance-pids",
          ),
        ),
      ).toBeUndefined();
      // The process dumped is one of its own, with stdio of its own.
      const args = readFileSync(join(dir, "criu-args"), "utf8").split("\n");
      expect(args.slice(0, 2)).toEqual(["dump", "--tree"]);
      expect(args).not.toContain("--external");
      expect(
        await snapshotsUnavailableReason(
          new CriuSnapshotter(
            writeScript(join(dir, "killed"), "kill -KILL $$"),
            "/opt/advance-pids",
          ),
        ),
      ).toMatch(
        /^process snapshot of \d+ failed:\nCRIU was killed by SIGKILL$/,
      );
    });
  }),
);

live(
  "whether a snapshotter can snapshot sessions here is found once",
  promised(async () => {
    await withTempDir(async (dir) => {
      const snapshotter = new CriuSnapshotter(
        writeScript(
          join(dir, "refusing"),
          `echo refused >> ${join(dir, "runs")}; exit 1`,
        ),
        "/opt/advance-pids",
      );
      const reasons = [
        await snapshotsUnavailableHere(snapshotter),
        await snapshotsUnavailableHere(snapshotter),
      ];
      expect(reasons[0]).toMatch(
        /^process snapshot of \d+ failed:\nCRIU exited with status 1/,
      );
      expect(reasons[1]).toBe(reasons[0]);
      expect(readFileSync(join(dir, "runs"), "utf8")).toBe("refused\n");
    });
  }),
);

/** The last PID this PID namespace handed out. */
const lastPid = () =>
  Number(readFileSync("/proc/sys/kernel/ns_last_pid", "utf8"));

live(
  "PIDs are advanced past one the counter has not reached, and a helper failure says why",
  promised(async () => {
    await withTempDir(async (dir) => {
      const recorded = join(dir, "advanced");
      const ahead = lastPid() + 100_000;
      await new CriuSnapshotter(
        "/opt/criu",
        writeScript(join(dir, "advance"), `printf '%s' "$1" > ${recorded}`),
      ).advancePidsPast(ahead);
      expect(readFileSync(recorded, "utf8")).toBe(String(ahead + 1));

      await expect(
        new CriuSnapshotter(
          "/opt/criu",
          writeScript(
            join(dir, "refuse"),
            "echo 'ns_last_pid: permission denied' >&2; exit 3",
          ),
        ).advancePidsPast(ahead),
      ).rejects.toThrow(
        `advancing PIDs past ${ahead} failed: ns_last_pid: permission denied`,
      );
      await expect(
        new CriuSnapshotter("/opt/criu", join(dir, "missing")).advancePidsPast(
          ahead,
        ),
      ).rejects.toThrow(/^advancing PIDs past \d+ failed: .*ENOENT/);
    });
  }),
);

live(
  "a helper is asked to go round the counter's wrap only where the PID lies behind it",
  promised(async () => {
    await withTempDir(async (dir) => {
      const recorded = join(dir, "advanced");
      const snapshotter = new CriuSnapshotter(
        "/opt/criu",
        writeScript(join(dir, "advance"), `printf '%s ' "$@" >> ${recorded}`),
      );
      // Behind the counter, where the counter is past it already: round its wrap, asked.
      await snapshotter.advancePidsPast(500, { wrapping: true });
      expect(readFileSync(recorded, "utf8")).toBe("--wrap 501 ");
    });
  }),
);

/** A PID counter of a namespace whose PIDs end below 4,194,304, as many machines' do, its last PID `last`. */
const counterAt = (last: number) => ({ last, max: 4_194_304 });

live(
  "a PID that is its namespace's last is moved past as the counter's end, from which it wraps",
  promised(async () => {
    await withTempDir(async (dir) => {
      const recorded = join(dir, "advanced");
      const max = Number(readFileSync("/proc/sys/kernel/pid_max", "utf8"));
      await new CriuSnapshotter(
        "/opt/criu",
        writeScript(join(dir, "advance"), `printf '%s ' "$@" >> ${recorded}`),
      ).advancePidsPast(max - 1);
      expect(readFileSync(recorded, "utf8")).toBe(`${max - 1} `);
    });
  }),
);

live(
  "the PIDs a counter hands out before a PID are counted round its wrap",
  promised(() => {
    expect(pidsBefore(counterAt(10_000), 10_001)).toBe(0);
    expect(pidsBefore(counterAt(10_000), 3_000_000)).toBe(2_989_999);
    // Behind it: up to pid_max first, then up from the lowest PID a wrapped counter hands out.
    expect(pidsBefore(counterAt(4_194_000), 12_000)).toBe(303 + 11_700);
    expect(pidsBefore(counterAt(10_000), 9_000)).toBe(4_184_303 + 8_700);
    // Never handed out again: past pid_max, or among those a wrapped counter keeps.
    expect(pidsBefore(counterAt(10_000), 4_194_304)).toBe(Infinity);
    expect(pidsBefore(counterAt(10_000), 200)).toBe(Infinity);
  }),
);

live(
  "a start moves the counter past the snapshots it is near, and leaves those further ahead than its budget, whose PIDs stay free that long",
  promised(() => {
    const near = { pid: 12_000, maxPid: 12_042 };
    const nearer = { pid: 11_000, maxPid: 11_042 };
    const far = { pid: 2_645_000, maxPid: 2_645_398 };
    expect(pidReservation(counterAt(10_000), [far, near, nearer])).toEqual({
      advance: { past: 12_042, wrapping: false },
      beyond: { count: 1, nearest: 2_635_398 },
    });
    // Only far ones: the counter is left as it is.
    expect(pidReservation(counterAt(10_000), [far])).toEqual({
      advance: undefined,
      beyond: { count: 1, nearest: 2_635_398 },
    });
    // Behind the counter, and far round its wrap: left too.
    expect(pidReservation(counterAt(3_000_000), [far]).advance).toBeUndefined();
    // One just within the budget is moved past; one just past it is not.
    expect(
      pidReservation(counterAt(10_000), [
        { pid: 10_001, maxPid: 10_000 + PID_ADVANCE_BUDGET },
      ]).advance,
    ).toEqual({ past: 10_000 + PID_ADVANCE_BUDGET, wrapping: false });
    expect(
      pidReservation(counterAt(10_000), [
        { pid: 10_001, maxPid: 10_001 + PID_ADVANCE_BUDGET },
      ]).advance,
    ).toBeUndefined();
  }),
);

live(
  "a counter near pid_max is moved round its wrap past the snapshots at low PIDs it is about to hand out, and not past those it has just handed out",
  promised(() => {
    const low = { pid: 12_000, maxPid: 12_042 };
    const justBehind = { pid: 4_190_000, maxPid: 4_190_042 };
    expect(pidReservation(counterAt(4_194_000), [low, justBehind])).toEqual({
      advance: { past: 12_042, wrapping: true },
      // The one just behind, handed out only once the counter has gone round to it again.
      beyond: { count: 1, nearest: 303 + (4_190_042 - 300) + 1 },
    });
  }),
);

live(
  "a restore whose tree's PID was taken is told apart from other failures",
  promised(() => {
    // As CRIU logs a set_tid refused (criu/cr-restore.c fork_with_pid).
    expect(
      restoreLostPids(
        "Error (criu/cr-restore.c:1495): Can't fork for 27: File exists",
      ),
    ).toBe(true);
    // Another file there being, which is no PID's.
    expect(
      restoreLostPids(
        "Error (criu/files-reg.c:2123): Can't link /tmp/x: File exists",
      ),
    ).toBe(false);
    expect(
      restoreLostPids(
        "Error (criu/files-reg.c:2123): Can't open file: No such file or directory",
      ),
    ).toBe(false);
  }),
);

live(
  "a PID counter past the PID already starts no helper",
  promised(async () => {
    await withTempDir(async (dir) => {
      const recorded = join(dir, "advanced");
      const snapshotter = new CriuSnapshotter(
        "/opt/criu",
        writeScript(join(dir, "advance"), `printf '%s' "$1" > ${recorded}`),
      );
      expect(snapshotter.pidsPast(lastPid() - 1)).toBe(true);
      expect(snapshotter.pidsPast(lastPid() + 100_000)).toBe(false);

      await snapshotter.advancePidsPast(lastPid() - 1);
      expect(existsSync(recorded)).toBe(false);
    });
  }),
);

slow(
  "the event loop runs on while the helper climbs",
  "a process is started",
  promised(async () => {
    await withTempDir(async (dir) => {
      let fired = false;
      setTimeout(() => (fired = true), 20);
      const advanced = new CriuSnapshotter(
        "/opt/criu",
        writeScript(join(dir, "advance"), "sleep 0.3"),
      )
        .advancePidsPast(lastPid() + 100_000)
        .then(() => fired);

      expect(await advanced).toBe(true);
    });
  }),
);
