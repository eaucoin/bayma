import {
  killIfStill as kill,
  type MappingProcess,
  procHidepid as hidepidIn,
  processesMapping as mapping,
} from "@bayma/process";
import { Option } from "effect";
import { run } from "../effect.ts";

export type { MappingProcess };

/** See @bayma/process. */
export function processesMapping(
  roots: readonly string[],
): Promise<readonly MappingProcess[]> {
  return run(mapping(roots));
}

/** See @bayma/process. */
export function killIfStill(found: MappingProcess): Promise<boolean> {
  return run(kill(found));
}

/** See @bayma/process: null where it hides no process. */
export function procHidepid(mounts: string): string | null {
  return Option.getOrNull(hidepidIn(mounts));
}
