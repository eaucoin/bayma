import { afterEach, beforeEach, spyOn } from "bun:test";
import { expect, live, promised, slow } from "@bayma/testing";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  CheckpointStore,
  ExecHistoryStore,
  RuntimeRegistry,
  SessionCatalogStore,
  SessionManager,
  type SessionCreatePolicy,
  type SessionSummary,
} from "@bayma/engine";
import { bunAdapter } from "@bayma/runtime-bun";
import {
  FAKE_SNAPSHOT_IMAGE,
  PidReservingSnapshotter,
  SnapshottingTransport,
} from "../../../../support/fake-transport.ts";
import { withTempDir } from "../../../../support/temp.ts";

// What the session manager reports to the server's operator, on stderr.
let reports: string[] = [];
let restoreStderr: () => void;

beforeEach(() => {
  const stderr = spyOn(process.stderr, "write").mockImplementation((chunk) => {
    reports.push(String(chunk));
    return true;
  });
  restoreStderr = () => stderr.mockRestore();
});

afterEach(() => restoreStderr());

/** A test's body, run with nothing reported yet, as often as it is run. */
const reporting = (body: () => Promise<void> | void) =>
  promised(() => {
    reports = [];
    return body();
  });

interface Stores {
  catalogStore: SessionCatalogStore;
  historyStore: ExecHistoryStore;
  checkpointStore: CheckpointStore;
}

function stores(dir: string): Stores {
  return {
    catalogStore: new SessionCatalogStore(dir),
    historyStore: new ExecHistoryStore(dir),
    checkpointStore: new CheckpointStore(dir),
  };
}

function managerFor(
  { catalogStore, historyStore, checkpointStore }: Stores,
  transport: SnapshottingTransport,
  processSnapshotter = new PidReservingSnapshotter(),
): SessionManager {
  return new SessionManager(
    new RuntimeRegistry([{ adapter: bunAdapter, transport }]),
    catalogStore,
    historyStore,
    checkpointStore,
    {
      maxSessions: 8,
      warnUsagePercent: 75,
      defaultCols: 80,
      defaultRows: 24,
      processSnapshotter: processSnapshotter.snapshotter,
    },
    () => undefined,
  );
}

async function createCheckpointed(
  manager: SessionManager,
  dir: string,
  policy: Partial<SessionCreatePolicy> = {},
): Promise<string> {
  const created = await manager.createWithPolicy(
    "actor_1",
    "snapshotted",
    dir,
    {
      durabilityMode: "checkpointed",
      bootstrapCode: "globalThis.answer = globalThis.$checkpoint?.answer;",
      initialCheckpoint: { answer: 41 },
      ...policy,
    },
    "controller",
  );
  return created.sessionId;
}

/** A checkpointed session whose server stopped, dumping its runtime. */
async function snapshottedSession(
  dir: string,
  policy?: Partial<SessionCreatePolicy>,
): Promise<string> {
  const manager = managerFor(stores(dir), new SnapshottingTransport());
  const sessionId = await createCheckpointed(manager, dir, policy);
  await manager.shutdown();
  return sessionId;
}

/** Take control of a reloaded session and bring its runtime back. */
async function recoverAfterReload(
  manager: SessionManager,
  sessionId: string,
): Promise<SessionSummary> {
  await manager.attach(sessionId, "actor_2", "controller");
  return manager.recoverSession(sessionId, "actor_2");
}

const snapshotDir = (dir: string, sessionId: string) =>
  join(dir, "snapshots", sessionId);
const scratchDir = (dir: string, sessionId: string) =>
  join(dir, "scratch", sessionId);

