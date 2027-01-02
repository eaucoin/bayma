/**
 * The checks `bun run static` runs, and the run of them: side by side, each to its end, whatever
 * the others come to, so that one run says everything there is to fix.
 */
import { Clock, Effect, FileSystem, Option, Path, Schema } from "effect";
import { type ChildProcessSpawner } from "effect/process";

import {
  BUN_TEST,
  type Ran,
  run,
  runTests,
  type Words,
} from "@bayma/development";
import { generatedProblems } from "@bayma/generate";
import { layoutProblems, type Package, TIERS } from "./layout.ts";
import { MOVING, movingProblems } from "./moving.ts";
import { BUN_NAMINGS, versionProblems } from "./versions.ts";

/** What a check came to: what is wrong, nothing where it passed. */
export interface Checked {
  readonly name: string;
  readonly millis: number;
  readonly problems: ReadonlyArray<string>;
}

/** A check, by what it asks of the machine. */
export interface Check<R> {
  readonly name: string;
  readonly problems: Effect.Effect<ReadonlyArray<string>, never, R>;
  /** Whether it is made once the others are, as what it times would be slow beside them. */
  readonly after?: true;
}

/** A check could not be made at all. */
export class CheckFailed extends Schema.TaggedError<CheckFailed>()(
  "CheckFailed",
  { doing: Schema.String, cause: Schema.Defect() },
) {}

type Machine =
  ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path;

/** bun's `args`, run as `runBy` runs it, what it said being what is wrong where it fails. */
const program = <E extends { readonly message: string }, R>(
  name: string,
  args: ReadonlyArray<string>,
  runBy: (command: Words) => Effect.Effect<Ran, E, R>,
): Check<R> => ({
  name,
  problems: runBy(["bun", ...args]).pipe(
    Effect.map(({ code, out, err }) => {
      const said = [out, err].map((each) => each.trim()).filter(Boolean);
      return code === 0
        ? []
        : [
            said.length === 0
              ? `bun ${args.join(" ")} exited with ${code}`
              : said.join("\n"),
          ];
    }),
    Effect.catch((error) =>
      Effect.succeed([`bun ${args.join(" ")} did not run: ${error.message}`]),
    ),
  ),
});

const Manifest = Schema.fromJsonString(
  Schema.Struct({
    name: Schema.String,
    version: Schema.String,
    dependencies: Schema.optionalKey(
      Schema.Record(Schema.String, Schema.String),
    ),
    devDependencies: Schema.optionalKey(
      Schema.Record(Schema.String, Schema.String),
    ),
  }),
);

/** Reads what a check needs of the repository, what could not be read being what is wrong. */
const reading = <R>(
  name: string,
  read: Effect.Effect<ReadonlyArray<string>, { readonly message: string }, R>,
): Check<R> => ({
  name,
  problems: Effect.catch(read, (error) => Effect.succeed([error.message])),
});

/** The packages in the directories named for a tier. */
const packagesIn = Effect.fn("packagesIn")(function* (root: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const tiers = (yield* fs.readDirectory(root))
    .filter((name) => name.startsWith("packages-"))
    .toSorted();
  const directories = yield* Effect.forEach(tiers, (tier) =>
    Effect.map(fs.readDirectory(path.join(root, tier)), (names) =>
      names
        .toSorted()
        .map((name) => ({ tier, directory: path.join(tier, name) })),
    ),
  );
  return yield* Effect.forEach(
    directories.flat(),
    Effect.fnUntraced(function* ({ tier, directory }) {
      const manifest = yield* Effect.flatMap(
        fs.readFileString(path.join(root, directory, "package.json")),
        Schema.decodeUnknownEffect(Manifest),
      );
      const index = yield* Effect.option(
        fs.readFileString(path.join(root, directory, "src", "index.ts")),
      );
      return {
        name: manifest.name,
        version: manifest.version,
        tier,
        directory,
        dependencies: [
          ...Object.keys(manifest.dependencies ?? {}),
          ...Object.keys(manifest.devDependencies ?? {}),
        ],
        described: Option.isSome(index) && index.value.startsWith("/**"),
      } satisfies Package;
    }),
    { concurrency: 8 },
  );
});

