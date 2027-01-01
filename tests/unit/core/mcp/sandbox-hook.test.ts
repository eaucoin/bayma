import { afterEach, beforeEach, jest, spyOn } from "bun:test";
import { expect, live, promised, slow } from "@bayma/testing";
import { existsSync, mkdirSync } from "node:fs";
import net from "node:net";
import { join } from "node:path";
import {
  holdingFiles,
  restoreSandboxServer,
  saveSandboxServer,
  SandboxSaveOutlived,
  markSandboxResumed,
  parseSandboxHookMode,
  runSandboxHook,
  runSandboxHookCommand,
  sandboxHookSocket,
  sandboxSaved,
  serveSandboxHook,
  type SandboxHookHandlers,
} from "@bayma/engine";
import { nodeExecutable } from "../../../support/runtimes.ts";
import { SOCKET_TEMP_ROOT, withTempDir } from "../../../support/temp.ts";

/** The hook's module, as Node runs it from source. */
const SANDBOX_HOOK_MODULE = join(
  import.meta.dir,
  "..",
  "..",
  "..",
  "..",
  "packages",
  "core",
  "src",
  "mcp",
  "sandbox-hook.ts",
);

// The server runs under Node with its garbage collection exposed, as the
// image's entrypoint runs it, unless a test says otherwise.
beforeEach(() => {
  globalThis.gc = (() => undefined) as NodeJS.GCFunction;
});

afterEach(() => {
  markSandboxResumed();
  jest.useRealTimers();
  globalThis.gc = undefined;
});

/** A temporary state directory short enough for the hook's socket, wherever TMPDIR is. */
function withHookDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  return withTempDir(fn, SOCKET_TEMP_ROOT) as Promise<T>;
}

/** What a save of the test's catches. */
const CAUGHT = {
  generation: 7,
  running: [{ sessionId: "sess_a", execId: "exec_b" }],
};

/**
 * Handlers that record what they were asked, in order, and whether the server
 * was saved then, but for collections, which no runtime makes.
 */
function recording(): { calls: string[]; handlers: SandboxHookHandlers } {
  const calls: string[] = [];
  const saved = () => (sandboxSaved() ? "saved" : "running");
  return {
    calls,
    handlers: {
      save: async () => {
        calls.push(`save, ${saved()}`);
        return CAUGHT;
      },
      collect: async () => 0,
      restore: async (savedAtMs, stopReason) => {
        calls.push(
          `restore from ${typeof savedAtMs}${stopReason === undefined ? "" : `, stopped as ${stopReason}`}, ${saved()}`,
        );
      },
    },
  };
}

/** Lets the promise callbacks a fake clock's timers set off run. */
async function settle(): Promise<void> {
  for (let turn = 0; turn < 10; turn += 1) await Promise.resolve();
}

/** What the hook's server answers `request`, sent as is. */
function ask(dir: string, request: string): Promise<string> {
  return new Promise((resolve, reject) => {
    let answer = "";
    const socket = net.connect(sandboxHookSocket(dir), () =>
      socket.write(request),
    );
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => (answer += chunk));
    socket.on("end", () => resolve(answer));
    socket.on("error", reject);
  });
}

slow(
  "each mode the hook is run in reaches the server, saved until it runs on",
  "it waits on the machine's clock",
  promised(async () => {
    await withHookDir(async (dir) => {
      const { calls, handlers } = recording();
      const stop = await serveSandboxHook(dir, handlers);
      try {
        // A save answers what it caught; the others nothing.
        expect(JSON.parse((await runSandboxHook(dir, "save"))!)).toEqual(
          CAUGHT,
        );
        expect(sandboxSaved()).toBe(true);
        expect(await runSandboxHook(dir, "restore")).toBeUndefined();
        expect(sandboxSaved()).toBe(false);
        await runSandboxHook(dir, "save");
        expect(await runSandboxHook(dir, "resume")).toBeUndefined();
        expect(sandboxSaved()).toBe(false);
        expect(calls).toEqual([
          "save, saved",
          "restore from number, saved",
          "save, saved",
        ]);
      } finally {
        await stop();
      }
      expect(existsSync(sandboxHookSocket(dir))).toBe(false);
    });
  }),
);

