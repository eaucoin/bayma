/** What an exec is told of how its session came back. */
import { expect, test } from "@bayma/testing";
import { Effect } from "effect";

import { told } from "../src/index.ts";

type Notice = Parameters<typeof told>[0];

const TIB = 1024 ** 4;

const NOTICES = [
  ["from its checkpoint", { returnedFrom: "checkpoint" }],
  [
    "from its checkpoint, its snapshot of no use",
    {
      returnedFrom: "checkpoint",
      unrestorable: "it was taken by bayma 0.0.1",
    },
  ],
  ["whole", { returnedFrom: "process_snapshot" }],
  ["with its sandbox", { returnedFrom: "sandbox_snapshot" }],
  [
    "with its sandbox, which was stopped",
    {
      returnedFrom: "sandbox_snapshot",
      snapshotAtMs: 0,
      stopReason: "it ran out of its memory (4Gi)",
    },
  ],
  ["past its budget", { returnedFrom: "memory_budget" }],
  [
    "past its budget, by how much",
    {
      returnedFrom: "memory_budget",
      memory: { grewBytes: TIB, budgetBytes: TIB / 2, from: "fresh" },
    },
  ],
  [
    "past its budget, and still",
    {
      returnedFrom: "memory_budget",
      memory: {
        grewBytes: TIB,
        budgetBytes: TIB / 2,
        from: "checkpoint",
        keepsOfEachCell: "its assembly",
        stoodDownBytes: TIB,
      },
    },
  ],
  ["killed", { returnedFrom: "memory_kill" }],
  [
    "killed, at its limit",
    {
      returnedFrom: "memory_kill",
      memoryKill: { limit: "4Gi", from: "checkpoint", checkpointAtMs: 0 },
    },
  ],
  ["ended", { returnedFrom: "runtime_exit", restart: { from: "fresh" } }],
  [
    "interrupted",
    {
      returnedFrom: "interrupt",
      restart: { from: "checkpoint", checkpointAtMs: 0 },
    },
  ],
] satisfies ReadonlyArray<readonly [string, Notice]>;

test(
  "each way a session may have come back is told in full",
  Effect.sync(() => {
    expect(
      Object.fromEntries(NOTICES.map(([name, notice]) => [name, told(notice)])),
    ).toMatchInlineSnapshot(`
      {
        "ended": "bayma: this session's runtime process ended, so it was started again afresh: the session had no checkpoint committed, and none of its state survived.",
        "from its checkpoint": "bayma: this session came back from its checkpoint after the server it ran in stopped; only its checkpointed state survived, and the rest of its live state is gone, any threads and processes it ran in the background among it.",
        "from its checkpoint, its snapshot of no use": "bayma: this session came back from its checkpoint after the server it ran in stopped, as its process snapshot cannot be restored here: it was taken by bayma 0.0.1; only its checkpointed state survived, and the rest of its live state is gone, any threads and processes it ran in the background among it.",
        "interrupted": "bayma: the interrupted exec could be stopped only with this session's runtime, which was started again from its checkpoint committed at 1970-01-01T00:00:00.000Z: only its checkpointed state survived, and the rest of its live state is gone.",
        "killed": "bayma: this session's runtime ran out of memory and was killed by the kernel, so it was started again from its checkpoint: only its checkpointed state survived, and the rest of its live state is gone.",
        "killed, at its limit": "bayma: this session's runtime ran out of its container's memory (4Gi) and was killed by the kernel, so it was started again from its checkpoint committed at 1970-01-01T00:00:00.000Z: only its checkpointed state survived, and the rest of its live state is gone.",
        "past its budget": "bayma: this session's runtime came to hold more than the server's runtime memory budget, so it was started again.",
        "past its budget, and still": "bayma: this session's runtime came to hold 1048576 MiB more than it held as it started, past the server's runtime memory budget of 524288 MiB, as it keeps its assembly, so it was started again from its checkpoint: only its checkpointed state survived, and the rest of its live state is gone. Restored, it already holds 1048576 MiB more than it started with, past the budget too, so the budget stands down for this session until it is closed.",
        "past its budget, by how much": "bayma: this session's runtime came to hold 1048576 MiB more than it held as it started, past the server's runtime memory budget of 524288 MiB, so it was started again afresh: the session had no checkpoint committed, and none of its state survived.",
        "whole": "bayma: this session came back whole after the server it ran in stopped; its live state survived, but its network connections were closed, those over loopback too.",
        "with its sandbox": "bayma: this session came back whole with bayma's sandbox, restored from a snapshot; its live state is as it was then. Its connections over loopback, within the sandbox, are as they were too, but those beyond it were closed, unless the sandbox came back at the same address and its host kept them.",
        "with its sandbox, which was stopped": "bayma: this session came back whole with bayma's sandbox, restored from a snapshot taken at 1970-01-01T00:00:00.000Z, after the sandbox was stopped as it ran out of its memory (4Gi); its live state is as it was then, so what ran in it since is gone. Its connections over loopback, within the sandbox, are as they were too, but those beyond it were closed, unless the sandbox came back at the same address and its host kept them.",
      }
    `);
  }),
);
