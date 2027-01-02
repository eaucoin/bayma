/** The run of the tests that try bayma as it ships. */
import {
  BUN_TEST,
  developmentCommand,
  repository,
  runTests,
} from "@bayma/development";
import { buildServer } from "@bayma/programs";
import { Config, Effect, FileSystem, Path, Schema } from "effect";
import { Argument } from "effect/cli";

/** A test failed, as its runner said. */
class TestsFailed extends Schema.TaggedError<TestsFailed>()("TestsFailed", {
  code: Schema.Number,
}) {
  override get message(): string {
    return `bun test exited with ${this.code}`;
  }
}

/** What the tests find bayma's parts by, and where in the repository each is made. */
const MADE = [
  ["BAYMA_PAYLOAD_DIR", "dist/payload"],
  ["BAYMA_CLANG_BUILD_DIR", ".work/clang"],
] as const;

/** Each part that is made and that the environment does not name already, by its variable. */
const made = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const here = yield* repository;
  const found = yield* Effect.forEach(
    MADE,
    Effect.fnUntraced(function* ([name, place]) {
      const named = yield* Config.String(name).pipe(Config.withDefault(""));
      const at = path.join(here, place);
      return named === "" && (yield* fs.exists(at))
        ? [[name, at] as const]
        : [];
    }),
  );
  return Object.fromEntries<string>(found.flat());
});

/** `bun run test`, whose arguments are bun's own. */
export const testCommand = developmentCommand(
  "test",
  "Compile the server, and run the tests, the slow ones too, of what is made: dist/payload, and the image BAYMA_IMAGE names. Arguments are bun test's, its flags after --",
  { args: Argument.String("args").pipe(Argument.variadic()) },
  Effect.fnUntraced(function* ({ args }) {
    const path = yield* Path.Path;
    const here = yield* repository;
    // The servers the tests start are the program bayma ships.
    yield* buildServer(path.join(here, "dist"));
    const { code } = yield* runTests(
      BUN_TEST,
      ["bun", "test", "--config=bunfig.packages.toml", ...args],
      {
        cwd: here,
        env: { ...(yield* made), RUN_SLOW_TESTS: "true" },
        shown: true,
      },
    );
    yield* code === 0 ? Effect.void : new TestsFailed({ code });
  }),
);