slow(
  "a save waits for the work that holds files open to end, and its files to close, before it saves",
  "it waits on the machine's clock",
  promised(async () => {
    await withHookDir(async (dir) => {
      const { calls, handlers } = recording();
      const stop = await serveSandboxHook(dir, handlers);
      let finish = () => {};
      const copying = holdingFiles(
        () =>
          new Promise<void>((resolve) => {
            finish = () => {
              calls.push("copied");
              resolve();
            };
          }),
      );
      try {
        const saving = runSandboxHook(dir, "save");
        while (!sandboxSaved())
          await new Promise((resolve) => setTimeout(resolve, 5));
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(calls).toEqual([]);
        finish();
        await saving;
        await copying;
        expect(calls).toEqual(["copied", "save, saved"]);
      } finally {
        finish();
        await stop();
      }
    });
  }),
);

slow(
  "a save first stops the work that holds files open and stops rather than pausing, as a process does, then waits for it to end",
  "it waits on the machine's clock",
  promised(async () => {
    await withHookDir(async (dir) => {
      const { calls, handlers } = recording();
      const stop = await serveSandboxHook(dir, handlers);
      let finish = () => {};
      const installing = holdingFiles(
        () =>
          new Promise<void>((resolve) => {
            finish = () => {
              calls.push("ended");
              resolve();
            };
          }),
        () => {
          calls.push("stopped");
          setTimeout(finish, 50);
        },
      );
      try {
        await runSandboxHook(dir, "save");
        await installing;
        expect(calls).toEqual(["stopped", "ended", "save, saved"]);
        // Saved, no work starts, nor is stopped, until the server runs on.
        let started = false;
        const next = holdingFiles(
          async () => void (started = true),
          () => calls.push("stopped again"),
        );
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(started).toBe(false);
        await runSandboxHook(dir, "resume");
        await next;
        expect(started).toBe(true);
        expect(calls).toEqual(["stopped", "ended", "save, saved"]);
      } finally {
        finish();
        await stop();
      }
    });
  }),
);

slow(
  "a restore of a server not saved, or saved and resumed since, is refused",
  "it waits on the machine's clock",
  promised(async () => {
    await withHookDir(async (dir) => {
      const stop = await serveSandboxHook(dir, recording().handlers);
      try {
        const refusal = `the bayma server of ${dir} could not restore: the server was not saved, to be restored`;
        await expect(runSandboxHook(dir, "restore")).rejects.toThrow(refusal);
        await runSandboxHook(dir, "save");
        await runSandboxHook(dir, "resume");
        await expect(runSandboxHook(dir, "restore")).rejects.toThrow(refusal);
      } finally {
        await stop();
      }
    });
  }),
);

slow(
  "a save that ends the sandbox has the runtimes collect their garbage once it has what it caught, then collects the server's whole, and a save that leaves the sandbox running collects none",
  "it waits on the machine's clock",
  promised(async () => {
    await withHookDir(async (dir) => {
      const { calls, handlers } = recording();
      handlers.collect = async () => {
        calls.push(
          `runtimes collected, ${sandboxSaved() ? "saved" : "running"}`,
        );
        return 2;
      };
      globalThis.gc = ((options: NodeJS.GCOptions) =>
        void calls.push(
          `collected ${JSON.stringify(options)}`,
        )) as NodeJS.GCFunction;
      const stop = await serveSandboxHook(dir, handlers);
      try {
        await runSandboxHook(dir, "save", { leavesRunning: true });
        await runSandboxHook(dir, "resume");
        expect(calls).toEqual(["save, saved"]);
        await runSandboxHook(dir, "save");
        await runSandboxHook(dir, "resume");
        expect(calls).toEqual([
          "save, saved",
          "save, saved",
          "runtimes collected, saved",
          'collected {"type":"major","execution":"sync","flavor":"last-resort"}',
        ]);
        expect(await ask(dir, "save at once\n")).toBe(
          "a save is told nothing past its mode but leave-running, syncs, or both, in that order\n",
        );
      } finally {
        await stop();
      }
    });
  }),
);

