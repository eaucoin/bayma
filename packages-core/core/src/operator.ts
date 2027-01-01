/**
 * What the server's operator is told: a line on stderr of what it does or could not do that no
 * client asked for, with what it is of beside it.
 */
import { Console, Context, type Effect } from "effect";

export class Operator extends Context.Reference<{
  readonly tell: (
    line: string,
    of?: Readonly<Record<string, string>>,
  ) => Effect.Effect<void>;
}>("@bayma/core/Operator", {
  defaultValue: () => ({ tell: (line) => Console.error(line) }),
}) {}
