/** What the static checks say is wrong, and the run of them. */
import { BAYMA_VERSION } from "@bayma/core/version";
import { expect, test } from "@bayma/testing";
import { Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";

import {
  type Check,
  describe,
  layoutProblems,
  movingProblems,
  type Package,
  runChecks,
  versionProblems,
} from "../src/index.ts";

const aPackage = (
  directory: string,
  dependencies: ReadonlyArray<string> = [],
  described = true,
  version = BAYMA_VERSION,
): Package => {
  const [tier = "", name = ""] = directory.split("/");
  return { name, version, tier, directory, dependencies, described };
};

for (const [name, packages, problems] of [
  [
    "a package may depend on its own tier and those before it",
    [
      aPackage("packages-core/core"),
      aPackage("packages-build/a", ["core", "b", "effect"]),
      aPackage("packages-build/b"),
    ],
    [],
  ],
  [
    "and on none after it",
    [
      aPackage("packages-core/core", ["cli"]),
      aPackage("packages-entrypoints/cli"),
    ],
    [
      "packages-core/core: depends on cli, of packages-entrypoints, which comes after packages-core",
    ],
  ],
  [
    "a package says what it is",
    [aPackage("packages-core/core", [], false)],
    [
      "packages-core/core: src/index.ts does not begin by saying what the package is",
    ],
  ],
  [
    "every package is of one version",
    [aPackage("packages-core/core", [], true, "0.0.1")],
    [`packages-core/core: is 0.0.1, where bayma is ${BAYMA_VERSION}`],
  ],
  [
    "a directory is a tier's",
    [aPackage("packages-misc/a")],
    [
      "packages-misc/a: packages-misc is no tier: one of packages-generated, packages-core, packages-clients, packages-engine, packages-runtimes, packages-surfaces, packages-build, packages-entrypoints",
    ],
  ],
] as const) {
  test(
    `layout: ${name}`,
    Effect.sync(() => {
      expect(layoutProblems(packages)).toEqual(problems);
    }),
  );
}

for (const [name, lines, problems] of [
  ["a folder moved out of may shrink", { old: 9 }, []],
  ["and be gone", {}, []],
  [
    "and not grow",
    { old: 11 },
    [
      "old/ holds 11 lines of TypeScript, more than the 10 it held: put what is new in a packages-* directory",
    ],
  ],
] as const) {
  test(
    `folders moved out of: ${name}`,
    Effect.sync(() => {
      expect(movingProblems(lines, { old: 10 })).toEqual(problems);
    }),
  );
}

for (const [name, contents, problems] of [
  ["one everywhere", { a: "v=1 v=1", b: "v=1" }, []],
  [
    "another in one file, said once",
    { a: "v=1", b: "v=2 v=2" },
    ["b names 2, where a names 1"],
  ],
  [
    "two in one file",
    { a: "v=1 v=2", b: "v=1" },
    ["a names 2, where a names 1"],
  ],
  [
    "none where one is expected",
    { a: "v=1", b: "" },
    ["b names no version where one is expected"],
  ],
  [
    "none at all",
    {},
    [
      "a names no version where one is expected",
      "b names no version where one is expected",
    ],
  ],
] as const) {
  test(
    `versions: ${name}`,
    Effect.sync(() => {
      const pattern = /v=(\d)/gu;
      const namings = [
        { file: "a", pattern },
        { file: "b", pattern },
      ];
      expect(
        versionProblems(namings, new Map(Object.entries(contents))),
      ).toEqual(problems);
    }),
  );
}

/** A check that takes `seconds` and finds `problems`. */
const check = (
  name: string,
  seconds: number,
  ...problems: ReadonlyArray<string>
): Check<never> => ({
  name,
  problems: Effect.as(Effect.sleep(`${seconds} seconds`), problems),
});

test(
  "checks run side by side, one that is to be after them then, each to its end whatever the others find, and all that is wrong is said",
  Effect.gen(function* () {
    const running = yield* Effect.forkChild(
      runChecks([
        { ...check("tests", 1), after: true },
        check("types", 2, "a.ts: no"),
        check("lint", 1.5),
        check("layout", 1, "one", "two"),
      ]),
    );
    yield* TestClock.adjust("3 seconds");
    const checked = yield* Fiber.join(running);
    expect(describe(checked)).toBe(`FAIL  types   2.0 s
ok    lint    1.5 s
FAIL  layout  1.0 s
ok    tests   1.0 s

types:
a.ts: no

layout:
one
two`);
  }),
);
