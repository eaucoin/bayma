import { context, metrics, propagation, trace } from "@opentelemetry/api";
import { logs } from "@opentelemetry/api-logs";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import {
  getNumberFromEnv,
  W3CTraceContextPropagator,
} from "@opentelemetry/core";
import { OTLPLogExporter as JsonLogExporter } from "@opentelemetry/exporter-logs-otlp-http";
import { OTLPLogExporter as ProtobufLogExporter } from "@opentelemetry/exporter-logs-otlp-proto";
import { OTLPMetricExporter as JsonMetricExporter } from "@opentelemetry/exporter-metrics-otlp-http";
import { OTLPMetricExporter as ProtobufMetricExporter } from "@opentelemetry/exporter-metrics-otlp-proto";
import { OTLPTraceExporter as JsonTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { OTLPTraceExporter as ProtobufTraceExporter } from "@opentelemetry/exporter-trace-otlp-proto";
import {
  defaultResource,
  detectResources,
  envDetector,
  hostDetector,
  processDetector,
  resourceFromAttributes,
} from "@opentelemetry/resources";
import {
  BatchLogRecordProcessor,
  LoggerProvider,
} from "@opentelemetry/sdk-logs";
import {
  MeterProvider,
  PeriodicExportingMetricReader,
} from "@opentelemetry/sdk-metrics";
import {
  BasicTracerProvider,
  BatchSpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import type { SignalExport } from "./config.ts";

// The OpenTelemetry SDK, which only telemetry that is configured loads. Each
// exporter reads its endpoint, headers, compression, and timeout, and each
// processor its own settings, from OpenTelemetry's environment variables.

/** What exports what is left, and stops. */
export type Stop = () => Promise<void>;

/**
 * Starts the SDK for `exports`, with `attributes` as the resource beneath
 * what the environment and the host and process detectors say.
 */
export function startSdk(
  exports: readonly SignalExport[],
  attributes: Record<string, string>,
): Stop {
  const resource = defaultResource()
    .merge(resourceFromAttributes(attributes))
    .merge(
      detectResources({
        detectors: [hostDetector, processDetector, envDetector],
      }),
    );
  const stops: Stop[] = [];
  context.setGlobalContextManager(
    new AsyncLocalStorageContextManager().enable(),
  );
  propagation.setGlobalPropagator(new W3CTraceContextPropagator());
  for (const { signal, protocol } of exports) {
    const json = protocol === "http/json";
    if (signal === "traces") {
      const provider = new BasicTracerProvider({
        resource,
        spanProcessors: [
          new BatchSpanProcessor(
            json ? new JsonTraceExporter() : new ProtobufTraceExporter(),
          ),
        ],
      });
      trace.setGlobalTracerProvider(provider);
      stops.push(() => provider.shutdown());
    } else if (signal === "metrics") {
      const exportIntervalMillis =
        getNumberFromEnv("OTEL_METRIC_EXPORT_INTERVAL") ?? 60_000;
      const provider = new MeterProvider({
        resource,
        readers: [
          new PeriodicExportingMetricReader({
            exporter: json
              ? new JsonMetricExporter()
              : new ProtobufMetricExporter(),
            exportIntervalMillis,
            // An export may take no longer than the interval between two, as
            // the reader requires: the timeout is clamped to the interval.
            exportTimeoutMillis: Math.min(
              getNumberFromEnv("OTEL_METRIC_EXPORT_TIMEOUT") ?? 30_000,
              exportIntervalMillis,
            ),
          }),
        ],
      });
      metrics.setGlobalMeterProvider(provider);
      stops.push(() => provider.shutdown());
    } else {
      const provider = new LoggerProvider({
        resource,
        processors: [
          new BatchLogRecordProcessor({
            exporter: json ? new JsonLogExporter() : new ProtobufLogExporter(),
          }),
        ],
      });
      logs.setGlobalLoggerProvider(provider);
      stops.push(() => provider.shutdown());
    }
  }
  return async () => {
    await Promise.all(stops.map((stop) => stop()));
  };
}