slow(
  "a save that ends the sandbox ends the connections the server keeps idle, once it has collected, before it answers; a save that leaves the sandbox running ends none",
  "it waits on the machine's clock",
  promised(async () => {
    await withHookDir(async (dir) => {
      const { calls, handlers } = recording();
      handlers.collect = async () => {
        calls.push("collected");
        return 0;
      };
      handlers.ending = () =>
        void calls.push(`idle ended, ${sandboxSaved() ? "saved" : "running"}`);
      const stop = await serveSandboxHook(dir, handlers);
      try {
        await runSandboxHook(dir, "save", { leavesRunning: true });
        await runSandboxHook(dir, "resume");
        expect(calls).toEqual(["save, saved"]);
        await runSandboxHook(dir, "save");
        expect(calls).toEqual([
          "save, saved",
          "save, saved",
          "collected",
          "idle ended, saved",
        ]);
        await runSandboxHook(dir, "restore");
        expect(calls).toHaveLength(5);
      } finally {
        await stop();
      }
    });
  }),
);

slow(
  "a save whose host syncs the sandbox's filesystems once it is answered, as it says, leaves the server's own sync",
  "it waits on the machine's clock",
  promised(async () => {
    await withHookDir(async (dir) => {
      const told: boolean[] = [];
      const { handlers } = recording();
      handlers.save = async ({ hostSyncs }) => {
        told.push(hostSyncs);
        return CAUGHT;
      };
      const stop = await serveSandboxHook(dir, handlers);
      try {
        for (const request of [
          "save leave-running syncs\n",
          "save syncs\n",
          "save leave-running\n",
          "save\n",
        ]) {
          expect(JSON.parse((await ask(dir, request)).slice(3))).toEqual(
            CAUGHT,
          );
          await runSandboxHook(dir, "resume");
        }
        // The hook, which a host whose save syncs never runs, never says so.
        await runSandboxHook(dir, "save", { leavesRunning: true });
        await runSandboxHook(dir, "resume");
        expect(told).toEqual([true, true, false, false, false]);
        for (const request of [
          "save syncs leave-running\n",
          "save syncs syncs\n",
          "save leave-running leave-running\n",
        ])
          expect(await ask(dir, request)).toBe(
            "a save is told nothing past its mode but leave-running, syncs, or both, in that order\n",
          );
        expect(told).toHaveLength(5);
      } finally {
        await stop();
      }
    });
  }),
);

live(
  "a server's save syncs what sessions committed to storage unless its host syncs the sandbox's filesystems itself",
  promised(async () => {
    for (const hostSyncs of [false, true]) {
      const calls: string[] = [];
      const manager = {
        syncToStorage: async () => void calls.push("synced"),
        sandboxSaving: () => {
          calls.push("caught");
          return CAUGHT;
        },
      };
      expect(await saveSandboxServer(manager, { hostSyncs })).toEqual(CAUGHT);
      expect(calls).toEqual(hostSyncs ? ["caught"] : ["synced", "caught"]);
    }
  }),
);

live(
  "a save that ends the sandbox of a server Node runs without its garbage collection exposed collects none, said once",
  promised(async () => {
    await withHookDir(async (dir) => {
      globalThis.gc = undefined;
      const reports: string[] = [];
      const stderr = spyOn(process.stderr, "write").mockImplementation(
        (chunk) => {
          reports.push(String(chunk));
          return true;
        },
      );
      const stop = await serveSandboxHook(dir, recording().handlers);
      try {
        for (const _ of [1, 2]) {
          expect(JSON.parse((await runSandboxHook(dir, "save"))!)).toEqual(
            CAUGHT,
          );
          await runSandboxHook(dir, "resume");
        }
      } finally {
        stderr.mockRestore();
        await stop();
      }
      expect(reports).toEqual([
        "bayma: a save that ends the sandbox collects none of the server's garbage: Node runs the server without --expose-gc\n",
      ]);
    });
  }),
);

