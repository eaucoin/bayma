import { readFileSync } from "node:fs";
import { Agent as HttpAgent } from "node:http";
import { Agent as HttpsAgent } from "node:https";
import { resolve } from "node:path";
import { context, diag, propagation, trace, metrics } from "@opentelemetry/api";
import { logs } from "@opentelemetry/api-logs";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import {
  CompositePropagator,
  ExportResultCode,
  getNumberFromEnv,
  getStringFromEnv,
  W3CBaggagePropagator,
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
  AggregationTemporality,
  DataPointType,
  MeterProvider,
  PeriodicExportingMetricReader,
  type PushMetricExporter,
  type ResourceMetrics,
} from "@opentelemetry/sdk-metrics";
import {
  BasicTracerProvider,
  BatchSpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import { readTokenFile } from "../token-file.ts";
import type { SignalExport } from "./config.ts";
import type { Sdk } from "./index.ts";

// The OpenTelemetry SDK, which only telemetry that is configured loads,
// assembled from its parts rather than OpenTelemetry's Node SDK so that what
// bayma ships carries only what exports over OTLP's HTTP protocols. Each
// exporter reads its endpoint, headers, compression, and timeout, and each
// processor and reader its own settings, from OpenTelemetry's environment
// variables; see config.ts. Only the exporters' HTTP agents are bayma's own,
// made as the SDK would make them, so that a restored sandbox can end the
// connections they keep (exportAgents), and what the metrics reader exports
// through, which sends only what changed (changesOnly).

/** The bearer an export carries: the token a file holds, as last read. */
interface Bearer {
  /** The headers of an export, which fails while no token could be read. */
  headers: () => Promise<Record<string, string>>;
  /** Reads the token again, as the SDK reconnects. */
  reread: () => void;
}

/**
 * The bearer of the token `file` holds, read now, as the server starts, and
 * again only as the SDK reconnects, as its sandbox is restored, perhaps for
 * another host with a token of its own: never as an export goes, as a file
 * open as the sandbox is saved must be as it was when the sandbox is restored,
 * which a host rewriting the token for the restore would refuse it for. An
 * export while no token could be read fails, which is said on stderr, once
 * until a token is read again.
 */
function bearerOf(file: string): Bearer {
  const read = () => readTokenFile(file, "the telemetry bearer token");
  let token: string | undefined = read();
  let failure: unknown;
  return {
    headers: async () => {
      if (token === undefined) throw failure;
      return { authorization: `Bearer ${token}` };
    },
    reread: () => {
      try {
        token = read();
      } catch (error) {
        if (token !== undefined)
          process.stderr.write(
            `bayma: telemetry: not exported: ${error instanceof Error ? error.message : String(error)}\n`,
          );
        token = undefined;
        failure = error;
      }
    },
  };
}

/**
 * The file a TLS variable of `signal`'s names, as the SDK reads it: the
 * signal's own variable, or else the one for every signal, relative to the
 * working directory. One that cannot be read is said to the SDK's
 * diagnostics, as `unread`, and left out.
 */
function tlsFile(
  signal: SignalExport["signal"],
  variable: "CERTIFICATE" | "CLIENT_CERTIFICATE" | "CLIENT_KEY",
  unread: string,
): Buffer | undefined {
  const file =
    getStringFromEnv(
      `OTEL_EXPORTER_OTLP_${signal.toUpperCase()}_${variable}`,
    ) ?? getStringFromEnv(`OTEL_EXPORTER_OTLP_${variable}`);
  if (file === undefined) return undefined;
  try {
    return readFileSync(resolve(process.cwd(), file));
  } catch {
    diag.warn(unread);
    return undefined;
  }
}

/** Exports' HTTP agents, which can end every connection they keep. */
interface Agents {
  /**
   * What makes the agent `signal`'s exporter sends with, as the SDK would
   * make it: keeping its connections alive and, over HTTPS, presenting the
   * TLS files the variables name, read as the exporter is made, from the
   * environment the server started with.
   */
  of: (
    signal: SignalExport["signal"],
  ) => (protocol: string) => HttpAgent | HttpsAgent;
  /** Ends every connection each agent made keeps. */
  end: () => void;
}

function exportAgents(): Agents {
  const made: (HttpAgent | HttpsAgent)[] = [];
  return {
    of: (signal) => {
      const tls = {
        ca: tlsFile(
          signal,
          "CERTIFICATE",
          "Failed to read root certificate file",
        ),
        cert: tlsFile(
          signal,
          "CLIENT_CERTIFICATE",
          "Failed to read client certificate chain file",
        ),
        key: tlsFile(
          signal,
          "CLIENT_KEY",
          "Failed to read client certificate private key file",
        ),
      };
      return (protocol) => {
        const agent =
          protocol === "http:"
            ? new HttpAgent({ keepAlive: true })
            : new HttpsAgent({ keepAlive: true, ...tls });
        made.push(agent);
        return agent;
      };
    },
    end: () => {
      for (const agent of made) agent.destroy();
    },
  };
}

/**
 * What `metrics` read: each metric's data points, their attributes and
 * values but not when they were read, or undefined where one carries a delta,
 * which is new however much it equals the last.
 */
function readingsOf(metrics: ResourceMetrics): string | undefined {
  const read: unknown[] = [];
  for (const { scope, metrics: scoped } of metrics.scopeMetrics)
    for (const metric of scoped) {
      if (
        metric.dataPointType !== DataPointType.GAUGE &&
        metric.aggregationTemporality === AggregationTemporality.DELTA &&
        metric.dataPoints.length > 0
      )
        return undefined;
      read.push([
        scope.name,
        scope.version,
        metric.descriptor.name,
        metric.dataPoints.map(({ attributes, value }) => [attributes, value]),
      ]);
    }
  return JSON.stringify(read);
}

/**
 * The longest a server goes without sending its metrics, changed or not, so
 * that a backend that counts a series stale after some minutes without a
 * sample, or alerts on its absence, sees none go missing.
 */
export const UNCHANGED_METRICS_RESENT_MS = 5 * 60_000;

/** A metrics exporter that sends only what changed since it last sent. */
export interface ChangesExporter extends PushMetricExporter {
  /** Has the next export sent, changed or not, as to a host never sent to. */
  forget: () => void;
}

/**
 * `exporter`, exporting every `intervalMs`, sending an export only where what
 * it read differs from what the last export sent read, so that a server with
 * nothing to tell, as one in an idle sandbox, sends nothing every interval,
 * each export dirtying memory the sandbox's next save writes. Even so, an
 * export is sent where the next would come more than
 * UNCHANGED_METRICS_RESENT_MS after the last sent, by the clock `now`. An
 * export that fails is not counted as sent: the next is sent, changed or not.
 */
export function changesOnly(
  exporter: PushMetricExporter,
  intervalMs: number,
  now: () => number = Date.now,
): ChangesExporter {
  let sent: { readings: string | undefined; at: number } | undefined;
  return {
    export: (metrics, done) => {
      const readings = readingsOf(metrics);
      const at = now();
      if (
        readings !== undefined &&
        readings === sent?.readings &&
        at + intervalMs - sent.at <= UNCHANGED_METRICS_RESENT_MS
      ) {
        done({ code: ExportResultCode.SUCCESS });
        return;
      }
      sent = undefined;
      exporter.export(metrics, (result) => {
        if (result.code === ExportResultCode.SUCCESS) sent = { readings, at };
        done(result);
      });
    },
    forceFlush: () => exporter.forceFlush(),
    shutdown: () => exporter.shutdown(),
    // The reader aggregates as the exporter it is given selects.
    ...(exporter.selectAggregationTemporality && {
      selectAggregationTemporality:
        exporter.selectAggregationTemporality.bind(exporter),
    }),
    ...(exporter.selectAggregation && {
      selectAggregation: exporter.selectAggregation.bind(exporter),
    }),
    forget: () => {
      sent = undefined;
    },
  };
}

/**
 * Starts the SDK for `exports`, with `attributes` as the resource beneath
 * what the environment and the host and process detectors say, and with the
 * token `bearerTokenFile` holds, when given, as every export's bearer, read
 * now and as the SDK reconnects (bearerOf).
 */
export function startSdk(
  exports: readonly SignalExport[],
  attributes: Record<string, string>,
  bearerTokenFile?: string,
): Sdk {
  // The agents the SDK makes cannot be told to end their connections: bayma
  // makes each exporter's itself, as the SDK would.
  const agents = exportAgents();
  const bearer =
    bearerTokenFile === undefined ? undefined : bearerOf(bearerTokenFile);
  const exporterOptions = (signal: SignalExport["signal"]) => ({
    ...(bearer === undefined ? {} : { headers: bearer.headers }),
    httpAgentOptions: agents.of(signal),
  });
  const resource = defaultResource()
    .merge(resourceFromAttributes(attributes))
    .merge(
      detectResources({
        detectors: [hostDetector, processDetector, envDetector],
      }),
    );
  const json = (signal: SignalExport["signal"]) =>
    exports.find((exported) => exported.signal === signal)?.protocol ===
    "http/json";
  const exported = new Set(exports.map(({ signal }) => signal));
  const stops: (() => Promise<void>)[] = [];
  const flushes: (() => Promise<void>)[] = [];
  let metricsExporter: ChangesExporter | undefined;

  context.setGlobalContextManager(
    new AsyncLocalStorageContextManager().enable(),
  );
  propagation.setGlobalPropagator(
    new CompositePropagator({
      propagators: [
        new W3CTraceContextPropagator(),
        new W3CBaggagePropagator(),
      ],
    }),
  );
  if (exported.has("traces")) {
    const tracerProvider = new BasicTracerProvider({
      resource,
      spanProcessors: [
        new BatchSpanProcessor(
          json("traces")
            ? new JsonTraceExporter(exporterOptions("traces"))
            : new ProtobufTraceExporter(exporterOptions("traces")),
        ),
      ],
    });
    trace.setGlobalTracerProvider(tracerProvider);
    stops.push(() => tracerProvider.shutdown());
    flushes.push(() => tracerProvider.forceFlush());
  }
  if (exported.has("metrics")) {
    const exportIntervalMillis =
      getNumberFromEnv("OTEL_METRIC_EXPORT_INTERVAL") ?? 60_000;
    metricsExporter = changesOnly(
      json("metrics")
        ? new JsonMetricExporter(exporterOptions("metrics"))
        : new ProtobufMetricExporter(exporterOptions("metrics")),
      exportIntervalMillis,
    );
    const meterProvider = new MeterProvider({
      resource,
      readers: [
        new PeriodicExportingMetricReader({
          exporter: metricsExporter,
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
    metrics.setGlobalMeterProvider(meterProvider);
    stops.push(() => meterProvider.shutdown());
    flushes.push(() => meterProvider.forceFlush());
  }
  if (exported.has("logs")) {
    const loggerProvider = new LoggerProvider({
      resource,
      processors: [
        new BatchLogRecordProcessor({
          exporter: json("logs")
            ? new JsonLogExporter(exporterOptions("logs"))
            : new ProtobufLogExporter(exporterOptions("logs")),
        }),
      ],
    });
    logs.setGlobalLoggerProvider(loggerProvider);
    stops.push(() => loggerProvider.shutdown());
    flushes.push(() => loggerProvider.forceFlush());
  }
  return {
    shutdown: async () => {
      await Promise.all(stops.map((stop) => stop()));
    },
    reconnect: () => {
      agents.end();
      bearer?.reread();
      // A restored sandbox may export for another host, which has been sent
      // nothing yet.
      metricsExporter?.forget();
    },
    disconnect: () => agents.end(),
    flush: async () => {
      await Promise.all(flushes.map((flush) => flush()));
    },
  };
}
