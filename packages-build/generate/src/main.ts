/** `bun run generate`, which writes the packages in packages-generated, or checks them. */
import { runMain } from "@bayma/core";
import { Console, Effect, Path, Schema } from "effect";
import { Command, Flag } from "effect/cli";
import { FetchHttpClient } from "effect/http";

import { dockerPackage } from "./docker.ts";
import { describeAgain, problems, write } from "./generated.ts";

const GENERATED = [dockerPackage];

/** A package is not what it would be written as. */
class NotAsWritten extends Schema.TaggedError<NotAsWritten>()("NotAsWritten", {
  problems: Schema.Array(Schema.String),
}) {
  override get message(): string {
    return this.problems.join("\n");
  }
}

const main = Command.make(
  "generate",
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
    const path = yield* Path.Path;
    const root = yield* path.fromFileUrl(new URL("../../..", import.meta.url));
    if (check) {
      const wrong = yield* Effect.forEach(GENERATED, (each) =>
        problems(root, each),
      );
      yield* wrong.flat().length > 0
        ? new NotAsWritten({ problems: wrong.flat() })
        : Effect.void;
    } else {
      for (const each of GENERATED) {
        yield* describe ? describeAgain(root, each) : Effect.void;
        yield* write(root, each);
        yield* Console.log(`wrote ${each.directory}`);
      }
    }
  }),
);

runMain(
  Command.run(main, { version: "1" }).pipe(
    Effect.provide(FetchHttpClient.layer),
  ),
);
