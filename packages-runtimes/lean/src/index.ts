/** Lean, in a session run by bayma-lean-host, each cell on the environment the one before it left. */
import {
  execute,
  type Language,
  PROMPT,
  PROMPT_LINE,
  SPEC_VERSION,
  unsupported,
} from "@bayma/languages";
import { JSON_CODEC } from "@bayma/model";
import { Payload } from "@bayma/payload";
import { RuntimeFailed } from "@bayma/sessions";
import { Duration, Effect, FileSystem, Option, Path } from "effect";

const CODEC = {
  codecId: "lean-environment-v1",
  codecVersion: 1,
  payloadKind: "binary-sidecar",
} as const;

/**
 * Whether `cwd` is a Lake project, which must name, in its lean-toolchain, the Lean that runs here,
 * `running`: libraries built by another cannot be imported.
 */
const isLakeProject = Effect.fnUntraced(function* (
  cwd: string,
  running: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const paths = yield* Path.Path;
  const there = yield* Effect.forEach(
    ["lakefile.toml", "lakefile.lean"],
    (file) => fs.exists(paths.join(cwd, file)),
  );
  if (!there.includes(true)) {
    return false;
  }
  const named = yield* fs
    .readFileString(paths.join(cwd, "lean-toolchain"))
    .pipe(
      Effect.map((text) => text.trim()),
      Effect.orElseSucceed(() => "no Lean"),
    );
  return named.replace(/^leanprover\/lean4:/u, "").replace(/^v/u, "") ===
    running
    ? true
    : yield* new RuntimeFailed({
        reason: `the Lake project in ${cwd} names ${named} in its lean-toolchain; this runtime runs Lean ${running}`,
      });
});

export const lean: Language = {
  runtimeId: "lean",
  displayName: "Lean",
  heading: "Lean",
  description:
    "Runs Lean 4 commands. Each cell runs on the environment the previous cell left, so its definitions, theorems, instances, and attributes stay in scope; imports belong in a session's first cell. A cell's last info message, such as a final #eval's value or a #check, is its result; its earlier ones, such as what an #eval printed, are its stdout. Warnings go to stderr and errors to the exec's error, each with its line:column; a command that fails leaves the commands after it to run, and the exec ends in error. A Lake project in the session working directory supplies its libraries, such as Mathlib, once built with the lake on PATH, whose Lean its lean-toolchain must name. An interrupt restarts the session. Checkpointed recovery restores everything the session declared, with its open namespaces, options, and variables. #eval Bayma.displayImage bytes or Bayma.displayImageFile path shows the model a PNG, JPEG, GIF, or WebP image when the cell ends.",
  checkpointCodecs: [JSON_CODEC, CODEC],
  keepsOfEachCell: Option.none(),
  probe: "#eval 40 + 2",
  profile: {
    command: Effect.fnUntraced(function* ({ cwd, scratchDir }) {
      const { value } = yield* (yield* Payload).supplied("lean");
      const host = yield* value("BAYMA_LEAN_HOST_BIN");
      // What it restores goes there.
      const env = { BAYMA_LEAN_SCRATCH_DIR: scratchDir };
      // In a Lake project, `lake env` puts the project's built libraries on its search path.
      return (yield* isLakeProject(cwd, yield* value("BAYMA_LEAN_VERSION")))
        ? { file: yield* value("BAYMA_LAKE_BIN"), args: ["env", host], env }
        : { file: host, args: [], env };
    }),
    prompt: PROMPT_LINE,
    // `lake env` may first resolve the project's workspace.
    startup: Duration.minutes(1),
    // Nothing stops Lean's elaborator from outside it.
    interrupt: "recycle",
    // Lean's runtime holds io_uring instances, which CRIU cannot dump; its checkpoint already keeps a
    // session's whole environment.
    snapshots: false,
  },
  prompts: [PROMPT],
  submit: Effect.fnUntraced(function* (running, files, prefix) {
    const restored = Option.flatMap(
      running.checkpoint,
      ({ payload }) => payload,
    );
    // One of JSON holds nothing to restore.
    if (
      Option.exists(
        running.checkpoint,
        ({ manifest }) => manifest.payloadKind === "text-sidecar",
      )
    ) {
      return yield* unsupported("Lean", "text-sidecar");
    }
    const submission = {
      schema_version: SPEC_VERSION,
      event_prefix: prefix,
      code: running.code,
      durability_mode: running.durabilityMode,
      restore_path: Option.getOrNull(restored),
      checkpoint_output_path: files.at("checkpoint.bin"),
    };
    return yield* execute(files, submission);
  }),
};
