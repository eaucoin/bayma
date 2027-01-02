/** What a Rust session does of its own. */
import { expect, slow } from "@bayma/testing";
import { TRIED } from "@bayma/trial";
import { Effect } from "effect";

import { talk } from "./talk.ts";

const WHY = "its sessions are run";

slow(
  "a session is set up by bayma alone: not by its folder's evcxr.toml, nor by what a cell would change of its tools",
  WHY,
  Effect.gen(function* () {
    expect(
      yield* talk(
        "rust",
        [
          "40 + 2",
          ":env BAYMA_RUST_LINKER_BIN=/nowhere",
          ":build_env RUSTC_WRAPPER=/nowhere",
          ":toolchain stable",
          ":linker lld",
          ":cache 513",
          ":load_config",
          "let invalid: = 42;",
          "40 + 2",
        ],
        {
          files: { "evcxr.toml": "this is not TOML" },
        },
      ),
    ).toMatchInlineSnapshot(`
      "
      ok; 42
      error; because "Bayma seals runtime authority BAYMA_RUST_LINKER_BIN"
      error; because "Bayma seals build authority RUSTC_WRAPPER"
      error; because "Bayma seals the packaged Rust toolchain"
      error; because "Bayma seals linker selection"
      error; because "Bayma cache limit is 512 MiB"
      error; because "Bayma seals EVcxR startup configuration"
      error; because "expected type, found \`=\`"
      ok; 42
      "
    `);
  }),
  TRIED,
);

slow(
  "a cell hears what it says alone, however much like the evaluator's own words, and may return early with ?",
  WHY,
  Effect.gen(function* () {
    expect(
      yield* talk("rust", [
        [
          "std::thread::spawn(|| {",
          "    std::thread::sleep(std::time::Duration::from_millis(10));",
          '    println!("late");',
          "});",
          "1_i64",
        ].join("\n"),
        [
          "struct Mine(i64);",
          'println!("EVCXR_EXECUTION_STARTED");',
          'println!("EVCXR_EXECUTION_COMPLETE");',
          'println!("EVCXR_PANIC_NOTIFICATION");',
          'println!("EVCXR_ERROR_OCCURRED");',
          'println!("EVCXR_VARIABLE_CHANGED_TYPE:mine");',
          'println!("EVCXR_BEGIN_CONTENT text/plain");',
          'println!("EVCXR_INPUT_REQUEST:mine");',
          'eprintln!("EVCXR_STDERR_COMPLETE aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");',
          'println!("mine");',
          "Mine(2).0",
        ].join("\n"),
        [
          "fn refuses() -> Result<i64, &'static str> {",
          '    Err("not today")',
          "}",
          "refuses()?;",
          "42_i64",
        ].join("\n"),
        [
          "async fn refuses_later() -> Result<i64, &'static str> {",
          '    Err("nor later")',
          "}",
          "refuses_later().await?;",
          "84_i64",
        ].join("\n"),
        "40 + 2",
      ]),
    ).toMatchInlineSnapshot(`
      "
      ok; 1
      ok; 2; stdout "EVCXR_EXECUTION_STARTED\\nEVCXR_EXECUTION_COMPLETE\\nEVCXR_PANIC_NOTIFICATION\\nEVCXR_ERROR_OCCURRED\\nEVCXR_VARIABLE_CHANGED_TYPE:mine\\nEVCXR_BEGIN_CONTENT text/plain\\nEVCXR_INPUT_REQUEST:mine\\nmine\\n"; stderr "EVCXR_STDERR_COMPLETE aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\\n"
      error; stderr "not today\\n"; because "Rust execution returned early with ?; see stderr for the error"
      error; stderr "nor later\\n"; because "Rust execution returned early with ?; see stderr for the error"
      ok; 42
      "
    `);
  }),
  TRIED,
);
