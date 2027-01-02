/** Where what development records goes. */
import {
  type Environment,
  layer as exported,
  settingsOf,
} from "@bayma/telemetry";
import { Effect, Layer, Option } from "effect";

import { DEVELOPMENT } from "./names.ts";
import { developmentResource } from "./resource.ts";
import { Recorded } from "./run.ts";

/** Exports what is recorded where `environment` says, all of it before it goes; nowhere unless it does. */
export const developmentTelemetry = (environment: Environment) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const { traces, metrics, logs } = settingsOf(environment);
      const isRecorded =
        Option.isSome(traces) || Option.isSome(metrics) || Option.isSome(logs);
      return Layer.merge(
        exported({
          environment,
          attributes: isRecorded ? yield* developmentResource(environment) : {},
          bearerTokenFile: Option.none(),
          scope: DEVELOPMENT,
        }),
        Layer.succeed(Recorded, isRecorded),
      );
    }),
  );