live(
  "shutdown snapshots an idle checkpointed session, which is suspended with its snapshot",
  reporting(async () => {
    await withTempDir(async (dir) => {
      const { catalogStore } = stores(dir);
      const transport = new SnapshottingTransport();
      const manager = managerFor(stores(dir), transport);
      const sessionId = await createCheckpointed(manager, dir);

      await manager.shutdown();

      expect(transport.dumps).toEqual([
        {
          sessionId,
          directory: snapshotDir(dir, sessionId),
          snapshot: expect.any(Object),
        },
      ]);
      expect(manager.list()).toEqual([
        expect.objectContaining({ sessionId, status: "suspended" }),
      ]);
      expect(catalogStore.read(sessionId)).toEqual(
        expect.objectContaining({
          status: "suspended",
          processSnapshot: transport.dumps[0]!.snapshot,
        }),
      );
      expect(
        existsSync(join(snapshotDir(dir, sessionId), FAKE_SNAPSHOT_IMAGE)),
      ).toBe(true);
      expect(reports).toEqual([]);
    });
  }),
);

live(
  "shutdown stops rather than snapshots a busy session or an ephemeral one",
  reporting(async () => {
    await withTempDir(async (dir) => {
      const { catalogStore } = stores(dir);
      const transport = new SnapshottingTransport(false);
      const manager = managerFor(stores(dir), transport);
      const busy = await createCheckpointed(manager, dir);
      await manager.submitExec(busy, "actor_1", "await Bun.sleep(60_000)");
      const ephemeral = await manager.createWithPolicy(
        "actor_2",
        "ephemeral",
        dir,
        { durabilityMode: "ephemeral" },
        "controller",
      );

      await manager.shutdown();

      expect(transport.dumps).toEqual([]);
      expect(catalogStore.read(busy)).toEqual(
        expect.objectContaining({ status: "suspended" }),
      );
      expect(catalogStore.read(busy)?.processSnapshot).toBeUndefined();
      expect(catalogStore.read(ephemeral.sessionId)).toBeNull();
      expect(existsSync(join(dir, "snapshots"))).toBe(false);
    });
  }),
);

live(
  "a session whose runtime fails to dump comes back from its checkpoint",
  reporting(async () => {
    await withTempDir(async (dir) => {
      const { catalogStore } = stores(dir);
      const transport = new SnapshottingTransport();
      transport.snapshotFailure = "simulated dump failure";
      const manager = managerFor(stores(dir), transport);
      const sessionId = await createCheckpointed(manager, dir);

      await manager.shutdown();

      expect(transport.sessions.size).toBe(0);
      expect(catalogStore.read(sessionId)).toEqual(
        expect.objectContaining({ status: "suspended" }),
      );
      expect(catalogStore.read(sessionId)?.processSnapshot).toBeUndefined();
      expect(reports).toEqual([
        `bayma: session ${sessionId} will come back from its checkpoint, not a process snapshot: simulated dump failure\n`,
      ]);
    });
  }),
);

live(
  "where no snapshot can be taken, shutdown dumps no session, and says why once",
  reporting(async () => {
    await withTempDir(async (dir) => {
      const { catalogStore } = stores(dir);
      const transport = new SnapshottingTransport();
      transport.unavailable = "CRIU could not start";
      const manager = managerFor(stores(dir), transport);
      const sessions = [
        await createCheckpointed(manager, dir),
        await createCheckpointed(manager, dir),
      ];

      await manager.shutdown();

      expect(transport.dumps).toEqual([]);
      for (const sessionId of sessions) {
        expect(catalogStore.read(sessionId)).toEqual(
          expect.objectContaining({ status: "suspended" }),
        );
        expect(catalogStore.read(sessionId)?.processSnapshot).toBeUndefined();
      }
      expect(reports).toEqual([
        "bayma: sessions will come back from their checkpoints, as no process snapshot can be taken here: CRIU could not start\n",
      ]);
    });
  }),
);