live(
  "the hook's command tells a save it leaves the sandbox running where given --leave-running, which a restore or resume run with the save's arguments takes nothing of",
  promised(async () => {
    await withHookDir(async (dir) => {
      const { calls, handlers } = recording();
      globalThis.gc = (() => void calls.push("collected")) as NodeJS.GCFunction;
      const stop = await serveSandboxHook(dir, handlers);
      const printed = spyOn(console, "log").mockImplementation(() => undefined);
      const mode = process.env.GVISOR_SAVE_RESTORE_AUTO_EXEC_MODE;
      try {
        for (const named of ["save", "resume", "save", "restore"]) {
          process.env.GVISOR_SAVE_RESTORE_AUTO_EXEC_MODE = named;
          await runSandboxHookCommand(["--state-dir", dir, "--leave-running"]);
        }
        await runSandboxHookCommand([
          "save",
          "--leave-running",
          "--state-dir",
          dir,
        ]);
        await runSandboxHookCommand(["resume", "--state-dir", dir]);
        expect(calls).toEqual([
          "save, saved",
          "save, saved",
          "restore from number, saved",
          "save, saved",
        ]);
        expect(printed.mock.calls).toEqual(
          [1, 2, 3].map(() => [JSON.stringify(CAUGHT)]),
        );
        await expect(
          runSandboxHookCommand([
            "save",
            "--leave-running",
            "--state-dir",
            dir,
            "--leave-running",
          ]),
        ).rejects.toThrow("option --leave-running may be provided only once");
      } finally {
        if (mode === undefined)
          delete process.env.GVISOR_SAVE_RESTORE_AUTO_EXEC_MODE;
        else process.env.GVISOR_SAVE_RESTORE_AUTO_EXEC_MODE = mode;
        printed.mockRestore();
        await stop();
      }
    });
  }),
);

live(
  "a save that fails leaves the server running, and the hook fails with why, which the server's log says too",
  promised(async () => {
    await withHookDir(async (dir) => {
      const { calls, handlers } = recording();
      const stop = await serveSandboxHook(dir, {
        ...handlers,
        save: async () => {
          throw new Error("storage is gone");
        },
      });
      const said: string[] = [];
      const stderr = spyOn(process.stderr, "write").mockImplementation(
        (chunk) => {
          said.push(String(chunk));
          return true;
        },
      );
      try {
        await expect(runSandboxHook(dir, "save")).rejects.toThrow(
          `the bayma server of ${dir} could not save: storage is gone`,
        );
        expect(sandboxSaved()).toBe(false);
        expect(calls).toEqual([]);
        // As is a restore refused, and a request the server cannot take.
        await expect(runSandboxHook(dir, "restore")).rejects.toThrow(
          "the server was not saved, to be restored",
        );
        expect(await ask(dir, "checkpoint\n")).toBe(
          "the sandbox hook's mode must be save, restore, resume, stop, not checkpoint\n",
        );
        expect(said).toEqual([
          "bayma: the sandbox hook's save failed: storage is gone\n",
          "bayma: the sandbox hook's restore failed: the server was not saved, to be restored\n",
          "bayma: the sandbox hook's request failed: the sandbox hook's mode must be save, restore, resume, stop, not checkpoint\n",
        ]);
      } finally {
        stderr.mockRestore();
        await stop();
      }
    });
  }),
);

slow(
  "a save no restore or resume follows is given up on, and said so",
  "it waits on the machine's clock",
  promised(async () => {
    await withHookDir(async (dir) => {
      jest.useFakeTimers();
      const { calls, handlers } = recording();
      const stop = await serveSandboxHook(dir, handlers);
      const stderr = spyOn(process.stderr, "write").mockImplementation(
        () => true,
      );
      try {
        await runSandboxHook(dir, "save");
        jest.advanceTimersByTime(10 * 60_000 - 1_000);
        await settle();
        expect(sandboxSaved()).toBe(true);
        jest.advanceTimersByTime(1_000);
        await settle();
        expect(sandboxSaved()).toBe(false);
        expect(calls).toEqual(["save, saved"]);
        expect(stderr).toHaveBeenCalledWith(
          "bayma: the server runs on, saved 600 s ago and neither restored nor resumed since\n",
        );
      } finally {
        stderr.mockRestore();
        await stop();
      }
    });
  }),
);

