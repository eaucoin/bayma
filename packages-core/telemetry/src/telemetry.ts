/** What exports what is recorded, while it is running. */
import { type NoToken } from "@bayma/core/token-file";
import { BAYMA_VERSION } from "@bayma/core/version";
import {
  Clock,
  Context,
  Duration,
  Effect,
  type FileSystem,
  Layer,
  Logger,
  Option,
  type PlatformError,
  References,
  Ref,
  type Scope,
  Semaphore,
  Tracer,
} from "effect";
import { Headers, type HttpBody, HttpTraceContext } from "effect/http";
import {
  OtlpLogger,
  OtlpMetrics,
  OtlpResource,
  OtlpSerialization,
  OtlpTracer,
} from "effect/observability";

import { makeBatches } from "./batches.ts";
import { type Attributes, processAttributes } from "./host.ts";
import {
  areNews,
  countedBy,
  readingsOf,
  since,
  withoutUnitLabel,
} from "./metrics.ts";
import { EVENT, STATUS, STATUS_MESSAGE } from "./record.ts";
import {
  type Bearer,
  type Diagnose,
  diagnoseFrom,
  makeBearer,
  makeSender,
  noBearer,
  say,
  type Sender,
} from "./sender.ts";
import {
  type Destination,
  type Environment,
  type Protocol,
  type Settings,
  settingsOf,
} from "./settings.ts";

/** How long stopping may take to export what is left before giving up. */
export const STOPS_WITHIN = Duration.seconds(30);

/**
 * The longest a server goes without sending its metrics, changed or not, so that a backend that
 * counts a series stale after some minutes without a sample, or alerts on its absence, sees none go
 * missing.
 */
export const UNCHANGED_RESENT_AFTER = Duration.minutes(5);

/** What a gauge reads: a value for each set of labels. */
export type Readings = ReadonlyArray<{
  readonly labels: Readonly<Record<string, string>>;
  readonly value: number;
}>;

export class Telemetry extends Context.Service<
  Telemetry,
  {
    /** Exports what is held, for `within` at most: as what holds it is about to end. */
    readonly flush: (within: Duration.Duration) => Effect.Effect<void>;
    /**
     * Ends the connections kept, as a save that ends the sandbox does once it has exported what it
     * held: a sandbox restored from it could not use them, and would only find them dead, as the
     * first thing its server does.
     */
    readonly disconnect: Effect.Effect<void>;
    /**
     * Ends the connections kept, which a restored sandbox's network no longer carries: what was
     * being exported over one goes over another. Reads the bearer token again, for the restored
     * sandbox's host, and has that host sent the next metrics, changed or not.
     */
    readonly reconnect: Effect.Effect<void>;
    /** Has `read` say what the gauge `name` reads, whenever metrics are read. */
    readonly observe: (
      name: string,
      is: { readonly unit: string; readonly description: string },
      read: Effect.Effect<Readings>,
    ) => Effect.Effect<void, never, Scope.Scope>;
  }
>()("@bayma/telemetry/Telemetry") {}

type KeyValue = OtlpResource.KeyValue;

const without = (
  attributes: ReadonlyArray<KeyValue>,
  ...keys: ReadonlyArray<string>
): Array<KeyValue> => attributes.filter(({ key }) => !keys.includes(key));

const textOf = (
  attributes: ReadonlyArray<KeyValue>,
  key: string,
): string | undefined =>
  attributes.find((each) => each.key === key)?.value.stringValue ?? undefined;

// OTLP's StatusCode.
const ERROR = 2;

/** A span as it is exported: one that failed is of its failure's type. */
const spanOf = (span: OtlpTracer.OtlpSpan): OtlpTracer.OtlpSpan => {
  const exception = span.events.find(({ name }) => name === "exception");
  const failedOf =
    exception === undefined ||
    textOf(span.attributes, "error.type") !== undefined
      ? undefined
      : textOf(exception.attributes, "exception.type");
  const attributes = without(
    span.attributes,
    "effect.fiber.interrupted",
    STATUS,
    STATUS_MESSAGE,
  );
  return {
    ...span,
    attributes:
      failedOf === undefined
        ? attributes
        : [
            ...attributes,
            { key: "error.type", value: { stringValue: failedOf } },
          ],
    status:
      textOf(span.attributes, STATUS) === "ERROR"
        ? {
            code: ERROR,
            message: textOf(span.attributes, STATUS_MESSAGE) ?? "",
          }
        : span.status,
  };
};

