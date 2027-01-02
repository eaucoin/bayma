import { PIXEL } from "@bayma/recording";
import { expect, slow } from "@bayma/testing";
import { TRIED } from "@bayma/trial";
import { Effect } from "effect";

import { contract } from "./contract.ts";

/** The image, as the bytes of a C string. */
const PIXEL_IN_C = `static const char pixel[] = "${[
  ...Uint8Array.fromBase64(PIXEL),
]
  .map((byte) => `\\x${byte.toString(16).padStart(2, "0")}`)
  .join("")}";`;

const WHY = "its sessions are run, by servers that come and go";

slow(
  "Bun does what every runtime does",
  WHY,
  Effect.gen(function* () {
    expect(
      yield* contract("bun", {
        lines:
          'const loud = (name: string) => name.toUpperCase();\nloud("bayma")',
        waits: "await Bun.sleep(10);\n40 + 2",
        project: { "helper.ts": "export const answer = 42;\n" },
        uses: ['(await import("./helper.ts")).answer'],
        shows: '({ name: "bayma", values: [2, 4, 6] })',
        splits:
          "process.stdout.write(Buffer.from([0xe2])); process.stdout.write(Buffer.from([0x82, 0xac, 0x0a])); void 0",
        floods: 'process.stdout.write("x".repeat(1_000_000)); 40 + 2',
        images: (path) =>
          `$displayImage(${path});\n$displayImage(await Bun.file(${path}).bytes());`,
        commitsAndFails:
          '$checkpoint = new Map([["answer", 42]]); throw new Error("no")',
        exits: "process.exit(3)",
        crashes: 'process.kill(process.pid, "SIGSEGV"); await Bun.sleep(5_000)',
        spins: "while (true) {}",
      }),
    ).toMatchInlineSnapshot(`
      "
      a project's own: ok; 42
      define: ok; 41
      read: ok; 42
      several lines: ok; "BAYMA"
      wait: ok; 42
      show: ok; {
        name: "bayma",
        values: [ 2, 4, 6 ],
      }
      stdout: ok; stdout "out\\n"
      stderr: ok; stderr "err\\n"
      a character in two writes: ok; stdout "€\\n"
      a flood: ok; 42; stdout "…"; cut
      images: ok; 2 images
      fail: error; because "TypeError: no"
      no code of its language: error; because "BuildMessage: Unexpected end of file"
      read, after failures: ok; 42
      commit: ok; "seeded"
      exit: error; because "runtime process exited: transport session <session> exited unexpectedly (code=3, signal=none)"
      after the exit: ok; 42; told "bayma: this session's runtime process ended, so it was started again from its checkpoint committed at <when>: only its checkpointed state survived, and the rest of its live state is gone."
      crash: error; because "runtime process exited: transport session <session> exited unexpectedly (code=null, signal=SIGSEGV)"
      after the crash: ok; 42; told "bayma: this session's runtime process ended, so it was started again from its checkpoint committed at <when>: only its checkpointed state survived, and the rest of its live state is gone."
      interrupted: interrupted
      after the interrupt: ok; 42; told "bayma: the interrupted exec could be stopped only with this session's runtime, which was started again from its checkpoint committed at <when>: only its checkpointed state survived, and the rest of its live state is gone."
      commit and fail: error; because "Error: no"
      its checkpoint: bun-jsc-structured-clone-v1, binary-sidecar
      what ran as its server was killed: interrupted, server_restart
      a server later: ok; 43
      two servers later: ok; 43
      "
    `);
  }),
  TRIED,
);

