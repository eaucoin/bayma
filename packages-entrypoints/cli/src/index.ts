/**
 * The `bayma` command, published to npm as `bayma-repl`: it sets bayma up on this machine, and
 * launches bayma's servers and doctor in bayma's image of its own version.
 */
import { Effect, Match, Runtime, Schema } from "effect";

import { connect } from "./connect.ts";
import { image } from "./image.ts";
import { launch } from "./launch.ts";
import { VERSION } from "./release.ts";
import { type Request, requestOf, USAGE } from "./request.ts";
import { say, write } from "./say.ts";
import { setUp } from "./setup.ts";
import { showStatus } from "./status.ts";
import { uninstall } from "./uninstall.ts";

export * from "./invocation.ts";
export * from "./pulling.ts";

/** The command ended with a status that is no success, and said why where it was its to say. */
export class Exited extends Schema.TaggedError<Exited>()("Exited", {
  status: Schema.Int,
}) {
  override readonly [Runtime.errorExitCode] = this.status;
  override readonly [Runtime.errorReported] = false;
}

/** Does what is asked: the status it comes to. */
const answer = Match.typeTags<Request>()({
  Help: () => Effect.as(say(USAGE), 0),
  Version: () => Effect.as(say(VERSION), 0),
  Launch: (asked) =>
    connect(
      Effect.flatMap(image, (wanted) =>
        launch(wanted, asked.command, asked.args),
      ),
    ),
  SetUp: ({ upgrade }) =>
    Effect.map(connect(setUp(upgrade)), (registered) => (registered ? 0 : 1)),
  Status: () => Effect.as(showStatus(), 0),
  Uninstall: ({ purge }) => Effect.as(uninstall(purge), 0),
});

/** The command, given `args`: it fails with the status it ends with, unless that is 0. */
export const command = Effect.fn("command")(function* (
  args: ReadonlyArray<string>,
) {
  const status = yield* Effect.fromResult(requestOf(args)).pipe(
    Effect.flatMap(answer),
    Effect.catchTag("NoSuchCommand", ({ message }) =>
      Effect.as(write("stderr", `${message}\n`), 2),
    ),
    Effect.catch(({ message }) =>
      Effect.as(write("stderr", `bayma: ${message}\n`), 1),
    ),
  );
  yield* status === 0 ? Effect.void : new Exited({ status });
});