/**
 * A log record as it is exported. Its event's name is a field of its own, which Effect writes in
 * OTLP's JSON alone: in protobuf, it is an attribute.
 */
const recordOf =
  (protocol: Protocol) =>
  (record: OtlpLogger.LogRecord): OtlpLogger.LogRecord => {
    const eventName = textOf(record.attributes, EVENT);
    const exported = {
      ...record,
      severityText: (record.severityText ?? "").toUpperCase(),
      attributes: without(record.attributes, "effect.fiberId"),
    };
    if (protocol !== "http/json" || eventName === undefined) {
      return exported;
    }
    const named: OtlpLogger.LogRecord & { readonly eventName: string } = {
      ...exported,
      attributes: without(exported.attributes, EVENT),
      eventName,
    };
    return named;
  };

const serializationOf = (
  protocol: Protocol,
): Effect.Effect<OtlpSerialization.OtlpSerialization["Service"]> =>
  OtlpSerialization.OtlpSerialization.pipe(
    Effect.provide(
      protocol === "http/json"
        ? OtlpSerialization.layerJson
        : OtlpSerialization.layerProtobuf,
    ),
  );

/** A signal being exported. */
interface Exported {
  readonly flush: Effect.Effect<void>;
  readonly disconnect: Effect.Effect<void>;
  /** Has the next export sent whatever it says, as to a host sent nothing yet. */
  readonly forget: Effect.Effect<void>;
}

/** A gauge that is observed. */
interface Observed {
  readonly name: string;
  readonly unit: string;
  readonly description: string;
  readonly read: Effect.Effect<Readings>;
}

const gaugeOf = (
  { name, unit, description, read }: Observed,
  at: bigint,
): Effect.Effect<OtlpMetrics.OtlpMetric> =>
  Effect.map(read, (readings) => ({
    name,
    unit,
    description,
    gauge: {
      dataPoints: readings.map(({ labels, value }) => ({
        attributes: OtlpResource.entriesToAttributes(Object.entries(labels)),
        timeUnixNano: String(at),
        asDouble: value,
      })),
    },
  }));

/**
 * Metrics, read every interval and sent only where they differ from those last sent, so that a
 * server with nothing to tell, as one in an idle sandbox, sends nothing every interval, each export
 * dirtying memory the sandbox's next save writes.
 */
const exportMetrics = (
  { interval, deltas }: Option.Option.Value<Settings["metrics"]>,
  observed: ReadonlySet<Observed>,
  sender: Sender,
  bodyOf: (metrics: ReadonlyArray<OtlpMetrics.OtlpMetric>) => HttpBody.HttpBody,
): Effect.Effect<Exported, never, Scope.Scope> =>
  Effect.gen(function* () {
    const startTime = yield* Clock.currentTimeNanos;
    const sent = yield* Ref.make(
      Option.none<{ readonly readings: string; readonly at: number }>(),
    );
    const counted = yield* Ref.make(countedBy([]));
    const reading = yield* Semaphore.make(1);

    const read = Effect.gen(function* () {
      const now = yield* Clock.currentTimeNanos;
      const recorded = yield* OtlpMetrics.snapshot({ startTime });
      const gauges = yield* Effect.forEach(observed, (each) =>
        gaugeOf(each, now),
      );
      return [...recorded.map(withoutUnitLabel), ...gauges];
    });
    const exportChanged = Effect.gen(function* () {
      const all = yield* read;
      const metrics = deltas ? since(all, yield* Ref.get(counted)) : all;
      const readings = readingsOf(metrics);
      const at = yield* Clock.currentTimeMillis;
      const isKnown = Option.exists(
        yield* Ref.get(sent),
        (last) =>
          last.readings === readings &&
          at + Duration.toMillis(interval) - last.at <=
            Duration.toMillis(UNCHANGED_RESENT_AFTER),
      );
      if (isKnown && !areNews(metrics)) {
        return;
      }
      yield* Ref.set(sent, Option.none());
      if (yield* sender.send(bodyOf(metrics))) {
        yield* Ref.set(sent, Option.some({ readings, at }));
        yield* Ref.set(counted, countedBy(all));
      }
    }).pipe(Semaphore.withPermit(reading));

    yield* Effect.sleep(interval).pipe(
      Effect.andThen(exportChanged),
      Effect.forever,
      Effect.forkScoped,
    );
    return {
      flush: exportChanged,
      disconnect: sender.disconnect,
      forget: Ref.set(sent, Option.none()),
    };
  });