slow(
  "a second save is given up on only once it, too, is followed by nothing",
  "it waits on the machine's clock",
  promised(async () => {
    await withHookDir(async (dir) => {
      jest.useFakeTimers();
      const stop = await serveSandboxHook(dir, recording().handlers);
      const stderr = spyOn(process.stderr, "write").mockImplementation(
        () => true,
      );
      try {
        await runSandboxHook(dir, "save");
        jest.advanceTimersByTime(5 * 60_000);
        await runSandboxHook(dir, "save");
        // The first save's expiry.
        jest.advanceTimersByTime(5 * 60_000);
        await settle();
        expect(sandboxSaved()).toBe(true);
        expect(stderr).not.toHaveBeenCalled();
        jest.advanceTimersByTime(5 * 60_000);
        await settle();
        expect(sandboxSaved()).toBe(false);
      } finally {
        stderr.mockRestore();
        await stop();
      }
    });
  }),
);

live(
  "the hook's server answers no request longer than a mode and a restore's reason",
  promised(async () => {
    await withHookDir(async (dir) => {
      const { calls, handlers } = recording();
      const stop = await serveSandboxHook(dir, handlers);
      try {
        expect(await ask(dir, "s".repeat(300))).toBe(
          "the sandbox hook's request is too long\n",
        );
        // 141 characters, 273 bytes with the newline.
        expect(await ask(dir, `restore ${"é".repeat(132)}\n`)).toBe(
          "the sandbox hook's request is too long\n",
        );
        expect(await ask(dir, "checkpoint\n")).toBe(
          "the sandbox hook's mode must be save, restore, resume, stop, not checkpoint\n",
        );
        expect(calls).toEqual([]);
      } finally {
        await stop();
      }
    });
  }),
);

slow(
  "a restore passes on why its host stopped the sandbox, which no other mode is told, and which the hook and the server both take as one line of at most 256 bytes, an empty one as none",
  "it waits on the machine's clock",
  promised(async () => {
    await withHookDir(async (dir) => {
      const { calls, handlers } = recording();
      const stop = await serveSandboxHook(dir, handlers);
      try {
        await runSandboxHook(dir, "save");
        expect(
          await runSandboxHook(dir, "restore", {
            stopReason: "it ran out of its memory (4Gi)",
          }),
        ).toBeUndefined();
        // None, as a host that says nothing gives an empty variable, and as a
        // request with nothing after its space says.
        await runSandboxHook(dir, "save");
        await runSandboxHook(dir, "restore", { stopReason: "" });
        await runSandboxHook(dir, "save");
        expect(await ask(dir, "restore \n")).toBe("ok\n");
        expect(calls).toEqual([
          "save, saved",
          "restore from number, stopped as it ran out of its memory (4Gi), saved",
          "save, saved",
          "restore from number, saved",
          "save, saved",
          "restore from number, saved",
        ]);
        expect(await ask(dir, "resume as it was stopped\n")).toBe(
          "a resume is told nothing past its mode\n",
        );
        await expect(
          runSandboxHook(dir, "restore", {
            stopReason: "it ran out\nof its memory",
          }),
        ).rejects.toThrow(
          "the reason the sandbox stopped must be one line (BAYMA_SANDBOX_STOP_REASON)",
        );
        await expect(
          runSandboxHook(dir, "restore", { stopReason: "é".repeat(129) }),
        ).rejects.toThrow(
          "the reason the sandbox stopped must be at most 256 bytes (BAYMA_SANDBOX_STOP_REASON)",
        );
        // Sent to the server as is, past what the hook refuses.
        await runSandboxHook(dir, "save");
        expect(await ask(dir, `restore ${"é".repeat(129)}\n`)).toBe(
          "the reason the sandbox stopped must be at most 256 bytes\n",
        );
        expect(calls).toHaveLength(7);
      } finally {
        await stop();
      }
    });
  }),
);