slow(
  "Python does what every runtime does",
  WHY,
  Effect.gen(function* () {
    expect(
      yield* contract("python", {
        lines: 'loud = lambda name: name.upper()\nloud("bayma")',
        waits: "import asyncio\nawait asyncio.sleep(0.01)\n40 + 2",
        project: { "helper.py": "answer = 42\n" },
        uses: ["from helper import answer\nanswer"],
        shows: '{"name": "bayma", "values": [2, 4, 6]}',
        splits:
          "import sys\nsys.stdout.buffer.write(bytes([0xe2]))\nsys.stdout.buffer.write(bytes([0x82, 0xac, 0x0a]))\nNone",
        floods: 'print("x" * 200_000, end="")\n40 + 2',
        images: (path) =>
          `bayma_display_image(${path})\nbayma_display_image(open(${path}, "rb").read())`,
        commitsAndFails:
          'bayma_write_checkpoint({"answer": 42})\nraise ValueError("no")',
        exits: "import os\nos._exit(3)",
        crashes: "import ctypes\nctypes.string_at(0)",
        spins: "while True: pass",
      }),
    ).toMatchInlineSnapshot(`
      "
      a project's own: ok; 42
      define: ok
      read: ok; 42
      several lines: ok; 'BAYMA'
      wait: ok; 42
      show: ok; {'name': 'bayma', 'values': [2, 4, 6]}
      stdout: ok; stdout "out\\n"
      stderr: ok; stderr "err\\n"
      a character in two writes: ok; stdout "€\\n"
      a flood: ok; 42; stdout "…"; cut
      images: ok; 2 images
      fail: error; because "ValueError: no"
      no code of its language: error; because "SyntaxError: invalid syntax"
      read, after failures: ok; 42
      commit: ok; 'seeded'
      exit: error; because "runtime process exited: transport session <session> exited unexpectedly (code=3, signal=none)"
      after the exit: ok; 42; told "bayma: this session's runtime process ended, so it was started again from its checkpoint committed at <when>: only its checkpointed state survived, and the rest of its live state is gone."
      crash: error; because "runtime process exited: transport session <session> exited unexpectedly (code=null, signal=SIGSEGV)"
      after the crash: ok; 42; told "bayma: this session's runtime process ended, so it was started again from its checkpoint committed at <when>: only its checkpointed state survived, and the rest of its live state is gone."
      interrupted: interrupted
      after the interrupt: ok; 42
      commit and fail: error; because "ValueError: no"
      its checkpoint: python-pickle-protocol5-v1, binary-sidecar
      what ran as its server was killed: interrupted, server_restart
      a server later: ok; 43
      two servers later: ok; 43
      "
    `);
  }),
  TRIED,
);

slow(
  "C# does what every runtime does",
  WHY,
  Effect.gen(function* () {
    expect(
      yield* contract("dotnet-script", {
        lines: 'string Loud(string name) => name.ToUpper();\nLoud("bayma")',
        waits: "await System.Threading.Tasks.Task.Delay(10);\n40 + 2",
        project: { "helper.csx": "int Answer() => 42;\n" },
        uses: ['#load "helper.csx"', "Answer()"],
        shows: 'new { Name = "bayma", Values = new[] { 2, 4, 6 } }',
        splits: 'Console.Write("€");\nConsole.Write("\\n");\nnull',
        floods: "Console.Write(new string('x', 1_000_000));\n40 + 2",
        images: (path) =>
          `bayma_display_image(${path});\nbayma_display_image(System.IO.File.ReadAllBytes(${path}));`,
        commitsAndFails:
          'bayma_write_checkpoint(new Dictionary<string, int> { ["answer"] = 42 });\nthrow new Exception("no");',
        exits: "Environment.Exit(3);",
        crashes: "int deeper(int x) => deeper(x + 1) + 1; deeper(1)",
        spins: "while (true) {}",
      }),
    ).toMatchInlineSnapshot(`
      "
      a project's own: ok
      a project's own: ok; 42
      define: ok
      read: ok; 42
      several lines: ok; "BAYMA"
      wait: ok; 42
      show: ok; { Name = "bayma", Values = int[3] { 2, 4, 6 } }
      stdout: ok; stdout "out\\n"
      stderr: ok; stderr "err\\n"
      a character in two writes: ok; stdout "€\\n"
      a flood: ok; 42; stdout "…"; cut
      images: ok; 2 images
      fail: error; because "System.InvalidOperationException: no"
      no code of its language: error; because "Microsoft.CodeAnalysis.Scripting.CompilationErrorException: <submission>(1,6): error CS1026: ) expected"
      read, after failures: ok; 42
      commit: ok; "seeded"
      exit: error; because "runtime process exited: transport session <session> exited unexpectedly (code=3, signal=none)"
      after the exit: ok; 42; told "bayma: this session's runtime process ended, so it was started again from its checkpoint committed at <when>: only its checkpointed state survived, and the rest of its live state is gone."
      crash: error; because "runtime process exited: transport session <session> exited unexpectedly (code=null, signal=SIGABRT)"
      after the crash: ok; 42; told "bayma: this session's runtime process ended, so it was started again from its checkpoint committed at <when>: only its checkpointed state survived, and the rest of its live state is gone."
      interrupted: interrupted
      after the interrupt: ok; 42; told "bayma: the interrupted exec could be stopped only with this session's runtime, which was started again from its checkpoint committed at <when>: only its checkpointed state survived, and the rest of its live state is gone."
      commit and fail: error; because "System.Exception: no"
      its checkpoint: dotnet-system-text-json-v2, text-sidecar
      what ran as its server was killed: interrupted, server_restart
      a server later: ok; 43
      two servers later: ok; 43
      "
    `);
  }),
  TRIED,
);

