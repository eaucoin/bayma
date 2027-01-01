/** What the command says: on stdout, whole lines, in the order they are said. */
import { Effect, Stdio, Stream } from "effect";

/** Writes `data` to `to`, once what was written before has been. */
export const write = Effect.fnUntraced(function* (
  to: "stdout" | "stderr",
  data: string | Uint8Array,
) {
  const stdio = yield* Stdio.Stdio;
  yield* Stream.run(Stream.succeed(data), stdio[to]());
});

export const say = (text: string) => write("stdout", `${text}\n`);