slow(
  "the hook's server closes a connection that sends no request",
  "it waits on the machine's clock",
  promised(async () => {
    await withHookDir(async (dir) => {
      const { calls, handlers } = recording();
      const stop = await serveSandboxHook(dir, handlers);
      try {
        const connectedAtMs = Date.now();
        expect(await ask(dir, "")).toBe("");
        expect(Date.now() - connectedAtMs).toBeGreaterThanOrEqual(4_900);
        expect(calls).toEqual([]);
      } finally {
        await stop();
      }
    });
  }),
  { millis: 10_000 },
);

slow(
  "the hook's server answers a request that came while it did not run, as a restored server waiting for its pages does not, however long that was",
  "it waits on the machine's clock",
  promised(async () => {
    await withHookDir(async (dir) => {
      // The server, under Node, as bayma runs: told to, it runs no more for
      // longer than a request may take to come, in a turn of its event loop
      // after which Node runs its timers before it reads what came meanwhile.
      const server = Bun.spawn(
        [
          nodeExecutable(),
          "--disable-warning=ExperimentalWarning",
          "--input-type=module",
          "-e",
          `const { serveSandboxHook } = await import(${JSON.stringify(SANDBOX_HOOK_MODULE)});
        await serveSandboxHook(${JSON.stringify(dir)}, { save: async () => ({ generation: 0, running: [] }), collect: async () => 0, restore: async () => {} });
        console.log("serving");
        process.stdin.on("data", () =>
          setImmediate(() => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 6_500)),
        );`,
        ],
        { stdin: "pipe", stdout: "pipe" },
      );
      try {
        const said = server.stdout.getReader();
        for (let out = ""; !out.includes("serving\n");)
          out += new TextDecoder().decode((await said.read()).value);
        const socket = net.connect(sandboxHookSocket(dir));
        let answer = "";
        socket.setEncoding("utf8");
        socket.on("data", (chunk) => (answer += chunk));
        const ended = new Promise<void>((resolve) => {
          socket.on("close", () => resolve());
          socket.on("error", () => undefined);
        });
        await new Promise((resolve) => socket.once("connect", resolve));
        // Taken, the server stops running; the hook's request comes meanwhile.
        await new Promise((resolve) => setTimeout(resolve, 200));
        server.stdin.write("stall\n");
        server.stdin.flush();
        await new Promise((resolve) => setTimeout(resolve, 500));
        socket.write("resume\n");
        await ended;
        expect(answer).toBe("ok\n");
      } finally {
        server.kill();
        await server.exited;
      }
    });
  }),
  { millis: 20_000 },
);

live(
  "the hook fails when no server serves the state directory",
  promised(async () => {
    await withHookDir(async (dir) => {
      await expect(runSandboxHook(dir, "save")).rejects.toThrow(
        `no bayma server answers on ${sandboxHookSocket(dir)}`,
      );
    });
  }),
);

live(
  "a state directory too deep for a Unix socket serves no hook, and says so",
  promised(async () => {
    await withHookDir(async (root) => {
      const dir = join(root, "d".repeat(100));
      mkdirSync(dir);
      const reports: string[] = [];
      const stderr = spyOn(process.stderr, "write").mockImplementation(
        (chunk) => {
          reports.push(String(chunk));
          return true;
        },
      );
      try {
        const stop = await serveSandboxHook(dir, recording().handlers);
        await stop();
      } finally {
        stderr.mockRestore();
      }
      expect(reports).toEqual([
        `bayma: no sandbox hook is served: its socket, ${sandboxHookSocket(dir)}, would be longer than a Unix socket's path may be\n`,
      ]);
      expect(existsSync(sandboxHookSocket(dir))).toBe(false);
    });
  }),
);

