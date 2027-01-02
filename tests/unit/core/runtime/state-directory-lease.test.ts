import { expect, live, promised } from "@bayma/testing";
import { mkdirSync, rmdirSync } from "node:fs";
import { createEngine } from "@bayma/engine";
import { bunAdapter } from "@bayma/runtime-bun";
import { engineOn } from "../../../support/fake-engine.ts";
import { FakeTransport } from "../../../support/fake-transport.ts";
import { withTempDir } from "../../../support/temp.ts";

live(
  "runtime wiring holds its state lease through shutdown",
  promised(async () => {
    await withTempDir(async (root) => {
      const config = {
        stateDir: `${root}/state`,
        maxSessions: 8,
        warnUsagePercent: 75,
        defaultCols: 80,
        defaultRows: 24,
      };
      const first = await createEngine([bunAdapter], config, () => undefined);
      await expect(
        createEngine([bunAdapter], config, () => undefined),
      ).rejects.toThrow("Bayma state directory is already in use");

      await first.shutdown();
      const restarted = await createEngine(
        [bunAdapter],
        config,
        () => undefined,
      );
      await restarted.shutdown();
    });
  }),
);

live(
  "initialization cleanup stops transport before releasing state",
  promised(async () => {
    await withTempDir(async (root) => {
      const stateDir = `${root}/state`;
      // What the catalog's load cannot read, once the runtimes are there.
      mkdirSync(`${stateDir}/generation.json`, { recursive: true });
      let signalShutdownStarted!: () => void;
      const shutdownStarted = new Promise<void>((resolve) => {
        signalShutdownStarted = resolve;
      });
      let allowShutdown!: () => void;
      const shutdownAllowed = new Promise<void>((resolve) => {
        allowShutdown = resolve;
      });
      const transport = bunAdapter.createTransport();
      const creation = createEngine(
        [
          {
            adapter: bunAdapter,
            transport: {
              ...transport,
              shutdown: async () => {
                signalShutdownStarted();
                await shutdownAllowed;
                await transport.shutdown();
              },
            },
          },
        ],
        {
          stateDir,
          maxSessions: 8,
          warnUsagePercent: 75,
          defaultCols: 80,
          defaultRows: 24,
        },
        () => undefined,
      );

      await shutdownStarted;
      await expect(engineOn(stateDir, new FakeTransport())).rejects.toThrow(
        "Bayma state directory is already in use",
      );
      allowShutdown();
      await expect(creation).rejects.toThrow();
      rmdirSync(`${stateDir}/generation.json`);
      const recovered = await engineOn(stateDir, new FakeTransport());
      await recovered.shutdown();
    });
  }),
);