/** What records, as its signals say. */
interface Scoped {
  readonly name: string;
  readonly version: string;
}

/** What every signal's exporter is made of. */
interface Exporting {
  readonly scope: Scoped;
  readonly settings: Settings;
  readonly resource: OtlpResource.Resource;
  readonly senderOf: (
    signal: string,
    destination: Destination,
  ) => Effect.Effect<Sender, never, FileSystem.FileSystem | Scope.Scope>;
}

/** What records spans, which continue the trace of what started the process. */
const exportTraces = ({
  scope,
  settings,
  resource,
  senderOf,
}: Exporting): Effect.Effect<
  readonly [Context.Context<never>, ReadonlyArray<Exported>],
  never,
  FileSystem.FileSystem | Scope.Scope
> =>
  Option.match(settings.traces, {
    onNone: () =>
      Effect.succeed([
        Context.make(References.TracerEnabled, false),
        [],
      ] as const),
    onSome: (to) =>
      Effect.gen(function* () {
        const sender = yield* senderOf("traces", to);
        const { traces } = yield* serializationOf(to.protocol);
        const { add, flush } = yield* makeBatches<OtlpTracer.OtlpSpan>(
          to,
          (spans) =>
            sender.send(
              traces({
                resourceSpans: [
                  {
                    resource,
                    scopeSpans: [{ scope, spans: [...spans] }],
                  },
                ],
              }),
            ),
        );
        const tracer = OtlpTracer.makeWith({
          sampler: to.sampling,
          onEnd: (span) => {
            add(spanOf(span));
          },
        });
        const parent = settings.traceparent.pipe(
          Option.flatMap((traceparent) =>
            HttpTraceContext.w3c(Headers.fromInput({ traceparent })),
          ),
        );
        const context = Context.make(Tracer.Tracer, tracer);
        return [
          Option.match(parent, {
            onNone: (): Context.Context<never> => context,
            onSome: (span) => Context.add(context, Tracer.ParentSpan, span),
          }),
          [{ flush, disconnect: sender.disconnect, forget: Effect.void }],
        ] as const;
      }),
  });

/** What records logs: nowhere, where they are not exported, as stdout may be a client's. */
const exportLogs = ({
  scope,
  settings,
  resource,
  senderOf,
}: Exporting): Effect.Effect<
  readonly [Context.Context<never>, ReadonlyArray<Exported>],
  never,
  FileSystem.FileSystem | Scope.Scope
> =>
  Option.match(settings.logs, {
    onNone: () =>
      Effect.succeed([
        Context.make(Logger.CurrentLoggers, new Set()),
        [],
      ] as const),
    onSome: (to) =>
      Effect.gen(function* () {
        const sender = yield* senderOf("logs", to);
        const { logs } = yield* serializationOf(to.protocol);
        const { add, flush } = yield* makeBatches<OtlpLogger.LogRecord>(
          to,
          (logRecords) =>
            sender.send(
              logs({
                resourceLogs: [
                  {
                    resource,
                    scopeLogs: [{ scope, logRecords: [...logRecords] }],
                  },
                ],
              }),
            ),
        );
        const logger = OtlpLogger.format({ excludeLogSpans: true }).pipe(
          Logger.map(recordOf(to.protocol)),
          Logger.map(add),
        );
        return [
          Context.make(Logger.CurrentLoggers, new Set([logger])),
          [{ flush, disconnect: sender.disconnect, forget: Effect.void }],
        ] as const;
      }),
  });

export interface TelemetryOptions {
  /** The environment the process was started with. */
  readonly environment: Environment;
  /** What the process is, beneath what it is found to be and what the environment says it is. */
  readonly attributes: Attributes;
  /** The file whose token every export carries as its bearer. */
  readonly bearerTokenFile: Option.Option<string>;
  /** What records, where it is not bayma itself. */
  readonly scope?: string;
}

