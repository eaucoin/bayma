/** The command line bayma is developed with, as a program. */
import { runMain } from "@bayma/core";
import { BAYMA_VERSION } from "@bayma/core/version";
import { developmentTelemetry } from "@bayma/development";
import { Effect } from "effect";
import { Command } from "effect/cli";

import { developmentCommands } from "./commands.ts";

runMain(
  Command.run(developmentCommands, { version: BAYMA_VERSION }).pipe(
    // eslint-disable-next-line no-restricted-globals -- this is where the program's environment is met
    Effect.provide(developmentTelemetry(process.env)),
  ),
);