slow(
  "Rust does what every runtime does",
  WHY,
  Effect.gen(function* () {
    expect(
      yield* contract("rust", {
        lines:
          'fn loud(name: &str) -> String { name.to_uppercase() }\nloud("bayma")',
        waits: "async { 40 + 2 }.await",
        project: {
          "helper/Cargo.toml":
            '[package]\nname = "helper"\nversion = "0.0.0"\nedition = "2024"\n',
          "helper/src/lib.rs": "pub fn answer() -> i64 { 42 }\n",
        },
        uses: [':dep helper = { path = "helper" }', "helper::answer()"],
        shows:
          'std::collections::BTreeMap::from([("bayma", vec![2_i64, 4_i64, 6_i64])])',
        splits:
          "{\n  use std::io::Write;\n  let mut apart = std::io::stdout();\n  apart.write_all(&[0xe2]).unwrap();\n  apart.flush().unwrap();\n  apart.write_all(&[0x82, 0xac, 0x0a]).unwrap();\n}",
        floods: 'println!("{}", "x".repeat(200_000)); 40 + 2',
        images: (path) =>
          `bayma_rust_support::display_image_file(${path}).unwrap();\nbayma_rust_support::display_image(std::fs::read(${path}).unwrap()).unwrap();`,
        commitsAndFails: [
          'let state: std::collections::BTreeMap<String, i64> = std::collections::BTreeMap::from([(String::from("answer"), 42)]);',
          "bayma_rust_support::write_checkpoint(&mut bayma_checkpoint, &state).unwrap();",
          'if state.len() == 1 { panic!("no"); }',
        ].join("\n"),
        exits: "std::process::exit(3);",
        crashes: "std::process::abort();",
        spins: "loop {}",
      }),
    ).toMatchInlineSnapshot(`
      "
      a project's own: ok
      a project's own: ok; 42
      define: ok
      read: ok; 42
      several lines: ok; "BAYMA"
      wait: ok; 42
      show: ok; {"bayma": [2, 4, 6]}
      stdout: ok; stdout "out\\n"
      stderr: ok; stderr "err\\n"
      a character in two writes: ok; (); stdout "€\\n"
      a flood: ok; 42; stdout "…"; cut
      images: ok; 2 images
      fail: error; stderr "thread '<unnamed>' (<id>) panicked at src/lib.rs:108:1:"; because "Rust execution panicked; see stderr for the panic diagnostic"
      no code of its language: error; because "mismatched closing delimiter: \`}\`"
      read, after failures: ok; 42
      commit: ok; "seeded"
      exit: error; because "Subprocess terminated with status: exit status: 3"
      after the exit: ok; 42
      crash: error; because "Subprocess terminated with status: signal: 6 (SIGABRT)"
      after the crash: ok; 42
      interrupted: interrupted
      after the interrupt: ok; 42; told "bayma: the interrupted exec could be stopped only with this session's runtime, which was started again from its checkpoint committed at <when>: only its checkpointed state survived, and the rest of its live state is gone."
      commit and fail: error; stderr "thread '<unnamed>' (<id>) panicked at src/lib.rs:121:23:"; because "Rust execution panicked; see stderr for the panic diagnostic"
      its checkpoint: rust-serde-json-v1, text-sidecar
      what ran as its server was killed: interrupted, server_restart
      a server later: ok; 43
      two servers later: ok; 43
      "
    `);
  }),
  TRIED,
);

