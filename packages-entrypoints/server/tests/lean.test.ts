/** What a Lean session does of its own. */
import { expect, slow } from "@bayma/testing";
import { home, TRIED } from "@bayma/trial";
import { Effect } from "effect";

import { lasting, put, talk, transcript } from "./talk.ts";

const WHY = "its sessions are run";

slow(
  "a session imports in its first cell, and what a cell says comes by its severity, with where in it",
  WHY,
  Effect.gen(function* () {
    expect(
      yield* talk("lean", [
        [
          "import Lean.Data.Json",
          "open Lean",
          "#eval (Json.mkObj []).compress",
        ].join("\n"),
        "import Lean",
        ["theorem t : 1 = 1 := sorry", "#check t"].join("\n"),
        'def x : Nat := "no"',
      ]),
    ).toMatchInlineSnapshot(`
      "
      ok; "{}"
      error; because "1:0: invalid 'import' command, it must be used in the beginning of the file"
      ok; t : 1 = 1; stderr "1:8: warning: declaration uses \`sorry\`\\n"
      error; because "1:15: Type mismatch\\n  \\"no\\"\\nhas type\\n  String\\nbut is expected to have type\\n  Nat"
      "
    `);
  }),
  TRIED,
);

slow(
  "what a session declared is there for the next server: its instances, its simp set, its open namespaces and what is private",
  WHY,
  Effect.gen(function* () {
    const place = yield* home;
    const id = yield* Effect.scoped(
      Effect.gen(function* () {
        const session = yield* (yield* place.serve()).create("lean");
        const declared = yield* Effect.forEach(
          [
            "structure Point where\n  x : Nat\n  y : Nat\ninstance : Inhabited Point := ⟨⟨7, 8⟩⟩",
            "def keep := 41\n@[simp] theorem keep_eq : keep = 41 := rfl",
            "namespace Geo\ndef origin : Point := ⟨0, 0⟩\nend Geo\nopen Geo",
            "private def secret := 5",
          ],
          session.run,
        );
        expect(transcript(place, declared)).toBe("\nok\nok\nok\nok\n");
        return session.id;
      }),
    );
    const session = yield* (yield* place.serve()).takeUp(id);
    const used = yield* Effect.forEach(
      [
        "#eval (default : Point).x + origin.y + secret",
        "example : keep + 1 = 42 := by simp\n#eval keep + 1",
      ],
      session.run,
    );
    expect(used).toMatchObject([
      { status: "ok", result: "12" },
      { status: "ok", result: "42" },
    ]);
  }),
  TRIED,
);

slow(
  "a Lake project of another Lean than the runtime's starts no session, and it is said which is which",
  WHY,
  Effect.gen(function* () {
    const place = yield* home;
    yield* put(place, {
      "lakefile.toml": 'name = "elsewhere"\n',
      "lean-toolchain": "leanprover/lean4:v4.0.0\n",
    });
    const bayma = yield* place.serve();
    const refused = yield* Effect.flip(bayma.create("lean"));
    expect(lasting(place, refused.said)).toMatchInlineSnapshot(
      `"the Lake project in <home> names leanprover/lean4:v4.0.0 in its lean-toolchain; this runtime runs Lean 4.34.0"`,
    );
  }),
  TRIED,
);
