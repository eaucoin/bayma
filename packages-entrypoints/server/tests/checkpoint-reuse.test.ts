/**
 * What --checkpoint-reuse changes: a Python session reads its checkpoint only as a cell does, and a
 * session of Bun or Python whose cell left its checkpoint as it was commits none. And what it does
 * not: what each cell reads, and what is committed.
 */
import { expect, slow } from "@bayma/testing";
import { home, type Session, TRIED } from "@bayma/trial";
import { Effect, FileSystem, Path, Schema } from "effect";

import { transcript } from "./talk.ts";

const WHY = "its sessions are run, by one server after another";

const Manifest = Schema.fromJsonString(
  Schema.Struct({
    revision: Schema.String,
    sha256: Schema.String,
    compatibility: Schema.Record(Schema.String, Schema.Json),
  }),
);

/** A place whose servers have --checkpoint-reuse `reuse`, and a session there, kept from one to the next. */
const reusing = Effect.fn("reusing")(function* (
  runtime: string,
  reuse: "off" | "on",
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const place = yield* home;
  const serve = place.serve({
    args: ["--default-durability", "checkpointed", "--checkpoint-reuse", reuse],
  });
  const id = yield* Effect.scoped(
    Effect.flatMap(serve, (bayma) =>
      Effect.map(bayma.create(runtime), (session) => session.id),
    ),
  );
  const manifest = path.join(place.state, "checkpoints", id, "manifest.json");
  return {
    place,
    manifest,
    /** Does `work` with the session, in a server of its own. */
    during: <A, E, R>(work: (session: Session) => Effect.Effect<A, E, R>) =>
      Effect.scoped(
        Effect.flatMap(serve, (bayma) =>
          Effect.flatMap(bayma.takeUp(id), work),
        ),
      ),
    /** What is committed of it. */
    committed: Effect.flatMap(
      fs.readFileString(manifest),
      Schema.decodeEffect(Manifest),
    ),
  };
});

/** What each of `cells` comes to, the last after a restart, and which of them committed a checkpoint. */
const across = Effect.fn("across")(function* (
  runtime: string,
  reuse: "off" | "on",
  cells: ReadonlyArray<string>,
) {
  const { place, during, committed } = yield* reusing(runtime, reuse);
  let revision = "";
  const run = (session: Session) =>
    Effect.fnUntraced(function* (code: string) {
      const came = yield* session.run(code);
      const now = (yield* committed).revision;
      const moved = now !== revision;
      revision = now;
      // How it came back is the machine's, and no matter here.
      const { notice: _, ...rest } = came;
      return { came: rest, moved };
    });
  const before = yield* during((session) =>
    Effect.forEach(cells.slice(0, -1), run(session)),
  );
  const after = yield* during((session) =>
    Effect.forEach(cells.slice(-1), run(session)),
  );
  const all = [...before, ...after];
  return {
    said: transcript(
      place,
      all.map(({ came }) => came),
    ),
    commits: all.map(({ moved }) => (moved ? "commits" : "-")).join(" "),
  };
});

slow(
  "a Python session reads the same with it on as off, whatever it does to what it wrote or read, and commits less",
  WHY,
  Effect.gen(function* () {
    const cells = [
      // What it wrote, changed in a later cell, as the checkpoint is not.
      'd = {"n": 1}\nbayma_write_checkpoint(d)',
      'd["x"] = 1',
      "bayma_read_checkpoint()",
      // What it read, changed in the cell that read it, and in a later one.
      'r = bayma_read_checkpoint()\nr["y"] = 2',
      'r["z"] = 3',
      "sorted(bayma_read_checkpoint())",
      'bayma_write_checkpoint({"n": 2, "items": [1, 2]})',
      "1 + 1",
      "bayma_read_checkpoint()",
    ];
    const off = yield* across("python", "off", cells);
    const on = yield* across("python", "on", cells);
    expect(on.said).toBe(off.said);
    expect(on.said).toMatchInlineSnapshot(`
      "
      ok; {'n': 1}
      ok
      ok; {'n': 1}
      ok
      ok
      ok; ['n', 'y']
      ok; {'items': [1, 2], 'n': 2}
      ok; 2
      ok; {'items': [1, 2], 'n': 2}
      "
    `);
    expect([off.commits, on.commits]).toMatchInlineSnapshot(`
      [
        "commits commits commits commits commits commits commits commits commits",
        "commits - - commits - - commits - -",
      ]
    `);
  }),
  TRIED,
);

slow(
  "a Bun session commits what a cell changed of its checkpoint, however deep and however it reached it, and no more",
  WHY,
  Effect.gen(function* () {
    expect(
      yield* across("bun", "on", [
        "$checkpoint = { a: { b: 1 } }; void 0",
        "1 + 1",
        "globalThis.held ??= $checkpoint.a; void 0",
        "held.b = 2",
        "1 + 1",
        "$checkpoint.a.b",
      ]),
    ).toMatchInlineSnapshot(`
      {
        "commits": "commits - - commits - -",
        "said": 
      "
      ok
      ok; 2
      ok
      ok; 2
      ok; 2
      ok; 2
      "
      ,
      }
    `);
  }),
  TRIED,
);

