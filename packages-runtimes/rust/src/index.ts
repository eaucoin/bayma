/** Rust, in a session run by bayma-rust-host, which compiles each cell with EVcxR. */
import {
  Cache,
  checkpointJson,
  execute,
  type Language,
  PROMPT,
  PROMPT_LINE,
  SPEC_VERSION,
} from "@bayma/languages";
import { JSON_CODEC } from "@bayma/model";
import { Payload } from "@bayma/payload";
import { Duration, Effect, FileSystem, Option, Path } from "effect";

import { seedCargoHome } from "./cargo-home.ts";

export { CARGO_SEED_ID } from "./cargo-home.ts";

const CODEC = {
  codecId: "rust-serde-json-v1",
  codecVersion: 1,
  payloadKind: "text-sidecar",
} as const;

export const rust: Language = {
  runtimeId: "rust",
  displayName: "Rust",
  heading: "Rust",
  description:
    'Runs through EVcxR with real Rust ownership and borrowing. Items, imports, variables, and dependencies can persist. Add Cargo dependencies with :dep package = "version"; :lockfile path/to/Cargo.lock resolves them against that lockfile, keeping its versions, yanked ones included, and :lockfile alone stops. Checkpointed recovery preserves only serde-compatible values explicitly written through bayma_rust_support; Bayma never replays prior cells or their side effects. bayma_rust_support::display_image(bytes) or display_image_file(path) shows the model a PNG, JPEG, GIF, or WebP image when the cell ends. A panic, unsafe crash, or forced interrupt can replace the execution child and lose non-checkpointed values. Join threads and child processes before a cell returns; interactive stdin and causally attributed output from detached writers are unavailable.',
  checkpointCodecs: [JSON_CODEC, CODEC],
  keepsOfEachCell: Option.none(),
  probe: "40 + 2",
  profile: {
    command: Effect.fnUntraced(function* () {
      const fs = yield* FileSystem.FileSystem;
      const paths = yield* Path.Path;
      const { value } = yield* (yield* Payload).supplied("rust");
      const cache = paths.join((yield* Cache).directory, "rust");
      const version = yield* value("BAYMA_RUST_VERSION");
      // What EVcxR compiled is kept by what it holds, for each toolchain apart.
      const compiled = paths.join(cache, `evcxr-${version}`);
      const config = paths.join(cache, "config");
      const cargoHome = paths.join(cache, `cargo-home-${version}`);
      yield* fs.makeDirectory(compiled, { recursive: true });
      yield* fs.makeDirectory(config, { recursive: true });
      yield* seedCargoHome(
        cargoHome,
        yield* value("BAYMA_RUST_CARGO_SEED_DIR"),
      );
      return {
        file: yield* value("BAYMA_RUST_HOST_BIN"),
        args: [],
        env: {
          EVCXR_CONFIG_DIR: config,
          CARGO_HOME: cargoHome,
          BAYMA_RUST_CACHE_DIR: compiled,
          // The host leads its session's process group, and takes it along when it is abandoned.
          BAYMA_RUST_OWNS_PROCESS_TREE: "1",
        },
      };
    }),
    prompt: PROMPT_LINE,
    // EVcxR compiles its first context before it prompts.
    startup: Duration.minutes(1),
    interrupt: "recycle",
    snapshots: true,
  },
  prompts: [PROMPT],
  submit: Effect.fnUntraced(function* (running, files, prefix) {
    const fs = yield* FileSystem.FileSystem;
    const source = files.at("submission.rs");
    yield* fs.writeFileString(source, `${running.code}\n`);
    const submission = {
      schema_version: SPEC_VERSION,
      event_prefix: prefix,
      exec_id: running.execId,
      code: running.code,
      source_path: source,
      durability_mode: running.durabilityMode,
      checkpoint_json: yield* checkpointJson("Rust", running),
      checkpoint_output_path: files.at("checkpoint.json"),
    };
    return yield* execute(files, submission);
  }),
};
