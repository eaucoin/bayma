/** The options of bayma's commands, each given once, as a name and its value. */
import { Effect, Schema } from "effect";

/** A command was not given what it takes. */
export class UsageError extends Schema.TaggedError<UsageError>()("UsageError", {
  reason: Schema.String,
}) {
  override get message(): string {
    return this.reason;
  }
}

const refuse = (reason: string): Effect.Effect<never, UsageError> =>
  Effect.fail(new UsageError({ reason }));

/** What `args` give of the options `names`, by their names. */
export const parseOptions = (
  args: ReadonlyArray<string>,
  names: ReadonlyArray<string>,
): Effect.Effect<ReadonlyMap<string, string>, UsageError> =>
  Effect.gen(function* () {
    const parsed = new Map<string, string>();
    for (let index = 0; index < args.length; index += 2) {
      const [name = "", value] = args.slice(index, index + 2);
      if (!names.includes(name)) {
        return yield* refuse(`unknown option ${name}`);
      }
      if (parsed.has(name)) {
        return yield* refuse(`option ${name} may be provided only once`);
      }
      if (value === undefined || value.startsWith("--")) {
        return yield* refuse(`option ${name} requires one value`);
      }
      parsed.set(name, value);
    }
    return parsed;
  });
