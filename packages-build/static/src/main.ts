/** `bun run static`. */
import { BunRuntime, BunServices } from "@effect/platform-bun";
import { Console, Effect, Path, Schema } from "effect";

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

const main = Effect.gen(function* () {
  const path = yield* Path.Path;
  const here = yield* path.fromFileUrl(new URL("../../..", import.meta.url));
  const checked = yield* runChecks(checksOf(here));
  yield* Console.log(describe(checked));
  const failed = checked.flatMap(({ name, problems }) =>
    problems.length === 0 ? [] : [name],
  );
  yield* failed.length > 0
    ? new SomethingWrong({ checks: failed })
    : Effect.void;
});

BunRuntime.runMain(Effect.provide(main, BunServices.layer), {
  disableErrorReporting: true,
});