live(
  "a session comes back from its process snapshot, not its checkpoint",
  reporting(async () => {
    await withTempDir(async (dir) => {
      const { catalogStore } = stores(dir);
      const sessionId = await snapshottedSession(dir);
      const generation = catalogStore.read(sessionId)!.runtimeGeneration;
      const transport = new SnapshottingTransport();
      const manager = managerFor(stores(dir), transport);
      await manager.loadCatalog();

      const recovered = await recoverAfterReload(manager, sessionId);

      expect(recovered.status).toBe("live_idle");
      // Restored, not started: nothing bootstrapped or hydrated it.
      expect(transport.starts).toEqual([]);
      expect(transport.restores).toEqual([
        expect.objectContaining({
          sessionId,
          scratchDir: scratchDir(dir, sessionId),
        }),
      ]);
      // The restored runtime answered its doctor probe, which left no history.
      expect(transport.requireSession(sessionId).writes).toHaveLength(1);
      expect(manager.execs(sessionId)).toEqual([]);
      expect(catalogStore.read(sessionId)).toEqual(
        expect.objectContaining({
          status: "live_idle",
          runtimeGeneration: generation + 1,
        }),
      );
      // The snapshot is spent.
      expect(catalogStore.read(sessionId)?.processSnapshot).toBeUndefined();
      expect(existsSync(snapshotDir(dir, sessionId))).toBe(false);
      expect(existsSync(scratchDir(dir, sessionId))).toBe(true);
      await manager.shutdown();
    });
  }),
);

for (const { failure, fail, reason, generations } of [
  {
    failure: "fails to restore",
    fail: (transport: SnapshottingTransport) => {
      transport.restoreFailure = "simulated restore failure";
    },
    reason: "simulated restore failure",
    // Only the runtime started from the checkpoint is a new generation.
    generations: 1,
  },
  {
    failure: "answers its probe wrongly",
    fail: (transport: SnapshottingTransport) => {
      transport.probeAnswer = "41";
    },
    reason: "doctor exec completed without the exact expected result",
    // The restored runtime was one, and the one that replaced it another.
    generations: 2,
  },
]) {
  live(
    `a session whose snapshot ${failure} comes back from its checkpoint`,
    reporting(async () => {
      await withTempDir(async (dir) => {
        const { catalogStore } = stores(dir);
        const sessionId = await snapshottedSession(dir);
        const generation = catalogStore.read(sessionId)!.runtimeGeneration;
        const transport = new SnapshottingTransport();
        fail(transport);
        const manager = managerFor(stores(dir), transport);
        await manager.loadCatalog();

        const recovered = await recoverAfterReload(manager, sessionId);

        expect(recovered.status).toBe("live_idle");
        expect(transport.restores).toHaveLength(1);
        expect(transport.starts).toHaveLength(1);
        expect(catalogStore.read(sessionId)).toEqual(
          expect.objectContaining({
            status: "live_idle",
            runtimeGeneration: generation + generations,
          }),
        );
        expect(catalogStore.read(sessionId)?.processSnapshot).toBeUndefined();
        expect(existsSync(snapshotDir(dir, sessionId))).toBe(false);
        expect(reports).toEqual([
          `bayma: session ${sessionId}'s process snapshot did not restore: ${reason}\n`,
        ]);
        await manager.shutdown();
      });
    }),
  );
}

live(
  "an unrestorable snapshot is dropped as the catalog loads",
  reporting(async () => {
    await withTempDir(async (dir) => {
      const { catalogStore } = stores(dir);
      const sessionId = await snapshottedSession(dir);
      const transport = new SnapshottingTransport();
      transport.unrestorable = {
        reason: "the machine has restarted since it was taken",
        elsewhere: false,
      };
      const snapshotter = new PidReservingSnapshotter();
      const manager = managerFor(stores(dir), transport, snapshotter);

      await manager.loadCatalog();

      expect(reports).toEqual([
        `bayma: session ${sessionId}'s process snapshot cannot be restored: the machine has restarted since it was taken\n`,
      ]);
      expect(catalogStore.read(sessionId)).toEqual(
        expect.objectContaining({ status: "suspended" }),
      );
      expect(catalogStore.read(sessionId)?.processSnapshot).toBeUndefined();
      expect(existsSync(snapshotDir(dir, sessionId))).toBe(false);
      expect(snapshotter.advancedPast).toEqual([]);

      expect((await recoverAfterReload(manager, sessionId)).status).toBe(
        "live_idle",
      );
      expect(transport.restores).toEqual([]);
      expect(transport.starts).toHaveLength(1);
      await manager.shutdown();
    });
  }),
);