live(
  "the hook's mode is one gVisor names",
  promised(() => {
    expect(parseSandboxHookMode("restore")).toBe("restore");
    for (const mode of [undefined, "", "Save", "checkpoint"])
      expect(() => parseSandboxHookMode(mode)).toThrow(
        "the sandbox hook's mode must be save, restore, resume",
      );
  }),
);

live(
  "a restored server tells its sessions, and does not where the fence refuses",
  promised(() => {
    const calls: string[] = [];
    const manager = (refuses: boolean) => ({
      assertSandboxRestorable: () => {
        calls.push("fence");
        if (refuses) throw new Error("the state directory has moved on");
      },
      sandboxRestored: (savedAtMs: number, stopReason?: string) =>
        void calls.push(
          `sessions told of ${savedAtMs}${stopReason === undefined ? "" : `, stopped as ${stopReason}`}`,
        ),
    });

    restoreSandboxServer(manager(false), 7);
    expect(calls.splice(0)).toEqual(["fence", "sessions told of 7"]);
    restoreSandboxServer(manager(false), 7, "it ran out of its memory (4Gi)");
    expect(calls.splice(0)).toEqual([
      "fence",
      "sessions told of 7, stopped as it ran out of its memory (4Gi)",
    ]);
    // Refused, the restore fails, and the server it would have restored does
    // nothing.
    expect(() => restoreSandboxServer(manager(true), 7)).toThrow(
      "the state directory has moved on",
    );
    expect(calls.splice(0)).toEqual(["fence"]);
  }),
);

slow(
  "a server restored from a save its state directory moved on from stays saved, and one whose restore fails otherwise runs on",
  "it waits on the machine's clock",
  promised(async () => {
    await withHookDir(async (dir) => {
      for (const [failure, staysSaved] of [
        [
          new SandboxSaveOutlived(
            "the state directory has moved on since this save",
          ),
          true,
        ],
        [new Error("the notices were not persisted"), false],
      ] as const) {
        const { handlers } = recording();
        const stop = await serveSandboxHook(dir, {
          ...handlers,
          restore: async () => {
            throw failure;
          },
        });
        try {
          await runSandboxHook(dir, "save");
          await expect(runSandboxHook(dir, "restore")).rejects.toThrow(
            failure.message,
          );
          expect(sandboxSaved()).toBe(staysSaved);
        } finally {
          await stop();
          markSandboxResumed();
        }
      }
    });
  }),
);

slow(
  "a stop asked while the server is saved waits for it to run on, and a restore from the save leaves it as the old pod's",
  "it waits on the machine's clock",
  promised(async () => {
    await withHookDir(async (dir) => {
      for (const after of ["resume", "restore", "none"] as const) {
        const { calls, handlers } = recording();
        const stopCalls: string[] = [];
        handlers.stop = {
          restored: () => stopCalls.push("restored"),
          resumed: () => stopCalls.push("resumed"),
          goOn: (reason) => stopCalls.push(`goOn: ${reason}`),
        };
        const stop = await serveSandboxHook(dir, handlers);
        try {
          if (after !== "none") {
            await runSandboxHook(dir, "save");
            // Saved, the stop waits: going on would write over the save.
            await runSandboxHook(dir, "stop");
            expect(stopCalls).toEqual([]);
            await runSandboxHook(dir, after);
            expect(stopCalls).toEqual(
              after === "resume"
                ? [
                    "resumed",
                    "goOn: sandbox-hook stop asked it to as the server was saved",
                  ]
                : ["restored"],
            );
            if (after === "restore") {
              // The old pod's stop asks nothing of the restored server: a save
              // of it the server then runs on from goes on with none.
              await runSandboxHook(dir, "save");
              await runSandboxHook(dir, "resume");
              expect(stopCalls).toEqual(["restored", "resumed"]);
            }
          } else {
            // Running, it goes on at once.
            await runSandboxHook(dir, "stop");
            expect(stopCalls).toEqual(["goOn: sandbox-hook stop asked it to"]);
          }
          expect(calls.length).toBe({ resume: 1, restore: 3, none: 0 }[after]);
        } finally {
          await stop();
          markSandboxResumed();
        }
      }
    });
  }),
);
