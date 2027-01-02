/** What a server is told of how it runs sessions. */
import { type MemoryBudget } from "./budget.ts";
import { type Retention } from "./retention.ts";

export interface Settings extends Retention {
  /** The size of the terminal a session is said to have, which is kept with it. */
  readonly cols: number;
  readonly rows: number;
  readonly memoryBudget: MemoryBudget;
  /**
   * Whether a runtime that can reads the session's checkpoint only as an exec does, and commits none
   * where an exec left it as it was.
   */
  readonly checkpointReuse: boolean;
}
