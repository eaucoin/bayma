/** What Python's harness is run with and told. */
import {
  inFile,
  inPayload,
  machine,
  PREFIX,
  running,
  submitted,
} from "@bayma/languages/testing";
import { expect, live } from "@bayma/testing";
import { Effect, FileSystem, Option } from "effect";

import { python } from "../src/index.ts";

live(
  "the payload's Python runs a harness that is told what its server takes",
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const { file, args, env } = yield* python.profile.command({
      sessionId: "sess_1",
      cwd: "/",
      scratchDir: "/scratch",
    });
    expect(file).toBe(yield* inPayload("python", "bin/python3"));
    expect(env).toEqual({ PYTHONNOUSERSITE: "1", PYTHONUNBUFFERED: "1" });
    expect(args[0]).toBe("-u");
    const harness = yield* fs.readFileString(args[1] ?? "");
    expect(harness.split("\n").slice(0, 3)).toEqual([
      "MAX_MESSAGE_BYTES = 65536",
      'LEFT_OUT = "…Bayma truncated runtime message…"',
      'CHECKPOINT_CODEC = {"codecId":"python-pickle-protocol5-v1","codecVersion":1,"payloadKind":"binary-sidecar"}',
    ]);
  }).pipe(Effect.provide(machine)),
);

live(
  "its harness is told the code, and what its checkpoint is and where",
  Effect.gen(function* () {
    const { input, files, told } = yield* submitted(
      python,
      running("42", inFile("python", "binary-sidecar", "/kept/pickle")),
    );
    expect(input).toBe(":exec <exec>/submission.json\n");
    expect(files.get("submission.py")).toBe("42\n");
    expect(told).toEqual(
      Option.some({
        event_prefix: PREFIX,
        code: "42",
        source_path: "<exec>/submission.py",
        durability_mode: "checkpointed",
        checkpoint: {
          codec_id: "a-codec",
          payload_kind: "binary-sidecar",
          payload_path: "/kept/pickle",
          sha256: "0".repeat(64),
          codec_version: 1,
          compatibility: {},
        },
        checkpoint_output_path: "<exec>/checkpoint.pkl",
        checkpoint_reuse: false,
      }),
    );
  }).pipe(Effect.provide(machine)),
);