live(
  "a snapshot only the bayma that took it can restore is kept for it until its session runs, which is told why it lost its live state, or a week",
  reporting(async () => {
    await withTempDir(async (dir) => {
      const { catalogStore } = stores(dir);
      const used = await snapshottedSession(dir);
      const unused = await snapshottedSession(dir);
      const old = await snapshottedSession(dir);
      const entry = catalogStore.read(old)!;
      catalogStore.write({
        ...entry,
        processSnapshot: {
          ...entry.processSnapshot!,
          createdAtMs: Date.now() - 8 * 24 * 60 * 60_000,
        },
      });
      const transport = new SnapshottingTransport();
      const reason = "it was taken by bayma 0.0.1";
      transport.unrestorable = { reason, elsewhere: true };
      const snapshotter = new PidReservingSnapshotter();
      const manager = managerFor(stores(dir), transport, snapshotter);

      await manager.loadCatalog();
      expect(
        [used, unused, old].map((id) => existsSync(snapshotDir(dir, id))),
      ).toEqual([true, true, false]);
      // No PID is kept free for a tree this server restores none of.
      expect(snapshotter.advancedPast).toEqual([]);

      expect((await recoverAfterReload(manager, used)).status).toBe(
        "live_idle",
      );
      expect(transport.restores).toEqual([]);
      expect(existsSync(snapshotDir(dir, used))).toBe(false);
      const { execId } = await manager.submitExec(used, "actor_2", "1 + 1");
      expect(manager.exec(used, execId).notice).toEqual({
        returnedFrom: "checkpoint",
        unrestorable: reason,
      });
      await manager.shutdown();
      // Kept without the reason, which a bayma of before it was told reads no history with.
      expect(
        stores(dir)
          .historyStore.read(used)
          .map(({ notice }) => notice),
      ).toEqual([{ returnedFrom: "checkpoint" }]);

      // The bayma that took it in this one's place again.
      const back = new SnapshottingTransport();
      const again = managerFor(stores(dir), back);
      await again.loadCatalog();
      expect((await recoverAfterReload(again, unused)).status).toBe(
        "live_idle",
      );
      expect(back.restores.map(({ sessionId }) => sessionId)).toEqual([unused]);
      await again.shutdown();
    });
  }),
);

live(
  "a session that comes back from neither its snapshot nor its checkpoint is quarantined with both reasons",
  reporting(async () => {
    await withTempDir(async (dir) => {
      const { catalogStore, checkpointStore } = stores(dir);
      const sessionId = await snapshottedSession(dir);
      expect(catalogStore.read(sessionId)?.status).toBe("suspended");
      writeFileSync(checkpointStore.manifestPath(sessionId), "{broken", "utf8");
      const transport = new SnapshottingTransport();
      transport.restoreFailure = "simulated restore failure";
      const manager = managerFor(stores(dir), transport);
      await manager.loadCatalog();
      await manager.attach(sessionId, "actor_2", "controller");
      const reason =
        "the session came back from neither its process snapshot (simulated restore failure) nor its checkpoint (checkpoint is unreadable";

      await expect(
        manager.recoverSession(sessionId, "actor_2"),
      ).rejects.toThrow(reason);

      expect(manager.detail(sessionId)).toEqual(
        expect.objectContaining({
          status: "quarantined",
          quarantineReason: expect.stringContaining(reason),
        }),
      );
      expect(catalogStore.read(sessionId)).toEqual(
        expect.objectContaining({
          status: "quarantined",
          quarantineReason: expect.stringContaining(reason),
        }),
      );
      expect(catalogStore.read(sessionId)?.processSnapshot).toBeUndefined();
      expect(transport.starts).toEqual([]);
      await manager.shutdown();
    });
  }),
);

