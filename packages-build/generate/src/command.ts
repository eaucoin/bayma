/** `bun run generate`, which writes what is generated here, or checks it. */
import { developmentCommand, repository } from "@bayma/development";
import { Console, Effect, Schema } from "effect";
import { Flag } from "effect/cli";
import { FetchHttpClient } from "effect/http";

import { dockerPackage } from "./docker.ts";
import {
  describeAgain,
  problems,
  problemsOfFile,
  write,
  writeFile,
} from "./generated.ts";
import { hostFiles } from "./hosts.ts";

const GENERATED = [dockerPackage];

/** What of the repository at `root` is not what it would be written as. */
export const generatedProblems = Effect.fn("generatedProblems")(function* (
  root: string,
) {
  const packages = yield* Effect.forEach(GENERATED, (each) =>
    problems(root, each),
  );
  const files = yield* Effect.forEach(hostFiles, (each) =>
    problemsOfFile(root, each),
  );
  return [...packages.flat(), ...files.flat()];
});

/** Something is not what it would be written as. */
class NotAsWritten extends Schema.TaggedError<NotAsWritten>()("NotAsWritten", {
  problems: Schema.Array(Schema.String),
}) {
  override get message(): string {
    return this.problems.join("\n");
  }
}

export const generateCommand = developmentCommand(
  "generate",
  "Write what is generated here, or check it",
  {
    check: Flag.Boolean("check").pipe(
      Flag.withDescription("Change nothing, and fail where something would"),
      Flag.withDefault(false),
    ),
    describe: Flag.Boolean("describe").pipe(
      Flag.withDescription("Take each description from its source again first"),
      Flag.withDefault(false),
    ),
  },
  Effect.fnUntraced(function* ({ check, describe }) {
    const root = yield* repository;
    if (check) {
      const all = yield* generatedProblems(root);
      yield* all.length > 0 ? new NotAsWritten({ problems: all }) : Effect.void;
    } else {
      for (const each of GENERATED) {
        yield* describe ? describeAgain(root, each) : Effect.void;
        yield* write(root, each);
        yield* Console.log(`wrote ${each.directory}`);
      }
      for (const each of hostFiles) {
        yield* writeFile(root, each);
        yield* Console.log(`wrote ${each.file}`);
      }
    }
  }, Effect.provide(FetchHttpClient.layer)),
);
