/** What an exec comes to, by what is told of it: each is one a history may hold. */
import { always, expect, test } from "@bayma/testing";
import { Effect, Option, Schema } from "effect";

import {
  type CheckpointCodec,
  ended,
  Exec,
  ExecHistory,
  incompatible,
  interrupted,
  InterruptionReason,
  isPending,
  JSON_CODEC,
  Millis,
  noticeAfter,
  saying,
  started,
} from "../src/index.ts";

const queued: Exec = {
  execId: "exec_1",
  code: "1 + 1",
  status: "queued",
  submittedAtMs: 100,
  messages: [],
};

/** What comes of an exec: when it starts, when it says each thing, and how and when it ends. */
const Life = Schema.Struct({
  startAtMs: Millis,
  saidAtMs: Schema.Array(Millis),
  endAtMs: Millis,
  how: Schema.Union([InterruptionReason, Schema.Literals(["ok", "error"])]),
});

test(
  "an exec is one a history may hold at each step of its life, whatever the clock says",
  always(Life, ({ startAtMs, saidAtMs, endAtMs, how }) =>
    Effect.sync(() => {
      const holds = Schema.is(Exec);
      let exec = started(queued, startAtMs);
      expect(holds(exec)).toBe(true);
      for (const atMs of saidAtMs) {
        const [next, message] = saying(
          exec,
          { kind: "stdout", text: "said" },
          atMs,
        );
        exec = next;
        expect(exec.messages.at(-1)).toBe(message);
        expect(holds(exec)).toBe(true);
      }
      exec = ended(exec, how, endAtMs);
      expect(isPending(exec)).toBe(false);
      expect(holds(exec)).toBe(true);
    }),
  ),
);

test(
  "what ran them gone, execs that had yet to end are interrupted, one that never started having lasted nothing",
  Effect.sync(() => {
    const done = ended(started(queued, 110), "ok", 130);
    const running = started({ ...queued, execId: "exec_2" }, 120);
    const waiting = { ...queued, execId: "exec_3" };
    const after = interrupted([done, running, waiting], "runtime_stopped", 150);
    expect(
      after.map(({ status, durationMs }) => ({ status, durationMs })),
    ).toEqual([
      { status: "ok", durationMs: 20 },
      { status: "interrupted", durationMs: 30 },
      { status: "interrupted", durationMs: 0 },
    ]);
    expect(Schema.is(ExecHistory)(after)).toBe(true);
  }),
);

test(
  "a notice of what a session lost stands over one of a sandbox's restore, whose latest is told",
  Effect.sync(() => {
    const lost = { returnedFrom: "checkpoint" } as const;
    const restored = { returnedFrom: "sandbox_snapshot" } as const;
    const again = { ...restored, snapshotAtMs: 2 };
    expect(noticeAfter(Option.none(), restored)).toBe(restored);
    expect(noticeAfter(Option.some(restored), again)).toBe(again);
    expect(noticeAfter(Option.some(restored), lost)).toBe(lost);
    expect(noticeAfter(Option.some(lost), restored)).toBe(lost);
  }),
);

test(
  "a checkpoint is restored by the runtime that wrote it, in an encoding that it has",
  Effect.sync(() => {
    const checkpoint = { ...JSON_CODEC, runtimeId: "bun" };
    const says = (change: Partial<CheckpointCodec & { runtimeId: string }>) =>
      Option.getOrNull(
        incompatible({ ...checkpoint, ...change }, "bun", [JSON_CODEC]),
      );
    expect(says({})).toBe(null);
    expect(says({ runtimeId: "legacy" })).toBe(null);
    expect(says({ runtimeId: "python" })).toBe(
      "checkpoint runtime python is incompatible with bun",
    );
    expect(says({ runtimeId: "python", codecId: "pickle" })).toBe(
      "checkpoint runtime python is incompatible with bun",
    );
    expect(says({ codecVersion: 2 })).toBe(
      "checkpoint codec json-v1@2/json-inline is incompatible with bun",
    );
  }),
);
