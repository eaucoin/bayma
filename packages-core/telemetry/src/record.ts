/** What is recorded, besides spans and metrics. */
import { Operator } from "@bayma/core/operator";
import { Console, Effect, Layer, type LogLevel } from "effect";

import { type Attributes } from "./host.ts";

/** The annotation that names the event a log record is of. */
export const EVENT = "event.name";

/** The attributes that say a span failed, and why, where nothing of bayma's failed. */
export const STATUS = "otel.status_code";
export const STATUS_MESSAGE = "otel.status_description";

/** A log record of something that happened: `name`, where it has one. */
export const logEvent = (
  level: LogLevel.Severity,
  body: string,
  attributes: Attributes,
  name?: string,
): Effect.Effect<void> =>
  Effect.logWithLevel(level)(body).pipe(
    Effect.annotateLogs(
      name === undefined ? attributes : { ...attributes, [EVENT]: name },
    ),
  );

/** Tells the server's operator `line` on stderr, and records it. */
export const report = (
  line: string,
  attributes: Attributes = {},
  level: LogLevel.Severity = "Warn",
): Effect.Effect<void> =>
  Effect.andThen(Console.error(line), logEvent(level, line, attributes));

/** An operator who is told on stderr, and whose telemetry has it too. */
export const layerOperator: Layer.Layer<never> = Layer.succeed(Operator, {
  tell: (line, of) => report(line, of),
});
