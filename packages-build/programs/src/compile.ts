/** A program compiled to run by itself. */
import { answerOf, runToSuccess } from "@bayma/development";
import { Effect, FileSystem, Path, Schema } from "effect";

/** The Buns a program may carry, each of which asks no more of a processor than x86-64 does. */
export const TARGETS = [
  "bun-linux-x64-baseline",
  "bun-linux-x64-musl-baseline",
] as const;
export type Target = (typeof TARGETS)[number];

export interface Compiled {
  readonly target?: Target;
  /** Whether it is compiled ahead of time, or has its JavaScript, and compiles that as it runs. */
  readonly aot?: boolean;
  /** Whether what it never calls is left out of its Bun. */
  readonly trim?: boolean;
}

const Meta = Schema.fromJsonString(
  Schema.Struct({ inputs: Schema.Record(Schema.String, Schema.Unknown) }),
);

/** The program is not what it is to be. */
export class NotBuilt extends Schema.TaggedError<NotBuilt>()("NotBuilt", {
  reason: Schema.String,
}) {
  override get message(): string {
    return this.reason;
  }
}

/**
 * Compiles `entrypoint` to `program`, and gives the modules that it has. What it is compiled with
 * is pinned by the lock file, the Bun it carries too.
 */
export const compile = Effect.fn("compile")(function* (
  entrypoint: string,
  program: string,
  {
    target = "bun-linux-x64-baseline",
    aot = true,
    trim = false,
  }: Compiled = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const meta = `${program}.meta.json`;
  const bun = yield* path.fromFileUrl(
    new URL(import.meta.resolve(`@oven/${target}/bin/bun`)),
  );
  yield* runToSuccess([
    "bun",
    "compile",
    "--no-script",
    entrypoint,
    ...(aot ? [] : ["--no-aot"]),
    ...(trim ? ["--trim"] : []),
    "--target",
    target,
    "--compile-executable-path",
    bun,
    "--outfile",
    program,
    `--metafile=${meta}`,
  ]);
  const { inputs } = yield* Effect.flatMap(
    fs.readFileString(meta),
    Schema.decodeEffect(Meta),
  );
  yield* fs.remove(meta);
  return Object.keys(inputs);
});

/** What is not to ship, as the path of a module of it has it. */
const UNSHIPPED = [
  ["packages-build/", "of bayma's development"],
  ["/src/testing.ts", "for its tests"],
] as const;

/** Fails where any of `modules`, those of a program, is for bayma's development or its tests alone. */
export const shipsNoneOfDevelopment = (
  modules: ReadonlyArray<string>,
): Effect.Effect<void, NotBuilt> => {
  const astray = UNSHIPPED.flatMap(([part, what]) =>
    modules.flatMap((module) =>
      module.includes(part) ? [`${module} is ${what}`] : [],
    ),
  );
  return astray.length === 0
    ? Effect.void
    : new NotBuilt({
        reason: `${astray.join(", ")}, which bayma is not to ship`,
      });
};

/** Fails unless `program` says that it is of `version`. */
export const isOfVersion = Effect.fnUntraced(function* (
  program: string,
  version: string,
) {
  const said = yield* answerOf([program, "version"]);
  if (said !== version) {
    yield* new NotBuilt({
      reason: `${program} says it is ${said}, not ${version}`,
    });
  }
});
