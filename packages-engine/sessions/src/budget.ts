/**
 * The runtime memory budget: how much more a session's runtime may come to hold of its own than it
 * held as it started. One that holds more, once an exec has ended, is started again.
 */
import { type RuntimeId } from "@bayma/model";
import { Option } from "effect";

/** The budget of a runtime that keeps something of every cell, where the server is told none: 2 GiB. */
export const DEFAULT_MEMORY_BUDGET_BYTES = 2 * 1024 ** 3;

/**
 * The budget, in bytes, 0 for none: of the runtimes that keep something of every cell they run, of
 * all of them, and of each, which comes before both. A runtime it does not cover has none: one that
 * holds much, as a Python session that holds a model does, holds it as its user means it to.
 */
export interface MemoryBudget {
  readonly keeping?: number | undefined;
  readonly all?: number | undefined;
  readonly runtimes?: Readonly<Partial<Record<RuntimeId, number>>> | undefined;
}

/** The budget `budget` gives a runtime that `keeps` something of every cell, or does not. */
export const budgetOf = (
  budget: MemoryBudget,
  runtimeId: RuntimeId,
  keeps: Option.Option<string>,
): number =>
  budget.runtimes?.[runtimeId] ??
  budget.all ??
  (Option.isSome(keeps) ? (budget.keeping ?? DEFAULT_MEMORY_BUDGET_BYTES) : 0);

/** `bytes` in MiB, whole, as an operator is told them. */
export const mebibytes = (bytes: number): string =>
  `${Math.round(bytes / 1024 ** 2)} MiB`;
