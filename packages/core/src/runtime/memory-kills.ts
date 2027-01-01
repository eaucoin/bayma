import { Cgroup, layer as cgroupLayer, type MemoryKill } from "@bayma/process";
import { Effect, Option } from "effect";
import { run } from "../effect.ts";

export {
  killedFirst,
  KILLED_FIRST,
  type MemoryKill,
  ranOutOf,
} from "@bayma/process";

/**
 * How a runtime ended that the kernel killed for its memory, as its
 * transport tells it, which its session comes back from rather than being
 * quarantined.
 */
export class RuntimeMemoryKilled extends Error {
  readonly kill: MemoryKill;

  constructor(message: string, kill: MemoryKill) {
    super(message);
    this.name = "RuntimeMemoryKilled";
    this.kill = kill;
  }
}

/**
 * Counts the kills for memory of the cgroup at `directory` now, as a process
 * starts: what tells, as it dies, whether one since was its own, or null.
 */
export async function watchMemoryKills(
  directory?: string,
): Promise<() => Promise<MemoryKill | null>> {
  const kills = await run(
    Effect.provide(
      Effect.flatMap(Cgroup, ({ watchKills }) => watchKills),
      cgroupLayer(directory),
    ),
  );
  return async () => Option.getOrNull(await run(kills));
}
