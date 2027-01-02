import { createEngine, type Engine, type EngineConfig } from "@bayma/engine";
import { bun } from "@bayma/runtime-bun";
import type { FakeRuntime } from "./fake-runtime.ts";

/** An engine on `stateDir`, its one runtime Bun's, run by `fake`. */
export function engineOn(
  stateDir: string,
  fake: FakeRuntime,
  options: Partial<EngineConfig> = {},
): Promise<Engine> {
  return createEngine(
    [bun],
    {
      stateDir,
      maxSessions: 8,
      warnUsagePercent: 75,
      defaultCols: 80,
      defaultRows: 24,
      runtimes: new Map([["bun", fake.runtime]]),
      ...options,
    },
    () => undefined,
  );
}
