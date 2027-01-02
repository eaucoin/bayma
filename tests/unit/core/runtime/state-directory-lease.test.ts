import { expect, live, promised } from "@bayma/testing";
import { mkdirSync, rmdirSync } from "node:fs";
import { createEngine } from "@bayma/engine";
import { bun } from "@bayma/runtime-bun";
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
      const first = await createEngine([bun], config, () => undefined);
      await expect(
        createEngine([bun], config, () => undefined),
      ).rejects.toThrow("Bayma state directory is already in use");

      await first.shutdown();
      const restarted = await createEngine([bun], config, () => undefined);
      await restarted.shutdown();
    });
  }),
);

live(
  "an engine whose start fails lets go of its state directory",
  promised(async () => {
    await withTempDir(async (root) => {
      const config = {
        stateDir: `${root}/state`,
        maxSessions: 8,
        warnUsagePercent: 75,
        defaultCols: 80,
        defaultRows: 24,
      };
      // What the catalog's load cannot read, once the runtimes are there.
      mkdirSync(`${config.stateDir}/generation.json`, { recursive: true });
      await expect(
        createEngine([bun], config, () => undefined),
      ).rejects.toThrow();
      rmdirSync(`${config.stateDir}/generation.json`);
      const recovered = await createEngine([bun], config, () => undefined);
      await recovered.shutdown();
    });
  }),
);
