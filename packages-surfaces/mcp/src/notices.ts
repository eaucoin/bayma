/** What an exec is told, in words, of how its session came back. */
import {
  type ExecNotice,
  type OutgrownBudget,
  type Restart,
} from "@bayma/model";
import { DateTime, Match } from "effect";

const instant = (atMs: number): string =>
  DateTime.formatIso(DateTime.makeUnsafe(atMs));

/** `text` of `value`, and nothing where there is none. */
const where = <A>(value: A | undefined, text: (value: A) => string): string =>
  value === undefined ? "" : text(value);

const AFRESH =
  "afresh: the session had no checkpoint committed, and none of its state survived";

/** What a session whose runtime was started again came back from, and so what of it survived. */
const startedAgain = (restart: Restart | undefined): string =>
  restart?.from === "fresh"
    ? AFRESH
    : `from its checkpoint${where(
        restart?.checkpointAtMs,
        (atMs) => ` committed at ${instant(atMs)}`,
      )}: only its checkpointed state survived, and the rest of its live state is gone`;

const mebibytes = (bytes: number): string =>
  `${Math.round(bytes / 1024 ** 2)} MiB`;

const outgrown = ({
  grewBytes,
  budgetBytes,
  keepsOfEachCell,
  from,
  stoodDownBytes,
}: OutgrownBudget): string =>
  [
    `bayma: this session's runtime came to hold ${mebibytes(grewBytes)} more than it held as it started, past the server's runtime memory budget of ${mebibytes(budgetBytes)}`,
    where(keepsOfEachCell, (kept) => `, as it keeps ${kept}`),
    `, so it was started again ${
      from === "fresh"
        ? AFRESH
        : "from its checkpoint: only its checkpointed state survived, and the rest of its live state is gone"
    }.`,
    where(
      stoodDownBytes,
      (bytes) =>
        ` Restored, it already holds ${mebibytes(bytes)} more than it started with, past the budget too, so the budget stands down for this session until it is closed.`,
    ),
  ].join("");

// CRIU restores every TCP connection closed, as bayma runs it with --tcp-close, those whose both ends
// it restored, over loopback, too. gVisor's netstack saves and restores a TCP connection over a link
// it can save, as its loopback is, with the rest of the sandbox. One over the sandbox's own network it
// ends where its host keeps it from migrating connections (allow-live-tcp-migration), and otherwise
// brings back only where the restored sandbox still has the connection's address.
export const told = (notice: ExecNotice): string =>
  Match.value(notice.returnedFrom).pipe(
    Match.when(
      "checkpoint",
      () =>
        `bayma: this session came back from its checkpoint after the server it ran in stopped${where(
          notice.unrestorable,
          (why) => `, as its process snapshot cannot be restored here: ${why}`,
        )}; only its checkpointed state survived, and the rest of its live state is gone, any threads and processes it ran in the background among it.`,
    ),
    Match.when(
      "process_snapshot",
      () =>
        "bayma: this session came back whole after the server it ran in stopped; its live state survived, but its network connections were closed, those over loopback too.",
    ),
    Match.when(
      "sandbox_snapshot",
      () =>
        `bayma: this session came back whole with bayma's sandbox, restored from a snapshot${where(
          notice.snapshotAtMs,
          (atMs) => ` taken at ${instant(atMs)}`,
        )}${
          notice.stopReason === undefined
            ? "; its live state is as it was then"
            : `, after the sandbox was stopped as ${notice.stopReason}; its live state is as it was then, so what ran in it since is gone`
        }. Its connections over loopback, within the sandbox, are as they were too, but those beyond it were closed, unless the sandbox came back at the same address and its host kept them.`,
    ),
    Match.when("memory_budget", () =>
      notice.memory === undefined
        ? "bayma: this session's runtime came to hold more than the server's runtime memory budget, so it was started again."
        : outgrown(notice.memory),
    ),
    Match.when("memory_kill", () => {
      const limit = notice.memoryKill?.limit ?? null;
      return `bayma: this session's runtime ${
        limit === null
          ? "ran out of memory"
          : `ran out of its container's memory (${limit})`
      } and was killed by the kernel, so it was started again ${startedAgain(notice.memoryKill)}.`;
    }),
    Match.when(
      "runtime_exit",
      () =>
        `bayma: this session's runtime process ended, so it was started again ${startedAgain(notice.restart)}.`,
    ),
    Match.when(
      "interrupt",
      () =>
        `bayma: the interrupted exec could be stopped only with this session's runtime, which was started again ${startedAgain(notice.restart)}.`,
    ),
    Match.exhaustive,
  );
