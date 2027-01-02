/** What is kept of a runtime's on the machine holds what it is to, whole, and is never changed under what runs. */
import { machine } from "@bayma/languages/testing";
import { expect, live } from "@bayma/testing";
import { Effect, FileSystem } from "effect";

import { asset, written } from "../src/index.ts";

live(
  "a file is named for what it holds, written once, and refused once it holds something else",
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const file = yield* asset("python", "harness.py", "one\n");
    expect(file).toMatch(/\/assets\/python\/[0-9a-f]{24}-harness\.py$/u);
    expect(yield* fs.readFileString(file)).toBe("one\n");
    expect(yield* asset("python", "harness.py", "one\n")).toBe(file);
    expect(yield* asset("python", "harness.py", "two\n")).not.toBe(file);

    yield* fs.writeFileString(file, "corrupt");
    const { message } = yield* Effect.flip(
      asset("python", "harness.py", "one\n"),
    );
    expect(message).toBe(`runtime asset content does not match ${file}`);
    expect(yield* fs.readFileString(file)).toBe("corrupt");
  }).pipe(Effect.provide(machine)),
);

live(
  "a file is replaced whole where it holds something else, with nothing left beside it",
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped();
    const file = `${directory}/kept/props`;
    yield* written(file, "one");
    yield* written(file, "two");
    expect(yield* fs.readFileString(file)).toBe("two");
    expect(yield* fs.readDirectory(`${directory}/kept`)).toEqual(["props"]);
  }),
);
