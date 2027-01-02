/** What Lean's host is run with, in a Lake project and outside one, and what it is told. */
import {
  inFile,
  inManifest,
  inPayload,
  machine,
  PREFIX,
  running,
  submitted,
} from "@bayma/languages/testing";
import { expect, live } from "@bayma/testing";
import { Effect, FileSystem, Option } from "effect";

import { lean } from "../src/index.ts";

/** What it is run as in a directory of `files`. */
const launchedIn = Effect.fnUntraced(function* (
  files: Readonly<Record<string, string>>,
) {
  const fs = yield* FileSystem.FileSystem;
  const cwd = yield* fs.makeTempDirectoryScoped();
  for (const [name, content] of Object.entries(files)) {
    yield* fs.writeFileString(`${cwd}/${name}`, content);
  }
  const launched = lean.profile.command({
    sessionId: "sess_1",
    cwd,
    scratchDir: "/scratch",
  });
  return { cwd, launched };
});

const env = { BAYMA_LEAN_SCRATCH_DIR: "/scratch" };

live(
  "it is run by Lake in a Lake project of its version, and else by itself",
  Effect.gen(function* () {
    const host = yield* inPayload("lean", "bin/bayma-lean-host");
    const outside = yield* launchedIn({ "lean-toolchain": "v4.0.0" });
    expect(yield* outside.launched).toEqual({ file: host, args: [], env });
    for (const lakefile of ["lakefile.toml", "lakefile.lean"]) {
      const inside = yield* launchedIn({
        [lakefile]: "",
        "lean-toolchain": "leanprover/lean4:v4.34.0\n",
      });
      expect(yield* inside.launched).toEqual({
        file: yield* inPayload("lean", "bin/lake"),
        args: ["env", host],
        env,
      });
    }
  }).pipe(Effect.provide(machine)),
);

live(
  "a Lake project of another Lean, or that names none, is refused",
  Effect.gen(function* () {
    const project = { "lakefile.toml": "" };
    const other = yield* launchedIn({
      ...project,
      "lean-toolchain": "leanprover/lean4:v4.1.0",
    });
    expect((yield* Effect.flip(other.launched)).message).toBe(
      `the Lake project in ${other.cwd} names leanprover/lean4:v4.1.0 in its lean-toolchain; this runtime runs Lean 4.34.0`,
    );
    const none = yield* launchedIn(project);
    expect((yield* Effect.flip(none.launched)).message).toContain(
      "names no Lean in its lean-toolchain",
    );
  }).pipe(Effect.provide(machine)),
);

live(
  "its host is told where the environment to restore is, where its checkpoint has one",
  Effect.gen(function* () {
    const told = {
      schema_version: 1,
      event_prefix: PREFIX,
      code: "#eval 1",
      durability_mode: "checkpointed",
      restore_path: "/kept/environment",
      checkpoint_output_path: "<exec>/checkpoint.bin",
    };
    const whole = inFile("lean", "binary-sidecar", "/kept/environment");
    expect((yield* submitted(lean, running("#eval 1", whole))).told).toEqual(
      Option.some(told),
    );
    const json = inManifest("lean", 41);
    expect((yield* submitted(lean, running("#eval 1", json))).told).toEqual(
      Option.some({ ...told, restore_path: null }),
    );
    const text = inFile("lean", "text-sidecar", "/kept/text");
    const { message } = yield* Effect.flip(
      submitted(lean, running("#eval 1", text)),
    );
    expect(message).toBe(
      "Lean does not support checkpoint payload kind text-sidecar",
    );
  }).pipe(Effect.provide(machine)),
);