live(
  "loading moves the PID counter past every stored snapshot's highest PID it is near",
  reporting(async () => {
    await withTempDir(async (dir) => {
      const { catalogStore } = stores(dir);
      const original = managerFor(stores(dir), new SnapshottingTransport());
      const first = await createCheckpointed(original, dir);
      const second = await createCheckpointed(original, dir);
      await original.shutdown();
      const maxPids = [first, second].map(
        (sessionId) => catalogStore.read(sessionId)!.processSnapshot!.maxPid,
      );
      expect(new Set(maxPids).size).toBe(2);
      const snapshotter = new PidReservingSnapshotter();

      await managerFor(
        stores(dir),
        new SnapshottingTransport(),
        snapshotter,
      ).loadCatalog();

      expect(snapshotter.advancedPast).toEqual([Math.max(...maxPids)]);
    });
  }),
);

live(
  "loading moves the PID counter past no snapshot whose PIDs lie millions ahead of it, only past those it is near, and says so, so the start does not wait the climb",
  reporting(async () => {
    await withTempDir(async (dir) => {
      const { catalogStore } = stores(dir);
      const original = managerFor(stores(dir), new SnapshottingTransport());
      const near = await createCheckpointed(original, dir);
      const far = await createCheckpointed(original, dir);
      await original.shutdown();
      // As a pod's PIDs climb for two days before its server stops.
      const record = catalogStore.read(far)!;
      catalogStore.write({
        ...record,
        processSnapshot: {
          ...record.processSnapshot!,
          pid: 2_645_000,
          maxPid: 2_645_398,
        },
      });
      const nearMax = catalogStore.read(near)!.processSnapshot!.maxPid;
      const snapshotter = new PidReservingSnapshotter();
      snapshotter.counted = { last: 1_000, max: 4_194_304 };

      await managerFor(
        stores(dir),
        new SnapshottingTransport(),
        snapshotter,
      ).loadCatalog();

      expect(snapshotter.advancedPast).toEqual([nearMax]);
      expect(snapshotter.wrapped).toEqual([false]);
      expect(reports).toEqual([
        "bayma: 1 process snapshot(s) lie further ahead of the PID counter than a start moves it, 100000 PIDs, the nearest 2644398 PIDs ahead: each restores while its PIDs stay free, and else from its checkpoint\n",
      ]);
      // Kept, to restore from.
      expect(catalogStore.read(far)?.processSnapshot?.maxPid).toBe(2_645_398);
    });
  }),
);

live(
  "loading with the PID counter near pid_max moves it round its wrap past the snapshots at low PIDs it is about to hand out",
  reporting(async () => {
    await withTempDir(async (dir) => {
      const { catalogStore } = stores(dir);
      const sessionId = await snapshottedSession(dir);
      const maxPid = catalogStore.read(sessionId)!.processSnapshot!.maxPid;
      const snapshotter = new PidReservingSnapshotter();
      snapshotter.counted = { last: 4_194_000, max: 4_194_304 };

      await managerFor(
        stores(dir),
        new SnapshottingTransport(),
        snapshotter,
      ).loadCatalog();

      expect(snapshotter.advancedPast).toEqual([maxPid]);
      expect(snapshotter.wrapped).toEqual([true]);
      expect(reports).toEqual([]);
    });
  }),
);

