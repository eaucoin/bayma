/** `bun run static`, and `bun run static:quick`, which leaves the slow tests out. */
import { developmentCommand, repository } from "@bayma/development";
import { Console, Effect, Schema } from "effect";
import { Flag } from "effect/cli";

import { checksOf, describe, runChecks } from "./checks.ts";

/** Something is wrong, and has been said. */
class SomethingWrong extends Schema.TaggedError<SomethingWrong>()(
  "SomethingWrong",
  { checks: Schema.Array(Schema.String) },
) {
  override get message(): string {
    return `failed: ${this.checks.join(", ")}`;
  }
}

export const staticCommand = developmentCommand(
  "static",
  "Run every check that needs nothing running: types, lint, format, tests, the packages' layout and versions",
  {
    quick: Flag.Boolean("quick").pipe(
      Flag.withDescription("Leave the slow tests out"),
      Flag.withDefault(false),
    ),
  },
  Effect.fnUntraced(function* ({ quick }) {
    const checked = yield* runChecks(checksOf(yield* repository, { quick }));
    yield* Console.log(describe(checked));
    const failed = checked.flatMap(({ name, problems }) =>
      problems.length === 0 ? [] : [name],
    );
    yield* failed.length > 0
      ? new SomethingWrong({ checks: failed })
      : Effect.void;
  }),
);