/** A module whose objects count, in the interpreter's builtins, how often pickle loads them. */
const COUNTED = `open("counted.py", "w").write("""import builtins
class Counted:
    def __init__(self, value):
        self.value = value
    def __setstate__(self, state):
        builtins.loads = getattr(builtins, "loads", 0) + 1
        self.__dict__.update(state)
""")
import builtins
builtins.loads = 0
from counted import Counted
bayma_write_checkpoint(Counted(41))`;

slow(
  "a Python session reads its checkpoint in the cells that do alone, and one that cannot be read fails them alone",
  WHY,
  Effect.gen(function* () {
    expect(
      yield* across("python", "on", [
        COUNTED,
        "builtins.loads",
        "bayma_read_checkpoint().value",
        "builtins.loads",
        "builtins.loads",
        // Its class gone, as a module the session wrote and removed.
        'import os, shutil, sys\nos.remove("counted.py")\nshutil.rmtree("__pycache__", ignore_errors=True)\ndel sys.modules["counted"], Counted',
        "1 + 1",
        "bayma_read_checkpoint().value",
      ]),
    ).toMatchInlineSnapshot(`
      {
        "commits": "commits - - - - - - -",
        "said": 
      "
      ok; <counted.Counted object at <where>>
      ok; 0
      ok; 41
      ok; 1
      ok; 1
      ok
      ok; 2
      error; because "ModuleNotFoundError: No module named 'counted'"
      "
      ,
      }
    `);
  }),
  TRIED,
);

slow(
  "a checkpoint read from a thread once its cell has ended is what it is with it off",
  WHY,
  Effect.gen(function* () {
    const reads = "reader = threading.Thread(target=later)\nreader.start()";
    const seen = "reader.join()\nseen[-1]";
    const cells = [
      'import threading, time\nseen = []\ndef later():\n    time.sleep(0.1)\n    seen.append(repr(bayma_read_checkpoint()))\nbayma_write_checkpoint({"n": 1})',
      reads,
      seen,
      `bayma_read_checkpoint()\n${reads}`,
      seen,
      `bayma_write_checkpoint({"n": 2})\n${reads}`,
      seen,
      "1 + 1",
    ];
    const off = yield* across("python", "off", cells);
    const on = yield* across("python", "on", cells);
    expect(on.said).toBe(off.said);
    expect(on.said).toMatchInlineSnapshot(`
      "
      ok; {'n': 1}
      ok
      ok; "{'n': 1}"
      ok
      ok; "{'n': 1}"
      ok
      ok; "{'n': 2}"
      ok; 2
      "
    `);
  }),
  TRIED,
);

/** Writes a module. Tags differ in length: a source of the same second is told from its bytecode by its size. */
const tagged = (tag: string) =>
  `open("tagged.py", "w").write("class Tagged:\\n    def tag(self):\\n        return '${tag}'\\n")`;

slow(
  "a module reloaded before its checkpoint is read gives what is read its new class with it on, and its old one off",
  WHY,
  Effect.gen(function* () {
    const cells = [
      `${tagged("first")}\nimport tagged\nbayma_write_checkpoint(tagged.Tagged())`,
      `${tagged("second")}\nimport importlib\nimportlib.reload(tagged)\ntag = bayma_read_checkpoint().tag()\nbayma_write_checkpoint(tagged.Tagged())\ntag`,
      "1 + 1",
    ];
    const off = yield* across("python", "off", cells);
    const on = yield* across("python", "on", cells);
    expect([off.said, on.said]).toMatchInlineSnapshot(`
      [
        
      "
      ok; <tagged.Tagged object at <where>>
      ok; 'first'
      ok; 2
      "
      ,
        
      "
      ok; <tagged.Tagged object at <where>>
      ok; 'second'
      ok; 2
      "
      ,
      ]
    `);
  }),
  TRIED,
);

for (const [runtime, writes] of [
  ["Python", 'bayma_write_checkpoint({"n": 1})'],
  ["Bun", "$checkpoint = { n: 1 }; void 0"],
] as const) {
  slow(
    `a checkpoint that an older ${runtime} made is committed again, by the one that runs now`,
    WHY,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { manifest, during, committed } = yield* reusing(
        runtime.toLowerCase(),
        "on",
      );
      yield* during((session) => session.run(writes));
      const made = yield* committed;
      const older = (yield* fs.readFileString(manifest)).replace(
        /("runtimeVersion": *)"[^"]*"/u,
        '$1"0.0.1"',
      );
      yield* fs.writeFileString(manifest, older);
      expect((yield* committed).compatibility).not.toEqual(made.compatibility);
      yield* during((session) => session.run("1 + 1"));
      const again = yield* committed;
      expect(again).toEqual({ ...made, revision: again.revision });
      expect(again.revision).not.toBe(made.revision);
    }),
    TRIED,
  );
}