live(
  "a session whose snapshot lost a PID its tree needs to a process started since comes back from its checkpoint, saying so",
  reporting(async () => {
    await withTempDir(async (dir) => {
      const sessionId = await snapshottedSession(dir);
      const transport = new SnapshottingTransport();
      const failure =
        "Error (criu/cr-restore.c:1495): Can't fork for 4100: File exists";
      transport.restoreFailure = failure;
      const manager = managerFor(stores(dir), transport);
      await manager.loadCatalog();

      expect((await recoverAfterReload(manager, sessionId)).status).toBe(
        "live_idle",
      );

      expect(transport.starts).toHaveLength(1);
      expect(reports).toEqual([
        `bayma: session ${sessionId}'s process snapshot did not restore, as a PID its tree needs is held by a process started since it was dumped: ${failure}\n`,
      ]);
      await manager.shutdown();
    });
  }),
);

slow(
  "loading ends only once the PID counter has moved past the stored snapshots' PIDs",
  "its stores are on a disk",
  reporting(async () => {
    await withTempDir(async (dir) => {
      await snapshottedSession(dir);
      const snapshotter = new PidReservingSnapshotter();
      let advance!: () => void;
      snapshotter.advanced = new Promise((resolve) => (advance = resolve));
      const manager = managerFor(
        stores(dir),
        new SnapshottingTransport(),
        snapshotter,
      );

      let loaded = false;
      const loading = manager.loadCatalog().then(() => (loaded = true));
      await sleep(200);
      expect(snapshotter.advancedPast).toHaveLength(1);
      expect(loaded).toBe(false);
      advance();
      await loading;
      expect(loaded).toBe(true);
    });
  }),
);

live(
  "loading removes the scratch and snapshot directories no session owns",
  reporting(async () => {
    await withTempDir(async (dir) => {
      const { catalogStore } = stores(dir);
      const original = managerFor(
        stores(dir),
        new SnapshottingTransport(false),
      );
      const snapshotted = await createCheckpointed(original, dir);
      const busy = await createCheckpointed(original, dir);
      await original.submitExec(busy, "actor_1", "await Bun.sleep(60_000)");
      await original.shutdown();
      expect(catalogStore.read(busy)?.processSnapshot).toBeUndefined();
      // A dump that a crash interrupted, and a closed session's leftovers.
      mkdirSync(snapshotDir(dir, busy), { recursive: true });
      mkdirSync(scratchDir(dir, "sess_gone"), { recursive: true });
      mkdirSync(snapshotDir(dir, "sess_gone"), { recursive: true });

      await managerFor(stores(dir), new SnapshottingTransport()).loadCatalog();

      expect(existsSync(scratchDir(dir, snapshotted))).toBe(true);
      expect(existsSync(snapshotDir(dir, snapshotted))).toBe(true);
      expect(existsSync(scratchDir(dir, busy))).toBe(true);
      expect(existsSync(snapshotDir(dir, busy))).toBe(false);
      expect(existsSync(scratchDir(dir, "sess_gone"))).toBe(false);
      expect(existsSync(snapshotDir(dir, "sess_gone"))).toBe(false);
    });
  }),
);

live(
  "closing a session removes its scratch and snapshot directories",
  reporting(async () => {
    await withTempDir(async (dir) => {
      const sessionId = await snapshottedSession(dir);
      const manager = managerFor(stores(dir), new SnapshottingTransport());
      await manager.loadCatalog();
      await manager.attach(sessionId, "actor_2", "controller");
      expect(existsSync(scratchDir(dir, sessionId))).toBe(true);
      expect(existsSync(snapshotDir(dir, sessionId))).toBe(true);

      await manager.close(sessionId, "actor_2");

      expect(existsSync(scratchDir(dir, sessionId))).toBe(false);
      expect(existsSync(snapshotDir(dir, sessionId))).toBe(false);
    });
  }),
);

live(
  "sessions are checkpointed unless a create policy says otherwise",
  reporting(async () => {
    await withTempDir(async (dir) => {
      const { catalogStore } = stores(dir);
      const manager = managerFor(stores(dir), new SnapshottingTransport());

      const created = await manager.create("actor_1", "default", dir);

      expect(catalogStore.read(created.sessionId)?.durabilityMode).toBe(
        "checkpointed",
      );
      await manager.shutdown();
    });
  }),
);
