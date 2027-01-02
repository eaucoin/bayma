/** What a Bun session does of its own. */
import { expect, slow } from "@bayma/testing";
import { TRIED } from "@bayma/trial";
import { Effect } from "effect";

import { talk } from "./talk.ts";

const WHY = "its sessions are run";

slow(
  "a cell of Bun is a module of its REPL, in TypeScript or JavaScript, and may be a block or an object",
  WHY,
  Effect.gen(function* () {
    expect(
      yield* talk("bun", [
        [
          'const path = await import("node:path");',
          'console.log(require("node:path").basename("/a/b"), path.basename("/a/c"));',
          "JSON.stringify([__filename, __dirname])",
        ].join("\n"),
        ["{", "  const n = 20;", "  console.log(`block ${n + 1}`);", "}"].join(
          "\n",
        ),
        "{ answer: 42 }",
        "{ const n =",
        [
          "interface Point { x: number; y: number }",
          "type Pair<T> = [T, T];",
          "const identity = <T,>(value: T): T => value;",
          "function norm(point: Point): number { return Math.hypot(point.x, point.y); }",
          "let pair: Pair<number> = [3, 4];",
          "const point = { x: pair[0], y: pair[1] } as Point;",
          'console.log(identity<string>("typed"));',
          "norm(point)",
        ].join("\n"),
        '[1, 2].map((n) => n * 2).join(",")',
        ['console.log("visible");', "void 0"].join("\n"),
      ]),
    ).toMatchInlineSnapshot(`
      "
      ok; "[\\"input.ts\\",\\"\\"]"; stdout "b c\\n"
      ok; stdout "block 21\\n"
      ok; {
        answer: 42,
      }
      error; because "AggregateError: Parse error"
      ok; 5; stdout "typed\\n"
      ok; "2,4"
      ok; stdout "visible\\n"
      "
    `);
  }),
  TRIED,
);

slow(
  "what a cell writes to its streams itself is heard as its own writes are, and refused as Bun refuses it",
  WHY,
  Effect.gen(function* () {
    expect(
      yield* talk("bun", [
        [
          'await new Promise((resolve) => process.stdout.write("called back\\n", resolve));',
          '"resolved"',
        ].join("\n"),
        "process.stdout.write(null); 40 + 2",
      ]),
    ).toMatchInlineSnapshot(`
      "
      ok; "resolved"; stdout "called back\\n"
      error; because "TypeError: process stream writes require a string or ArrayBuffer view"
      "
    `);
  }),
  TRIED,
);
