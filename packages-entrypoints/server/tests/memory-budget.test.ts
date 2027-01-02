/** How a runtime is held to the server's memory budget, in each language that is another case of it. */
import { expect, slow } from "@bayma/testing";
import { TRIED } from "@bayma/trial";
import { Effect } from "effect";

import { talk } from "./talk.ts";

const WHY = "its sessions are run";

slow(
  "C#, which keeps every cell it compiled, is started again past the budget of those that do",
  WHY,
  Effect.gen(function* () {
    expect(
      yield* talk(
        "dotnet-script",
        [
          "bayma_write_checkpoint(41); var held = new byte[256 << 20]; System.Array.Fill(held, (byte)1);",
          "bayma_read_checkpoint<int>() + 1",
        ],
        {
          args: [
            "--default-durability",
            "checkpointed",
            "--runtime-memory-budget-mb",
            "96",
          ],
        },
      ),
    ).toMatchInlineSnapshot(`
      "
      ok
      ok; 42; told "bayma: this session's runtime came to hold <many> MiB more than it held as it started, past the server's runtime memory budget of 96 MiB, as it keeps every cell it compiled, each costing more the longer the session runs, so it was started again from its checkpoint: only its checkpointed state survived, and the rest of its live state is gone."
      "
    `);
  }),
  TRIED,
);

slow(
  "Go, which keeps each cell's plugin, is too",
  WHY,
  Effect.gen(function* () {
    expect(
      yield* talk(
        "go",
        [
          [
            "bayma_write_checkpoint(41)",
            "var held = make([]byte, 64<<20)",
            "for i := range held {",
            "\theld[i] = 1",
            "}",
          ].join("\n"),
          [
            "var answer int",
            "bayma_read_checkpoint(&answer)",
            "answer + 1",
          ].join("\n"),
        ],
        {
          args: [
            "--default-durability",
            "checkpointed",
            "--runtime-memory-budget-mb",
            "32",
          ],
        },
      ),
    ).toMatchInlineSnapshot(`
      "
      ok
      ok; 42; told "bayma: this session's runtime came to hold <many> MiB more than it held as it started, past the server's runtime memory budget of 32 MiB, as it keeps each cell's plugin loaded, which Go never unloads, so it was started again from its checkpoint: only its checkpointed state survived, and the rest of its live state is gone."
      "
    `);
  }),
  TRIED,
);

slow(
  "Bun is where it is given a budget of its own, and its notice says nothing of cells",
  WHY,
  Effect.gen(function* () {
    expect(
      yield* talk(
        "bun",
        [
          "$checkpoint = { answer: 41 }; globalThis.held = new Uint8Array(32 << 20).fill(1); void 0",
          "$checkpoint.answer + 1",
        ],
        {
          args: [
            "--default-durability",
            "checkpointed",
            "--runtime-memory-budget-mb",
            "bun=1",
          ],
        },
      ),
    ).toMatchInlineSnapshot(`
      "
      ok
      ok; 42; told "bayma: this session's runtime came to hold <many> MiB more than it held as it started, past the server's runtime memory budget of 1 MiB, so it was started again from its checkpoint: only its checkpointed state survived, and the rest of its live state is gone."
      "
    `);
  }),
  TRIED,
);

slow(
  "Rust is held to one with the child its cells run in",
  WHY,
  Effect.gen(function* () {
    expect(
      yield* talk(
        "rust",
        [
          [
            "let held: &'static Vec<u8> = Box::leak(Box::new(vec![1u8; 64 << 20]));",
            "held.len()",
          ].join("\n"),
          "1 + 1",
        ],
        {
          args: [
            "--default-durability",
            "checkpointed",
            "--runtime-memory-budget-mb",
            "rust=16",
          ],
        },
      ),
    ).toMatchInlineSnapshot(`
      "
      ok; 67108864
      ok; 2; told "bayma: this session's runtime came to hold <many> MiB more than it held as it started, past the server's runtime memory budget of 16 MiB, so it was started again from its checkpoint: only its checkpointed state survived, and the rest of its live state is gone."
      "
    `);
  }),
  TRIED,
);

slow(
  "Python, which a budget for all does not cover, holds what it will",
  WHY,
  Effect.gen(function* () {
    expect(
      yield* talk("python", ["held = bytearray(64 << 20)", "len(held)"], {
        args: [
          "--default-durability",
          "checkpointed",
          "--runtime-memory-budget-mb",
          "1",
        ],
      }),
    ).toMatchInlineSnapshot(`
      "
      ok
      ok; 67108864
      "
    `);
  }),
  TRIED,
);
