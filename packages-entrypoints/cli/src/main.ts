/** The `bayma` command, as a program. */
import { runUnheeding } from "@bayma/core";
import { Effect, Stdio } from "effect";

import { command, Invocation } from "./index.ts";

// A signal ends it as it would any program, but for what it launches, whose signals they are then.
runUnheeding(
  Stdio.Stdio.pipe(
    Effect.flatMap(({ args }) => args),
    Effect.flatMap(command),
    Effect.provide(Invocation.layer),
  ),
);