slow(
  "C does what every runtime does",
  WHY,
  Effect.gen(function* () {
    expect(
      yield* contract("c", {
        lines: [
          "#include <ctype.h>",
          "const char *loud(const char *name) {",
          "  static char upper[64];",
          "  int i = 0;",
          "  for (; name[i]; ++i) upper[i] = (char)toupper(name[i]);",
          "  return upper;",
          "}",
          'loud("bayma")',
        ].join("\n"),
        waits: [
          "#include <pthread.h>",
          "void *work(void *arg) { return (void *)42; }",
          "pthread_t worker;",
          "void *answer;",
          "pthread_create(&worker, 0, work, 0);",
          "pthread_join(worker, &answer);",
          "(long)answer",
        ].join("\n"),
        project: {
          "helper.h": "static inline int helped(void) { return 42; }\n",
        },
        uses: ['#include "helper.h"', "helped()"],
        shows: "int values[3] = {2, 4, 6};\nvalues",
        splits:
          '#include <unistd.h>\nwrite(1, "\\xe2", 1);\nwrite(1, "\\x82\\xac\\n", 3);',
        floods:
          "#include <stdio.h>\nfor (int i = 0; i < 200000; ++i) putchar(120);\n40 + 2",
        images: (path) =>
          `${PIXEL_IN_C}\nbayma_display_image_file(${path});\nbayma_display_image(pixel, sizeof pixel - 1);`,
        commitsAndFails:
          '#include <stdlib.h>\nbayma_write_checkpoint("{\\"answer\\": 42}");\nabort();',
        exits: "#include <stdlib.h>\nexit(3);",
        crashes: "int *nothing = 0; *nothing = 1;",
        spins: "for (;;) ;",
      }),
    ).toMatchInlineSnapshot(`
      "
      a project's own: ok
      a project's own: ok; 42
      define: ok
      read: ok; 42
      several lines: ok; "BAYMA"
      wait: ok; 42
      show: ok; { 2, 4, 6 }
      stdout: ok; stdout "out\\n"
      stderr: ok; stderr "err\\n"
      a character in two writes: ok; stdout "€\\n"
      a flood: ok; 42; stdout "…"; cut
      images: ok; 2 images
      fail: error; because "The cell was ended by signal 6 (Aborted)."
      no code of its language: error; because "<<< inputs >>>:1:1: error: expected identifier or '('"
      read, after failures: error; because "input_line_4:1:1: error: use of undeclared identifier 'marker'"
      commit: ok; "seeded"
      exit: error; because "The cell ended the process with exit status 3."
      after the exit: ok; "{"answer":41}"
      crash: error; because "The cell was ended by signal 11 (Segmentation fault)."
      after the crash: ok; "{"answer":41}"
      interrupted: interrupted
      after the interrupt: ok; "{"answer":41}"; told "bayma: the interrupted exec could be stopped only with this session's runtime, which was started again from its checkpoint committed at <when>: only its checkpointed state survived, and the rest of its live state is gone."
      commit and fail: error; because "The cell was ended by signal 6 (Aborted)."
      its checkpoint: json-v1, json-inline
      what ran as its server was killed: interrupted, server_restart
      a server later: ok; "{"answer":41}"
      two servers later: ok; "{"answer":41}"
      "
    `);
  }),
  TRIED,
);

