import {
  createEngine,
  type Engine,
  type EngineConfig,
  type RuntimeTransport,
} from "@bayma/engine";
import { bunAdapter } from "@bayma/runtime-bun";

/** An engine on `stateDir`, its one runtime Bun's adapter over `transport`. */
export function engineOn(
  stateDir: string,
  transport: RuntimeTransport,
  options: Partial<EngineConfig> = {},
): Promise<Engine> {
  return createEngine(
    [{ adapter: bunAdapter, transport }],
    {
      stateDir,
      maxSessions: 8,
      warnUsagePercent: 75,
      defaultCols: 80,
      defaultRows: 24,
      ...options,
    },
    () => undefined,
  );
}