/** How many lines of TypeScript `folder` holds, what is installed or built apart. */
const linesIn = Effect.fn("linesIn")(function* (root: string, folder: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const names = (yield* fs.readDirectory(path.join(root, folder), {
    recursive: true,
  })).filter(
    (name) =>
      /\.tsx?$/u.test(name) &&
      !/(?:^|\/)(?:node_modules|dist|target)\//u.test(name),
  );
  const lines = yield* Effect.forEach(
    names,
    (name) =>
      Effect.map(
        fs.readFileString(path.join(root, folder, name)),
        (text) => text.split("\n").length - 1,
      ),
    { concurrency: 16 },
  );
  return lines.reduce((sum, each) => sum + each, 0);
});

/** The packages every rule holds for, wherever they are. */
const HELD = TIERS.map((tier) => `${tier}/`);

/** Every check of the repository at `root`, the slow tests among them unless it is to be `quick`. */
export const checksOf = (
  root: string,
  { quick }: { readonly quick: boolean },
): ReadonlyArray<Check<Machine>> => {
  const checked = (name: string, ...args: ReadonlyArray<string>) =>
    program(name, args, (command) => run(command, { cwd: root }));
  return [
    checked("types", "check", "--no-script", "-p", "tsconfig.json"),
    checked(
      "types of packages-*",
      "check",
      "--no-script",
      "-p",
      "tsconfig.packages.json",
    ),
    checked("lint", "lint", "--no-script", "."),
    checked("format", "fmt", "--no-script", "--check"),
    {
      ...program(
        "tests of packages-*",
        ["test", "--config=bunfig.packages.toml", ...HELD],
        (command) =>
          runTests(BUN_TEST, command, {
            cwd: root,
            env: quick ? {} : { RUN_SLOW_TESTS: "true" },
          }),
      ),
      after: true,
    },
    reading("packages-generated", generatedProblems(root)),
    reading("layout", Effect.map(packagesIn(root), layoutProblems)),
    reading(
      "folders moved out of",
      Effect.map(
        Effect.forEach(Object.keys(MOVING), (folder) =>
          Effect.map(
            linesIn(root, folder),
            (lines): readonly [string, number] => [folder, lines],
          ),
        ),
        (counted) => movingProblems(Object.fromEntries(counted)),
      ),
    ),
    reading(
      "versions",
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const named = [...new Set(BUN_NAMINGS.map(({ file }) => file))];
        const contents = yield* Effect.forEach(named, (file) =>
          Effect.map(
            fs.readFileString(path.join(root, file)),
            (text): readonly [string, string] => [file, text],
          ),
        );
        return versionProblems(BUN_NAMINGS, new Map(contents));
      }),
    ),
  ];
};

const sideBySide = <R>(
  checks: ReadonlyArray<Check<R>>,
): Effect.Effect<ReadonlyArray<Checked>, never, R> =>
  Effect.forEach(
    checks,
    Effect.fnUntraced(function* (check) {
      const began = yield* Clock.currentTimeMillis;
      const problems = yield* check.problems;
      return {
        name: check.name,
        millis: (yield* Clock.currentTimeMillis) - began,
        problems,
      };
    }),
    { concurrency: "unbounded" },
  );

/**
 * Runs `checks` side by side, those to be made after the others then, each to its end: what each
 * came to, the later last.
 */
export const runChecks = <R>(
  checks: ReadonlyArray<Check<R>>,
): Effect.Effect<ReadonlyArray<Checked>, never, R> =>
  Effect.map(
    Effect.forEach(
      [
        checks.filter(({ after }) => after === undefined),
        checks.filter(({ after }) => after === true),
      ],
      sideBySide,
    ),
    (checked) => checked.flat(),
  );

/** What `checked` reads as: a line for each check, then all that is wrong. */
export const describe = (checked: ReadonlyArray<Checked>): string => {
  const width = Math.max(...checked.map(({ name }) => name.length));
  const lines = checked.map(
    ({ name, millis, problems }) =>
      `${problems.length === 0 ? "ok  " : "FAIL"}  ${name.padEnd(width)}  ${(millis / 1000).toFixed(1)} s`,
  );
  const wrong = checked.flatMap(({ name, problems }) =>
    problems.length === 0 ? [] : [`\n${name}:\n${problems.join("\n")}`],
  );
  return [...lines, ...wrong].join("\n");
};
