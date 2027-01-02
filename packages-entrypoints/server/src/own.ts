/** This process: what it was started with, and what is done to it. */
// eslint-disable-next-line no-restricted-imports -- what HOME is where nothing says it
import { homedir } from "node:os";

import { type Ending } from "@bayma/core";
import { Context, Effect, Layer } from "effect";

export type Environment = Readonly<Record<string, string | undefined>>;

export class Own extends Context.Service<
  Own,
  {
    /** What it was started with, whatever it runs with since. */
    readonly env: Environment;
    readonly home: string;
    readonly cwd: string;
    /** Its own program, which is every command of bayma's. */
    readonly program: string;
    /** Has it, and all it starts from now on, run with `environment` and nothing else. */
    readonly runWith: (
      environment: Readonly<Record<string, string>>,
    ) => Effect.Effect<void>;
    /** Ends it as `signal` does, heeded by nobody. */
    readonly endBy: (signal: Ending) => Effect.Effect<never>;
  }
>()("@bayma/server/Own") {
  static readonly layer = Layer.sync(Own, () => {
    // eslint-disable-next-line no-restricted-globals -- this is where the process is met
    const here = process;
    return {
      env: { ...here.env },
      home: here.env["HOME"] || homedir(),
      cwd: here.cwd(),
      program: here.execPath,
      runWith: (environment) =>
        Effect.sync(() => {
          for (const name of Object.keys(here.env)) {
            if (!(name in environment)) {
              // eslint-disable-next-line @typescript-eslint/no-dynamic-delete -- a variable is unset by nothing else
              delete here.env[name];
            }
          }
          Object.assign(here.env, environment);
        }),
      endBy: (signal) =>
        Effect.andThen(
          Effect.sync(() => {
            here.kill(here.pid, signal);
          }),
          Effect.never,
        ),
    };
  });
}