slow(
  "C++ does what every runtime does",
  WHY,
  Effect.gen(function* () {
    expect(
      yield* contract("cpp", {
        lines: [
          "#include <algorithm>",
          "#include <cctype>",
          "#include <string>",
          "std::string loud(std::string name) {",
          "  std::ranges::transform(name, name.begin(), [](unsigned char c) { return char(std::toupper(c)); });",
          "  return name;",
          "}",
          'loud("bayma")',
        ].join("\n"),
        waits:
          "#include <future>\nint answer() { return 42; }\nstd::async(std::launch::async, answer).get()",
        project: { "helper.h": "inline int helped() { return 42; }\n" },
        uses: ['#include "helper.h"', "helped()"],
        shows:
          '#include <map>\n#include <string>\n#include <vector>\nstd::map<std::string, std::vector<int>>{{"bayma", {2, 4, 6}}}',
        splits:
          '#include <unistd.h>\nwrite(1, "\\xe2", 1);\nwrite(1, "\\x82\\xac\\n", 3);',
        floods:
          "#include <cstdio>\nfor (int i = 0; i < 200000; ++i) std::putchar('x');\n40 + 2",
        images: (path) =>
          `${PIXEL_IN_C}\nbayma_display_image_file(${path});\nbayma_display_image(pixel, sizeof pixel - 1);`,
        commitsAndFails:
          '#include <stdexcept>\nbayma_write_checkpoint(R"({"answer": 42})");\nthrow std::runtime_error("no");',
        exits: "#include <cstdlib>\nstd::exit(3);",
        crashes: "int *nothing = nullptr; *nothing = 1;",
        spins: "for (;;) ;",
      }),
    ).toMatchInlineSnapshot(`
      "
      a project's own: ok
      a project's own: ok; 42
      define: ok
      read: ok; 42
      several lines: ok; "BAYMA"
      wait: ok; 42
      show: ok; {"bayma": [2, 4, 6]}
      stdout: ok; stdout "out\\n"
      stderr: ok; stderr "err\\n"
      a character in two writes: ok; stdout "€\\n"
      a flood: ok; 42; stdout "…"; cut
      images: ok; 2 images
      fail: error; because "The cell was ended by signal 6 (Aborted)."
      no code of its language: error; because "<<< inputs >>>:1:1: error: expected expression"
      read, after failures: error; because "input_line_3:1:1: error: use of undeclared identifier 'marker'"
      commit: ok; "seeded"
      exit: error; because "The cell ended the process with exit status 3."
      after the exit: ok; "{\\"answer\\":41}"
      crash: error; because "The cell was ended by signal 11 (Segmentation fault)."
      after the crash: ok; "{\\"answer\\":41}"
      interrupted: interrupted
      after the interrupt: ok; "{\\"answer\\":41}"; told "bayma: the interrupted exec could be stopped only with this session's runtime, which was started again from its checkpoint committed at <when>: only its checkpointed state survived, and the rest of its live state is gone."
      commit and fail: error; because "uncaught exception: no"
      its checkpoint: json-v1, json-inline
      what ran as its server was killed: interrupted, server_restart
      a server later: ok; "{\\"answer\\":41}"
      two servers later: ok; "{\\"answer\\":41}"
      "
    `);
  }),
  TRIED,
);

slow(
  "Lean does what every runtime does",
  WHY,
  Effect.gen(function* () {
    expect(
      yield* contract("lean", {
        lines:
          'def loud (name : String) : String := name.toUpper\n#eval loud "bayma"',
        waits: "#eval (Task.spawn fun _ => 40 + 2).get",
        project: {},
        uses: [],
        shows: '#eval ("bayma", [2, 4, 6])',
        splits: '#eval IO.println "€"\n#eval 1',
        floods: "#eval do\n  IO.print (\"\".pushn 'x' 200000)\n  return 40 + 2",
        images: (path) =>
          `#eval Bayma.displayImageFile ${path}\n#eval do Bayma.displayImage (← IO.FS.readBinFile ${path})`,
        commitsAndFails:
          'def other := 1\n#eval (throw (IO.userError "no") : IO Unit)',
        exits: "#eval (IO.Process.exit 3 : IO Unit)",
        crashes:
          "partial def deeper (n : Nat) : Nat := deeper (n + 1) + 1\n#eval deeper 0",
        spins: "partial def spin (n : Nat) : Nat := spin (n + 1)\n#eval spin 0",
      }),
    ).toMatchInlineSnapshot(`
      "
      define: ok
      read: ok; 42
      several lines: ok; "BAYMA"
      wait: ok; 42
      show: ok; ("bayma", [2, 4, 6])
      stdout: ok; 1; stdout "out\\n"
      stderr: ok; 1; stderr "err\\n"
      a character in two writes: ok; 1; stdout "€\\n"
      a flood: ok; 42; stdout "…"; cut
      images: ok; 2 images
      fail: error; because "1:0: no"
      no code of its language: error; because "1:3: unexpected token '('; expected identifier"
      read, after failures: ok; 42
      commit: ok; "seeded"
      exit: error; because "runtime process exited: transport session <session> exited unexpectedly (code=3, signal=none)"
      after the exit: ok; 42; told "bayma: this session's runtime process ended, so it was started again from its checkpoint committed at <when>: only its checkpointed state survived, and the rest of its live state is gone."
      crash: error; because "runtime process exited: transport session <session> exited unexpectedly (code=null, signal=SIGABRT)"
      after the crash: ok; 42; told "bayma: this session's runtime process ended, so it was started again from its checkpoint committed at <when>: only its checkpointed state survived, and the rest of its live state is gone."
      interrupted: interrupted
      after the interrupt: ok; 42; told "bayma: the interrupted exec could be stopped only with this session's runtime, which was started again from its checkpoint committed at <when>: only its checkpointed state survived, and the rest of its live state is gone."
      commit and fail: error; because "2:0: no"
      its checkpoint: lean-environment-v1, binary-sidecar
      what ran as its server was killed: interrupted, server_restart
      a server later: ok; 42
      two servers later: ok; 42
      "
    `);
  }),
  TRIED,
);

