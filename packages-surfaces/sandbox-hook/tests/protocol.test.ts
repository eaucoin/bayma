/** What is said over the hook's socket, which hosts other than the hook say too. */
import { always, expect, test } from "@bayma/testing";
import { Effect, Option, Result, Schema } from "effect";

import {
  formatRequest,
  type HookRequest,
  MAX_STOP_REASON_BYTES,
  parseRequest,
} from "../src/index.ts";

/** What each line asks, or why it is refused. */
const read = (line: string) =>
  Effect.map(Effect.result(parseRequest(line)), (asked) =>
    Result.match(asked, {
      onSuccess: (request): HookRequest | string => request,
      onFailure: ({ message }) => message,
    }),
  );

test(
  "each line asks what it always has",
  Effect.gen(function* () {
    const lines = [
      "save",
      "save leave-running",
      "save syncs",
      "save leave-running syncs",
      "save syncs leave-running",
      "save syncs syncs",
      "save at once",
      "save ",
      "restore",
      "restore it ran out of its memory (4Gi)",
      "restore ",
      `restore ${"é".repeat(129)}`,
      "resume",
      "resume now",
      "stop",
      "stop now",
      "",
      "pause",
    ];
    expect(
      (yield* Effect.forEach(lines, (line) =>
        Effect.map(
          read(line),
          (asked) => `${line.slice(0, 40)}: ${JSON.stringify(asked)}`,
        ),
      )).join("\n"),
    ).toMatchInlineSnapshot(`
      "save: {"mode":"save","leavesRunning":false,"hostSyncs":false}
      save leave-running: {"mode":"save","leavesRunning":true,"hostSyncs":false}
      save syncs: {"mode":"save","leavesRunning":false,"hostSyncs":true}
      save leave-running syncs: {"mode":"save","leavesRunning":true,"hostSyncs":true}
      save syncs leave-running: "a save is told nothing past its mode but leave-running, syncs, or both, in that order"
      save syncs syncs: "a save is told nothing past its mode but leave-running, syncs, or both, in that order"
      save at once: "a save is told nothing past its mode but leave-running, syncs, or both, in that order"
      save : "a save is told nothing past its mode but leave-running, syncs, or both, in that order"
      restore: {"mode":"restore","stopReason":{"_id":"Option","_tag":"None"}}
      restore it ran out of its memory (4Gi): {"mode":"restore","stopReason":{"_id":"Option","_tag":"Some","value":"it ran out of its memory (4Gi)"}}
      restore : {"mode":"restore","stopReason":{"_id":"Option","_tag":"None"}}
      restore éééééééééééééééééééééééééééééééé: "the reason the sandbox stopped must be at most 256 bytes"
      resume: {"mode":"resume"}
      resume now: "a resume is told nothing past its mode"
      stop: {"mode":"stop"}
      stop now: "a stop is told nothing past its mode"
      : "the sandbox hook's mode must be save, restore, resume, stop, not "
      pause: "the sandbox hook's mode must be save, restore, resume, stop, not pause""
    `);
  }),
);

const REQUEST = Schema.Union([
  Schema.Struct({
    mode: Schema.Literal("save"),
    leavesRunning: Schema.Boolean,
    hostSyncs: Schema.Boolean,
  }),
  Schema.Struct({
    mode: Schema.Literal("restore"),
    stopReason: Schema.Option(
      Schema.String.check(Schema.isPattern(/^[ -~]{1,256}$/u)),
    ),
  }),
  Schema.Struct({ mode: Schema.Literals(["resume", "stop"]) }),
]);

test(
  "what is asked is what is heard",
  always(REQUEST, (request) =>
    Effect.map(parseRequest(formatRequest(request)), (heard) => {
      expect(heard).toEqual(request);
    }),
  ),
);

test(
  "a reason as long as may be passes, and is of bytes",
  Effect.gen(function* () {
    const reason = "é".repeat(MAX_STOP_REASON_BYTES / 2);
    expect(yield* parseRequest(`restore ${reason}`)).toEqual({
      mode: "restore",
      stopReason: Option.some(reason),
    });
  }),
);
