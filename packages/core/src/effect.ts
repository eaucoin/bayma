import { BunServices } from "@effect/platform-bun";
import { Operator } from "@bayma/core/operator";
import { Sandbox } from "@bayma/sandbox";
import { Effect, Layer, ManagedRuntime, Duration } from "effect";
import {
  filesClosed,
  holdingFiles,
  markSandboxResumed,
  markSandboxSaved,
  resumesWithin,
  runningTimeout,
  sandboxRunsOn,
  sandboxSaved,
} from "./sandbox.ts";
import { report } from "./telemetry/record.ts";

// Where what is written in Effect meets what is not yet: the latter runs the
// former here, and is what the former tells the operator and asks of the
// sandbox through.

const operator = Layer.succeed(Operator, {
  tell: (line, of) => Effect.sync(() => report(line, of)),
});

const sandbox = Layer.succeed(
  Sandbox,
  Sandbox.of({
    isSaved: Effect.sync(sandboxSaved),
    save: Effect.sync(markSandboxSaved),
    resume: Effect.sync(markSandboxResumed),
    running: Effect.promise(sandboxRunsOn),
    saving: Effect.never,
    sleep: (duration) =>
      Effect.callback<void>((resume) => {
        const timeout = runningTimeout(
          () => resume(Effect.void),
          Duration.toMillis(Duration.fromInputUnsafe(duration)),
        );
        return Effect.sync(() => timeout.clear());
      }),
    holdingFiles: (work) =>
      Effect.contextWith((context) =>
        Effect.flatten(
          Effect.promise(() =>
            holdingFiles(() =>
              Effect.runPromiseExit(Effect.provideContext(work, context)),
            ),
          ),
        ),
      ),
    filesClosed: Effect.promise(filesClosed),
    resumesWithin: (seconds) =>
      Effect.promise(() => resumesWithin(seconds * 1000)),
  }),
);

/** What anything written in Effect is given here. */
export const services = Layer.mergeAll(BunServices.layer, operator, sandbox);

const runtime = ManagedRuntime.make(services);

/** Runs `effect`: what it gives, or what it fails with, thrown. */
export function run<A, E>(
  effect: Effect.Effect<A, E, Layer.Success<typeof services>>,
): Promise<A> {
  return runtime.runPromise(effect);
}

/** Runs `effect`, which waits for nothing. */
export function runNow<A, E>(
  effect: Effect.Effect<A, E, Layer.Success<typeof services>>,
): A {
  return runtime.runSync(effect);
}
