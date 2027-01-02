/** A command of bayma's run to its end. */
import { Effect, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { ServerFailed } from "./server.ts";

/** What a command ended with, and what it said. */
export interface Ran {
  readonly code: number;
  readonly out: string;
  readonly err: string;
}

/** Runs `command` to its end, for five minutes at most, with nothing on its stdin. */
export const ran = Effect.fn("ran")(
  function* ({ command, args, options }: ChildProcess.StandardCommand) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const child = yield* spawner.spawn(
      ChildProcess.make(command, args, { ...options, stdin: "ignore" }),
    );
    const [out, err, code] = yield* Effect.all(
      [
        Stream.mkString(Stream.decodeText(child.stdout)),
        Stream.mkString(Stream.decodeText(child.stderr)),
        child.exitCode,
      ],
      { concurrency: 3 },
    );
    return { code: Number(code), out, err } satisfies Ran;
  },
  Effect.scoped,
  (running, { args }: ChildProcess.StandardCommand) =>
    running.pipe(
      Effect.timeout("5 minutes"),
      Effect.mapError(
        ({ message }) =>
          new ServerFailed({
            doing: `running bayma ${JSON.stringify(args)}`,
            said: message,
          }),
      ),
    ),
);
