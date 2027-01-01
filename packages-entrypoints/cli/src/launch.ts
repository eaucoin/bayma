/**
 * Running one of the image's commands as `docker run -i --rm` would: its streams are this
 * command's, as are the signals it is sent, and the status it exits with.
 */
import { type Ending, endings } from "@bayma/core";
import { Docker, type Frame } from "@bayma/docker";
import {
  Bytes,
  Effect,
  Option,
  Predicate,
  Queue,
  Ref,
  Stdio,
  Stream,
} from "effect";

import { containerOf, type ImageCommand } from "./container.ts";
import { type Image, MissingImage } from "./image.ts";
import { write } from "./say.ts";

const NUMBERS: Readonly<Record<Ending, number>> = {
  SIGHUP: 1,
  SIGINT: 2,
  SIGTERM: 15,
};

/** What of `frames` was written to `stream`. */
const writtenTo = (
  stream: Frame["stream"],
  frames: ReadonlyArray<Frame>,
): Uint8Array =>
  Bytes.concat(
    frames.flatMap((each) => (each.stream === stream ? [each.data] : [])),
  );

/**
 * Runs `command` of `image` with `args` until it has exited and been removed: its status. What it
 * writes to stdout goes to `stdout`.
 */
export const launch = Effect.fn("launch")(function* (
  image: Image,
  command: ImageCommand,
  args: ReadonlyArray<string>,
  stdout: "stdout" | "stderr" = "stdout",
) {
  const docker = yield* Docker;
  const { stdin } = yield* Stdio.Stdio;
  const spec = yield* containerOf(image.reference, command, args);
  // Heeded from the first: a signal that comes before the container runs cancels it, so that none
  // is left behind, made but never started; one that comes after is passed on to it.
  const signals = yield* endings;
  const started = yield* Ref.make(false);
  const id = yield* Effect.acquireRelease(
    Effect.catchIf(
      docker.create(spec),
      (error) =>
        Predicate.isTagged(error, "DockerRefused") && error.status === 404,
      () => new MissingImage(image),
    ),
    // What is reported is why it did not run, not how removing it went.
    (made) =>
      Effect.flatMap(Ref.get(started), (ran) =>
        ran ? Effect.void : Effect.ignore(docker.remove(made)),
      ),
  );
  // Attached and watched before it starts, so that none of its output, nor its exit, is missed.
  const attached = yield* docker.attach(id, spec.OpenStdin);
  const exited = yield* docker.watchExit(id);
  const cancelled = yield* Queue.poll(signals);
  if (Option.isSome(cancelled)) {
    return 128 + NUMBERS[cancelled.value];
  }
  yield* docker.start(id);
  yield* Ref.set(started, true);

  yield* Queue.take(signals).pipe(
    Effect.flatMap((signal) =>
      Effect.catch(docker.kill(id, signal), ({ message }) =>
        write("stderr", `bayma: could not forward ${signal}: ${message}\n`),
      ),
    ),
    Effect.forever,
    Effect.forkScoped,
  );
  // Its stdin ends with this command's: a stdio server's signal to shut down.
  yield* spec.OpenStdin
    ? Stream.runForEach(stdin, attached.write).pipe(
        Effect.ensuring(attached.end),
        Effect.ignore,
        Effect.forkScoped,
      )
    : Effect.void;
  const [status] = yield* Effect.all(
    [
      exited,
      Stream.runForEachArray(attached.output, (frames) =>
        Effect.andThen(
          write(stdout, writtenTo("stdout", frames)),
          write("stderr", writtenTo("stderr", frames)),
        ),
      ),
    ],
    { concurrency: 2 },
  );
  return status;
}, Effect.scoped);