slow(
  "Go does what every runtime does",
  WHY,
  Effect.gen(function* () {
    expect(
      yield* contract("go", {
        lines:
          'import "strings"\nfunc loud(name string) string { return strings.ToUpper(name) }\nloud("bayma")',
        waits:
          "answer := make(chan int)\ngo func() { answer <- 40 + 2 }()\n<-answer",
        project: {
          "go.mod": "module helper\n\ngo 1.26\n",
          "answer/answer.go":
            "package answer\n\nfunc Value() int { return 42 }\n",
        },
        uses: ['import "helper/answer"\nanswer.Value()'],
        shows: 'map[string][]int{"bayma": {2, 4, 6}}',
        splits:
          'import "os"\nos.Stdout.Write([]byte{0xe2})\nos.Stdout.Write([]byte{0x82, 0xac, 0x0a})',
        floods:
          'import (\n\t"fmt"\n\t"strings"\n)\nfmt.Print(strings.Repeat("x", 200_000))\n40 + 2',
        images: (path) =>
          `import "os"\nbayma_display_image_file(${path})\npixel, _ := os.ReadFile(${path})\nbayma_display_image(pixel)`,
        commitsAndFails:
          'bayma_write_checkpoint(map[string]int{"answer": 42})\npanic("no")',
        exits: 'import "os"\nos.Exit(3)',
        crashes: "func deeper(x int) int { return deeper(x+1) + 1 }\ndeeper(1)",
        spins: "for {}",
      }),
    ).toMatchInlineSnapshot(`
      "
      a project's own: ok; 42
      define: ok
      read: ok; 42
      several lines: ok; BAYMA
      wait: ok; 42
      show: ok; map[bayma:[2 4 6]]
      stdout: ok; 4, <nil>; stdout "out\\n"
      stderr: ok; 4, <nil>; stderr "err\\n"
      a character in two writes: ok; 3, <nil>; stdout "€\\n"
      a flood: ok; 42; stdout "…"; cut
      images: ok; 2 images
      fail: error; because "panic: no"
      no code of its language: error; because "4:1: expected 'IDENT', found '}'"
      read, after failures: ok; 42
      commit: ok; seeded
      exit: error; because "runtime process exited: transport session <session> exited unexpectedly (code=3, signal=none)"
      after the exit: ok; 42; told "bayma: this session's runtime process ended, so it was started again from its checkpoint committed at <when>: only its checkpointed state survived, and the rest of its live state is gone."
      crash: error; because "runtime process exited: transport session <session> exited unexpectedly (code=2, signal=none)"
      after the crash: ok; 42; told "bayma: this session's runtime process ended, so it was started again from its checkpoint committed at <when>: only its checkpointed state survived, and the rest of its live state is gone."
      interrupted: interrupted
      after the interrupt: ok; 42; told "bayma: the interrupted exec could be stopped only with this session's runtime, which was started again from its checkpoint committed at <when>: only its checkpointed state survived, and the rest of its live state is gone."
      commit and fail: error; because "panic: no"
      its checkpoint: json-v1, json-inline
      what ran as its server was killed: interrupted, server_restart
      a server later: ok; 43
      two servers later: ok; 43
      "
    `);
  }),
  TRIED,
);