const bearerOf = (
  settings: Settings,
  file: Option.Option<string>,
): Effect.Effect<
  Bearer,
  NoToken | PlatformError.PlatformError,
  FileSystem.FileSystem
> => {
  const exportsAny =
    Option.isSome(settings.traces) ||
    Option.isSome(settings.metrics) ||
    Option.isSome(settings.logs);
  return Option.match(
    Option.filter(file, () => exportsAny),
    { onNone: () => Effect.succeed(noBearer), onSome: makeBearer },
  );
};

/** `work` on every signal, for `within` at most: telemetry fails nothing of what it is of. */
const withinTime = (
  work: Effect.Effect<unknown>,
  within: Duration.Duration,
  diagnose: Diagnose,
): Effect.Effect<void> =>
  Effect.timeoutOrElse(Effect.asVoid(work), {
    duration: within,
    orElse: () =>
      diagnose(
        "WARN",
        `not everything was exported within ${Duration.format(within)}`,
      ),
  });

/**
 * Exports what the environment says, while it is there, and what is left as it goes: the spans,
 * metrics and logs of what it is provided to. A signal that is configured and cannot be exported is
 * named on stderr.
 */
export const layer = ({
  environment,
  attributes,
  bearerTokenFile,
  scope: recorder = "bayma",
}: TelemetryOptions): Layer.Layer<
  Telemetry,
  NoToken | PlatformError.PlatformError,
  FileSystem.FileSystem
> =>
  Layer.effectContext(
    Effect.gen(function* () {
      const settings = settingsOf(environment);
      yield* Effect.forEach(settings.refusals, say);
      const diagnose = diagnoseFrom(settings.diagnostics);
      const bearer = yield* bearerOf(settings, bearerTokenFile);
      const exporting: Exporting = {
        scope: { name: recorder, version: BAYMA_VERSION },
        settings,
        resource: OtlpResource.make({
          attributes: {
            ...attributes,
            ...(yield* processAttributes),
            ...settings.attributes,
          },
        }),
        senderOf: (signal, destination) =>
          makeSender(signal, destination, bearer, diagnose),
      };
      const { scope, resource, senderOf } = exporting;

      const [tracing, traces] = yield* exportTraces(exporting);
      const [logging, logs] = yield* exportLogs(exporting);
      const observed = new Set<Observed>();
      const metrics = yield* Option.match(settings.metrics, {
        onNone: () => Effect.succeed([]),
        onSome: (to) =>
          Effect.gen(function* () {
            const serialization = yield* serializationOf(to.protocol);
            const sender = yield* senderOf("metrics", to);
            return [
              yield* exportMetrics(to, observed, sender, (read) =>
                serialization.metrics({
                  resourceMetrics: [
                    {
                      resource,
                      scopeMetrics: [{ scope, metrics: [...read] }],
                    },
                  ],
                }),
              ),
            ];
          }),
      });
      const exported = [...traces, ...logs, ...metrics];
      const flush = Effect.forEach(exported, (each) => each.flush, {
        concurrency: "unbounded",
        discard: true,
      });
      yield* Effect.addFinalizer(() =>
        withinTime(flush, STOPS_WITHIN, diagnose),
      );

      const telemetry = Telemetry.of({
        flush: (within) => withinTime(flush, within, diagnose),
        disconnect: Effect.forEach(exported, (each) => each.disconnect, {
          discard: true,
        }),
        reconnect: Effect.forEach(
          exported,
          (each) => Effect.andThen(each.disconnect, each.forget),
          { discard: true },
        ).pipe(Effect.andThen(bearer.reread)),
        observe: (name, is, read) =>
          Effect.asVoid(
            Effect.acquireRelease(
              Effect.sync(() => {
                const gauge = { name, ...is, read };
                observed.add(gauge);
                return gauge;
              }),
              (gauge) => Effect.sync(() => observed.delete(gauge)),
            ),
          ),
      });
      return Context.make(Telemetry, telemetry).pipe(
        Context.merge(tracing),
        Context.merge(logging),
      );
    }),
  );
