/** What is made of a runtime's output, however it comes. */
import { expect, test } from "@bayma/testing";
import { Effect } from "effect";

import { BLANK, hear, listening, plain, read } from "../src/index.ts";

const READY = /(?:^|[\r\n])READY> /gu;

/** How often a runtime that printed `parts` has prompted. */
const prompted = (...parts: ReadonlyArray<string>): number =>
  parts.reduce((screen, text) => read(screen, text, READY), BLANK).prompts;

/** What has been heard of a probe that expects `expected`, of a runtime that printed `parts`. */
const heard = (expected: string, ...parts: ReadonlyArray<string>) =>
  parts.reduce(
    (hearing, text) => hear(hearing, text, READY),
    listening(expected),
  );

for (const [name, parts, prompts] of [
  ["that has come whole", ["READY> "], 1],
  ["that came in parts", ["1\nREA", "DY", "> "], 1],
  ["each time it comes", ["READY> ", "1\nREADY> 2\nREADY> "], 3],
  ["once, though it is looked at again", ["READY> ", "1", "2"], 1],
  ["coloured for a terminal", ["\u001B[32mREADY>\u001B[0m "], 1],
  ["not where it is within a line", ["NOT READY> "], 0],
  ["after more than is looked at again", ["x".repeat(5000), "\nREADY> "], 1],
] as const) {
  test(
    `a prompt is counted: ${name}`,
    Effect.sync(() => {
      expect(prompted(...parts)).toBe(prompts);
    }),
  );
}

test(
  "a probe is answered once what it expects has been printed, and a prompt after it",
  Effect.sync(() => {
    expect(heard("ACK 1", "ACK", " 1\nREADY", "> ").answered).toBe(true);
    // A prompt before it is one of what was interrupted.
    expect(heard("ACK 1", "\nREADY> \nACK 1").answered).toBe(false);
    expect(heard("ACK 1", "\nREADY> \nACK 2\nREADY> ").answered).toBe(false);
  }),
);

test(
  "what a probe has heard is no more than what its answer may begin in",
  Effect.sync(() => {
    const flood = "x".repeat(1_000_000);
    expect(heard("Q", flood).tail).toBe("");
    expect(heard("ACK", flood).tail).toBe("xx");
    expect(heard("x", flood, flood).tail.length).toBeLessThan(2000);
  }),
);

test(
  "what only a terminal reads is no part of what was said",
  Effect.sync(() => {
    expect(plain("\u001B[1;31mno\u001B[0m room\u001B[2K")).toBe("no room");
  }),
);
