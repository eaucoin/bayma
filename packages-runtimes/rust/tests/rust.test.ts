/** What Rust's host is run with and told, and the Cargo home its cells share. */
import { Cache } from "@bayma/languages";
import {
  inFile,
  inPayload,
  machine,
  PREFIX,
  running,
  submitted,
} from "@bayma/languages/testing";
import { expect, live } from "@bayma/testing";
import { Effect, FileSystem, Option, Path } from "effect";

import { CARGO_SEED_ID, rust } from "../src/index.ts";

const starting = { sessionId: "sess_1", cwd: "/", scratchDir: "/scratch" };

/** Starts one as its first on a machine whose payload seeds `seeded`, and whose Cargo home holds `held`: what is there then. */
const homeAfter = Effect.fnUntraced(function* (
  seeded: Readonly<Record<string, string>>,
  held: Readonly<Record<string, string>> = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const paths = yield* Path.Path;
  const home = paths.join(
    (yield* Cache).directory,
    "rust",
    "cargo-home-1.97.1",
  );
  const seed = yield* inPayload("rust", "cargo-seed");
  for (const [root, files] of [
    [seed, seeded],
    [home, held],
  ] as const) {
    for (const [name, content] of Object.entries(files)) {
      const file = paths.join(root, name);
      yield* fs.makeDirectory(paths.dirname(file), { recursive: true });
      yield* fs.writeFileString(file, content);
    }
  }
  const { env } = yield* rust.profile.command(starting);
  expect(env["CARGO_HOME"]).toBe(home);
  return (name: string) =>
    Effect.map(
      Effect.option(fs.readFileString(paths.join(home, name))),
      Option.getOrNull,
    );
});

live(
  "a Cargo home that is not there yet is the payload's seed",
  Effect.gen(function* () {
    const holds = yield* homeAfter({
      [CARGO_SEED_ID]: "one\n",
      "registry/cache/serde-1.crate": "serde",
    });
    expect(yield* holds("registry/cache/serde-1.crate")).toBe("serde");
    expect(yield* holds(CARGO_SEED_ID)).toBe("one\n");
  }).pipe(Effect.provide(machine)),
);

live(
  "one of an earlier seed gains what the payload's has, and what it held stays",
  Effect.gen(function* () {
    const holds = yield* homeAfter(
      {
        [CARGO_SEED_ID]: "two\n",
        "registry/cache/serde-1.crate": "serde of the new seed",
        "registry/index/.cache/gi/x/gix": "gix",
      },
      {
        [CARGO_SEED_ID]: "one\n",
        "registry/cache/serde-1.crate": "serde",
        "registry/cache/fetched-1.crate": "a cell's",
      },
    );
    expect(yield* holds("registry/index/.cache/gi/x/gix")).toBe("gix");
    expect(yield* holds("registry/cache/serde-1.crate")).toBe("serde");
    expect(yield* holds("registry/cache/fetched-1.crate")).toBe("a cell's");
    expect(yield* holds(CARGO_SEED_ID)).toBe("two\n");
  }).pipe(Effect.provide(machine)),
);

live(
  "one that holds the seed already is not looked through again",
  Effect.gen(function* () {
    const holds = yield* homeAfter(
      { [CARGO_SEED_ID]: "one\n", "registry/cache/gix-1.crate": "gix" },
      { [CARGO_SEED_ID]: "one\n" },
    );
    expect(yield* holds("registry/cache/gix-1.crate")).toBeNull();
  }).pipe(Effect.provide(machine)),
);

live(
  "its host is told the code, its checkpoint's JSON, and where to write the next",
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const checkpoint = yield* fs.makeTempFileScoped();
    yield* fs.writeFileString(checkpoint, "[41]");
    const { input, files, told } = yield* submitted(
      rust,
      running("40 + 2", inFile("rust", "text-sidecar", checkpoint)),
    );
    expect(input).toBe(":exec <exec>/submission.json\n");
    expect(files.get("submission.rs")).toBe("40 + 2\n");
    expect(told).toEqual(
      Option.some({
        schema_version: 1,
        event_prefix: PREFIX,
        exec_id: "exec_1",
        code: "40 + 2",
        source_path: "<exec>/submission.rs",
        durability_mode: "checkpointed",
        checkpoint_json: "[41]",
        checkpoint_output_path: "<exec>/checkpoint.json",
      }),
    );
  }).pipe(Effect.provide(machine)),
);

live(
  "a checkpoint that is no JSON is refused",
  Effect.gen(function* () {
    const { message } = yield* Effect.flip(
      submitted(rust, running("1", inFile("rust", "binary-sidecar", "/none"))),
    );
    expect(message).toBe(
      "Rust does not support checkpoint payload kind binary-sidecar",
    );
  }).pipe(Effect.provide(machine)),
);
