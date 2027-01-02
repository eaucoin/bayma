/**
 * What bayma tells its operator's OpenTelemetry of itself: traces, metrics and logs, exported over
 * OTLP's HTTP protocols where the standard environment variables say, and nowhere until they do.
 * https://opentelemetry.io/docs/specs/otel/configuration/sdk-environment-variables/
 * https://opentelemetry.io/docs/specs/otel/protocol/exporter/
 *
 * All are as the specification describes, with four differences. Each signal is exported only where
 * an endpoint or an exporter is set for it, or for every signal: an endpoint for logs alone exports
 * logs alone. bayma exports over OTLP's HTTP protocols alone: a server serving MCP over stdio owns
 * stdout, where a console exporter would write. A variable set to the empty string is unset. And
 * metrics are read every interval but sent only where a reading has changed since they were last
 * sent, as an idle server has nothing new to tell; deltas, the first export after a restore, and an
 * export at least every five minutes are always sent.
 */
export * from "./host.ts";
export * from "./record.ts";
export * from "./settings.ts";
export * from "./telemetry.ts";
