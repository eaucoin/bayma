/** What each runtime's sessions are asked to run, every one the same things in its own language. */

/** A one-pixel PNG, in base64, which the conversation leaves as `pixel.png` in the session's folder. */
export const PIXEL =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

/** The cells of one runtime. */
export interface Cells {
  readonly define: string;
  readonly read: string;
  /** Says "out" on stdout. */
  readonly out: string;
  /** Says "err" on stderr. In a cell of its own: which of two pipes is read first is chance. */
  readonly err: string;
  /** Fails as it runs. */
  readonly failing: string;
  /** Is no code of the language. */
  readonly refused: string;
  readonly writeCheckpoint: string;
  readonly readCheckpoint: string;
  readonly showImage: string;
  /** Says "going", then ends by nothing but an interrupt. */
  readonly endless: string;
}

const cCells = (stdio: string, json: (text: string) => string): Cells => ({
  define: "int marker = 41;",
  read: "marker + 1",
  out: `#include <${stdio}>\nfputs("out\\n", stdout);`,
  err: `#include <${stdio}>\nfputs("err\\n", stderr);`,
  failing: "#include <stdlib.h>\nabort();",
  refused: "int (",
  writeCheckpoint: `bayma_write_checkpoint(${json('{"answer": 41}')});\n"seeded"`,
  readCheckpoint: "bayma_read_checkpoint()",
  showImage: 'bayma_display_image_file("pixel.png");',
  endless: `#include <${stdio}>\nputs("going");\nfflush(stdout);\nvolatile int on = 1;\nwhile (on) {}`,
});

/** Every runtime's cells, by the name a session is created with. */
export const CELLS: Readonly<Record<string, Cells>> = {
  bun: {
    define: "const marker = 41",
    read: "marker + 1",
    out: 'console.log("out")',
    err: 'console.error("err")',
    failing: 'throw new TypeError("no")',
    refused: "let (",
    writeCheckpoint: '$checkpoint = new Map([["answer", 41]]); "seeded"',
    readCheckpoint: '$checkpoint.get("answer") + 1',
    showImage: '$displayImage("pixel.png")',
    endless: 'console.log("going"); await new Promise(() => {})',
  },
  python: {
    define: "marker = 41",
    read: "marker + 1",
    out: 'print("out")',
    err: 'import sys\nprint("err", file=sys.stderr)',
    failing: 'raise ValueError("no")',
    refused: "def (",
    writeCheckpoint: 'bayma_write_checkpoint({"answer": 41})\n"seeded"',
    readCheckpoint: 'bayma_read_checkpoint()["answer"] + 1',
    showImage: 'bayma_display_image("pixel.png")',
    endless:
      'import time\nprint("going", flush=True)\nwhile True: time.sleep(0.01)',
  },
  "dotnet-script": {
    define: "var marker = 41;",
    read: "marker + 1",
    out: 'Console.WriteLine("out");',
    err: 'Console.Error.WriteLine("err");',
    failing: 'throw new InvalidOperationException("no");',
    refused: "var (",
    writeCheckpoint:
      'bayma_write_checkpoint(new Dictionary<string, int> { ["answer"] = 41 });\n"seeded"',
    readCheckpoint:
      'var checkpoint = bayma_read_checkpoint<Dictionary<string, int>>();\ncheckpoint!["answer"] + 1',
    showImage: 'bayma_display_image("pixel.png");',
    endless:
      'Console.WriteLine("going");\nawait Task.Delay(System.Threading.Timeout.Infinite);',
  },
  rust: {
    define: "let marker = 41;",
    read: "marker + 1",
    out: 'println!("out");',
    err: 'eprintln!("err");',
    failing: 'panic!("no");',
    refused: "let (",
    writeCheckpoint: [
      'let state: std::collections::BTreeMap<String, i64> = std::collections::BTreeMap::from([(String::from("answer"), 41_i64)]);',
      "bayma_rust_support::write_checkpoint(&mut bayma_checkpoint, &state).unwrap();",
      '"seeded"',
    ].join("\n"),
    readCheckpoint: [
      "let state: std::collections::BTreeMap<String, i64> = bayma_rust_support::read_checkpoint(&bayma_checkpoint).unwrap().unwrap();",
      'state["answer"] + 1',
    ].join("\n"),
    showImage: 'bayma_rust_support::display_image_file("pixel.png").unwrap();',
    endless:
      'println!("going"); loop { std::thread::sleep(std::time::Duration::from_millis(10)); }',
  },
  c: cCells("stdio.h", (text) => JSON.stringify(text)),
  cpp: cCells("cstdio", (text) => `R"(${text})"`),
  lean: {
    define: "def marker := 41",
    read: "#eval marker + 1",
    out: '#eval IO.println "out"\n#eval 1',
    err: '#eval IO.eprintln "err"\n#eval 1',
    failing: '#eval (throw (IO.userError "no") : IO Unit)',
    refused: "def (",
    writeCheckpoint: 'def answer := 41\n#eval "seeded"',
    readCheckpoint: "#eval answer + 1",
    showImage: '#eval Bayma.displayImageFile "pixel.png"',
    endless: '#eval (do IO.println "going"; repeat IO.sleep 10 : IO Unit)',
  },
  go: {
    define: "marker := 41",
    read: "marker + 1",
    out: 'import "fmt"\nfmt.Println("out")',
    err: 'import (\n\t"fmt"\n\t"os"\n)\nfmt.Fprintln(os.Stderr, "err")',
    failing: 'panic("no")',
    refused: "var (",
    writeCheckpoint:
      'bayma_write_checkpoint(map[string]int{"answer": 41})\n"seeded"',
    readCheckpoint:
      'var state map[string]int\nbayma_read_checkpoint(&state)\nstate["answer"] + 1',
    showImage: 'bayma_display_image_file("pixel.png")',
    endless:
      'import (\n\t"fmt"\n\t"time"\n)\nfmt.Println("going")\nfor {\n\ttime.Sleep(10 * time.Millisecond)\n}',
  },
};
