/** What a collector is sent of what bayma records, and what is done where it cannot be. */
import { Operator } from "@bayma/core/operator";
import { BAYMA_VERSION } from "@bayma/core/version";
import { expect, live, test } from "@bayma/testing";
import { type FakeCollector, fakeCollector } from "@bayma/telemetry/testing";
import {
  Duration,
  Effect,
  Fiber,
  FileSystem,
  Layer,
  Metric,
  Option,
  Path,
  Schema,
  type Scope,
} from "effect";
import { TestClock, TestConsole } from "effect/testing";

import {
  type Environment,
  layer,
  layerOperator,
  logEvent,
  report,
  settingsOf,
  STATUS,
  STATUS_MESSAGE,
  Telemetry,
} from "../src/index.ts";

/** The environment that exports to `collector`, in JSON. */
const exporting = ({ url }: FakeCollector): Environment => ({
  OTEL_EXPORTER_OTLP_ENDPOINT: url,
  OTEL_EXPORTER_OTLP_PROTOCOL: "http/json",
});

/** `work`, exported as `environment` says: all of it once this ends. */
const exported = <A, E, R>(
  work: Effect.Effect<A, E, R>,
  environment: Environment,
  bearerTokenFile: Option.Option<string> = Option.none(),
) =>
  work.pipe(
    Effect.provide(
      layerOperator.pipe(
        Layer.provideMerge(
          layer({
            environment,
            attributes: { "service.name": "bayma", "service.instance.id": "1" },
            bearerTokenFile,
          }),
        ),
      ),
    ),
  );

/** A live test whose clock is turned by hand, and whose console is read. */
const turned = <E>(
  name: string,
  body: Effect.Effect<void, E, Scope.Scope | FileSystem.FileSystem | Path.Path>,
): void => {
  live(
    name,
    Effect.provide(body, [TestClock.layer(), TestConsole.layer], {
      local: true,
    }),
  );
};

class Broken extends Schema.TaggedError<Broken>()("Broken", {
  message: Schema.String,
}) {}

const TRACE = "0af7651916cd43dd8448eb211c80319c";
const SPAN = "b7ad6b7169203331";

live(
  "spans are exported in the trace of what started the process, each as it ended",
  Effect.gen(function* () {
    const collector = yield* fakeCollector;
    yield* Effect.void.pipe(
      Effect.withSpan("inner", { attributes: { "bayma.count": 2 } }),
      Effect.andThen(
        Effect.ignore(
          Effect.withSpan(new Broken({ message: "no luck" }), "broken"),
        ),
      ),
      Effect.andThen(
        Effect.withSpan(Effect.void, "refused", {
          kind: "server",
          root: true,
          attributes: { [STATUS]: "ERROR", [STATUS_MESSAGE]: "not today" },
        }),
      ),
      Effect.withSpan("outer"),
      (work) =>
        exported(work, {
          ...exporting(collector),
          OTEL_RESOURCE_ATTRIBUTES: "deployment=a%20test",
          TRACEPARENT: `00-${TRACE}-${SPAN}-01`,
        }),
    );
    expect(collector.sent("/v1/traces")).toMatchObject([
      {
        resourceSpans: [
          {
            resource: {
              attributes: {
                "service.name": "bayma",
                "service.instance.id": "1",
                "process.runtime.name": "nodejs",
                deployment: "a test",
              },
            },
            scopeSpans: [
              {
                scope: { name: "bayma", version: BAYMA_VERSION },
                spans: [
                  {
                    name: "inner",
                    traceId: TRACE,
                    kind: 1,
                    attributes: { "bayma.count": 2 },
                    status: { code: 0 },
                    events: [],
                  },
                  {
                    name: "broken",
                    traceId: TRACE,
                    attributes: { "error.type": "Broken" },
                    status: { code: 2, message: "no luck" },
                    events: [
                      {
                        name: "exception",
                        attributes: {
                          "exception.type": "Broken",
                          "exception.message": "no luck",
                        },
                      },
                    ],
                  },
                  {
                    name: "refused",
                    kind: 2,
                    attributes: {},
                    status: { code: 2, message: "not today" },
                    events: [],
                  },
                  { name: "outer", traceId: TRACE, parentSpanId: SPAN },
                ],
              },
            ],
          },
        ],
      },
    ]);
  }),
);

turned(
  "what the operator is told is told on stderr, and is a log record",
  Effect.gen(function* () {
    const collector = yield* fakeCollector;
    yield* exported(
      Effect.gen(function* () {
        yield* (yield* Operator).tell("a runtime is stuck", {
          "bayma.pid": "7",
        });
        yield* report("it is gone", {}, "Error");
        yield* logEvent("Info", "a session started", { n: 1 }, "bayma.started");
      }),
      exporting(collector),
    );
    expect(yield* TestConsole.errorLines).toEqual([
      "a runtime is stuck",
      "it is gone",
    ]);
    expect(yield* TestConsole.logLines).toEqual([]);
    expect(collector.sent("/v1/logs")).toMatchObject([
      {
        resourceLogs: [
          {
            scopeLogs: [
              {
                logRecords: [
                  {
                    severityText: "WARN",
                    severityNumber: 13,
                    body: { stringValue: "a runtime is stuck" },
                    attributes: { "bayma.pid": "7" },
                  },
                  { severityText: "ERROR", attributes: {} },
                  {
                    severityText: "INFO",
                    eventName: "bayma.started",
                    attributes: { n: 1 },
                  },
                ],
              },
            ],
          },
        ],
      },
    ]);
  }),
);

live(
  "each signal goes as its own variables say, in protobuf unless they say JSON",
  Effect.gen(function* () {
    const collector = yield* fakeCollector;
    yield* exported(Effect.withSpan(Effect.log("hello"), "said".repeat(300)), {
      OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: `${collector.url}/spans`,
      OTEL_EXPORTER_OTLP_COMPRESSION: "gzip",
      OTEL_EXPORTER_OTLP_HEADERS: "x-team=a%2Cb,x-key=1",
    });
    expect(collector.received).toMatchObject([
      {
        path: "/spans",
        headers: {
          "content-type": "application/x-protobuf",
          "content-encoding": "gzip",
          "x-team": "a,b",
          "x-key": "1",
        },
      },
    ]);
    const [{ body } = { body: new Uint8Array() }] = collector.received;
    expect(
      new TextDecoder().decode(Bun.gunzipSync(new Uint8Array(body))),
    ).toContain("said");
  }),
);

const whereOf = (
  signal: Option.Option<{ readonly url: string; readonly protocol: string }>,
): string =>
  Option.match(signal, {
    onNone: () => "-",
    onSome: ({ url, protocol }) => `${url} ${protocol}`,
  });

/** Where each signal is exported, `-` where it is not, and why one that cannot be is not. */
const exportsOf = (environment: Environment) => {
  const { traces, metrics, logs, refusals } = settingsOf(environment);
  return [whereOf(traces), whereOf(metrics), whereOf(logs), ...refusals];
};

test(
  "only what has somewhere to go is exported, and what cannot be says why",
  Effect.sync(() => {
    const everywhere = ["traces", "metrics", "logs"].map(
      (signal) => `http://here:1/v1/${signal} http/protobuf`,
    );
    const OTEL_EXPORTER_OTLP_ENDPOINT = "http://here:1/";
    expect(
      [
        {},
        { OTEL_EXPORTER_OTLP_ENDPOINT: " " },
        { OTEL_EXPORTER_OTLP_ENDPOINT },
        { OTEL_EXPORTER_OTLP_ENDPOINT, OTEL_SDK_DISABLED: "TRUE" },
        { OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: "http://here:1/l" },
        { OTEL_TRACES_EXPORTER: "otlp" },
        {
          OTEL_EXPORTER_OTLP_ENDPOINT,
          OTEL_TRACES_EXPORTER: "none",
          OTEL_METRICS_EXPORTER: "console",
          OTEL_EXPORTER_OTLP_LOGS_PROTOCOL: "grpc",
        },
      ].map(exportsOf),
    ).toEqual([
      ["-", "-", "-"],
      ["-", "-", "-"],
      everywhere,
      ["-", "-", "-"],
      ["-", "-", "http://here:1/l http/protobuf"],
      ["http://localhost:4318/v1/traces http/protobuf", "-", "-"],
      [
        "-",
        "-",
        "-",
        "metrics: bayma has no console exporter",
        "logs: bayma exports over http/protobuf or http/json, not grpc",
      ],
    ]);
  }),
);

const batching = (environment: Environment) =>
  settingsOf({ OTEL_TRACES_EXPORTER: "otlp", ...environment }).traces.pipe(
    Option.map(({ interval, size, held, sampling, timeout }) => [
      Duration.toMillis(interval),
      size,
      held,
      Duration.toMillis(timeout),
      sampling,
    ]),
    Option.getOrNull,
  );

test(
  "how often and how much is sent is as the variables say, and as usual where they say nonsense",
  Effect.sync(() => {
    const usual = [5000, 512, 2048, 10_000, { ratio: 1, parentBased: true }];
    expect(batching({})).toEqual(usual);
    expect(
      batching({
        OTEL_BSP_SCHEDULE_DELAY: "soon",
        OTEL_BSP_MAX_QUEUE_SIZE: "-1",
        OTEL_TRACES_SAMPLER: "sometimes",
      }),
    ).toEqual(usual);
    expect(
      batching({
        OTEL_BSP_SCHEDULE_DELAY: "100",
        OTEL_BSP_MAX_QUEUE_SIZE: "8",
        OTEL_EXPORTER_OTLP_TIMEOUT: "30000",
        OTEL_TRACES_SAMPLER: "traceidratio",
        OTEL_TRACES_SAMPLER_ARG: "0.25",
      }),
    ).toEqual([100, 8, 8, 30_000, { ratio: 0.25, parentBased: false }]);
  }),
);

const served = Metric.counter("served", {
  description: "What was served.",
  incremental: true,
});
const took = Metric.histogram("took", {
  boundaries: [1, 10],
  attributes: { unit: "s" },
});

/** The metrics a collector was sent last. */
const lastMetrics = (collector: FakeCollector) =>
  collector.sent("/v1/metrics").at(-1);
const metricsAre = (...metrics: ReadonlyArray<unknown>) => ({
  resourceMetrics: [{ scopeMetrics: [{ scope: { name: "bayma" }, metrics }] }],
});

turned(
  "metrics are sent as a reading changes, again until they are taken, and every five minutes at least",
  Effect.gen(function* () {
    const collector = yield* fakeCollector;
    yield* exported(
      Effect.gen(function* () {
        const telemetry = yield* Telemetry;
        const flush = telemetry.flush(Duration.minutes(1));
        yield* telemetry.observe(
          "open",
          { unit: "{thing}", description: "What is open." },
          Effect.succeed([{ labels: { of: "us" }, value: 3 }]),
        );
        yield* Metric.update(served, 2);
        yield* Metric.update(took, 4);
        yield* flush;
        expect(lastMetrics(collector)).toMatchObject(
          metricsAre(
            {
              name: "served",
              description: "What was served.",
              unit: "",
              sum: {
                isMonotonic: true,
                aggregationTemporality: 2,
                dataPoints: [{ asDouble: 2, attributes: {} }],
              },
            },
            {
              name: "took",
              unit: "s",
              histogram: {
                dataPoints: [
                  {
                    attributes: {},
                    count: 1,
                    sum: 4,
                    bucketCounts: [0, 1, 0],
                    explicitBounds: [1, 10],
                  },
                ],
              },
            },
            {
              name: "open",
              unit: "{thing}",
              gauge: {
                dataPoints: [{ asDouble: 3, attributes: { of: "us" } }],
              },
            },
          ),
        );
        yield* flush;
        expect(collector.received.length).toBe(1);

        // Refused, what changed is sent again until it is taken.
        collector.answerWith(400);
        yield* Metric.update(served, 1);
        yield* flush;
        yield* flush;
        collector.answerWith(200);
        yield* flush;
        yield* flush;
        expect(collector.received.length).toBe(4);

        // Restored, its host has been sent nothing yet.
        yield* telemetry.reconnect;
        yield* flush;
        yield* flush;
        expect(collector.received.length).toBe(5);

        // Each minute, they are read: five minutes on, they are sent unchanged.
        yield* Effect.forEach([1, 2, 3, 4], () =>
          Effect.andThen(TestClock.adjust("1 minute"), flush),
        );
        expect(collector.received.length).toBe(5);
        yield* TestClock.adjust("1 minute");
        yield* flush;
        expect(collector.received.length).toBe(6);
      }),
      exporting(collector),
    );
  }).pipe(
    Effect.provideServiceEffect(
      Metric.MetricRegistry,
      Effect.sync((): Metric.MetricRegistry => new Map()),
    ),
  ),
);

/** What came of both, in deltas. */
const cameOf = (count: number, seconds: number) =>
  metricsAre(
    {
      histogram: {
        aggregationTemporality: 1,
        dataPoints: [{ count: 1, sum: seconds }],
      },
    },
    { sum: { aggregationTemporality: 1, dataPoints: [{ asDouble: count }] } },
  );

turned(
  "deltas are what came since they were last taken, and always news",
  Effect.gen(function* () {
    const collector = yield* fakeCollector;
    yield* exported(
      Effect.gen(function* () {
        const telemetry = yield* Telemetry;
        const flush = telemetry.flush(Duration.minutes(1));
        const served2 = Effect.andThen(Metric.update(served, 2), flush);
        yield* Metric.update(took, 4);
        yield* served2;
        expect(lastMetrics(collector)).toMatchObject(cameOf(2, 4));
        yield* Metric.update(took, 7);
        yield* served2;
        expect(lastMetrics(collector)).toMatchObject(cameOf(2, 7));
        expect(collector.received.length).toBe(2);
        // Not taken, they are of the next.
        collector.answerWith(400);
        yield* Metric.update(took, 1);
        yield* served2;
        collector.answerWith(200);
        yield* served2;
        expect(lastMetrics(collector)).toMatchObject(cameOf(4, 1));
      }),
      {
        ...exporting(collector),
        OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE: "delta",
      },
    );
  }).pipe(
    Effect.provideServiceEffect(
      Metric.MetricRegistry,
      Effect.sync((): Metric.MetricRegistry => new Map()),
    ),
  ),
);

const spans = (count: number) =>
  Effect.forEach(Array.from({ length: count }), () =>
    Effect.withSpan(Effect.void, "one"),
  );

turned(
  "spans are sent once the first has waited, or as many as an export carries have ended",
  Effect.gen(function* () {
    const collector = yield* fakeCollector;
    /** Waits for the collector to have been sent `count` exports. */
    const sent = (count: number): Effect.Effect<void> =>
      Effect.suspend(() =>
        collector.received.length >= count
          ? Effect.void
          : Effect.andThen(
              Effect.promise(() => Bun.sleep(1)),
              sent(count),
            ),
      );
    yield* exported(
      Effect.gen(function* () {
        yield* spans(1);
        yield* TestClock.adjust("4999 millis");
        yield* Effect.promise(() => Bun.sleep(5));
        expect(collector.received.length).toBe(0);
        yield* TestClock.adjust("1 millis");
        yield* sent(1);
        yield* spans(3);
        yield* sent(2);
      }),
      {
        ...exporting(collector),
        OTEL_METRICS_EXPORTER: "none",
        OTEL_BSP_MAX_EXPORT_BATCH_SIZE: "3",
      },
    );
    expect(collector.received.length).toBe(2);
  }),
);

turned(
  "the bearer's token is read as it starts and again only as it reconnects, and told of once where it cannot be",
  Effect.gen(function* () {
    const files = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const collector = yield* fakeCollector;
    const directory = yield* files.makeTempDirectoryScoped();
    const file = path.join(directory, "token");
    const environment = {
      ...exporting(collector),
      OTEL_EXPORTER_OTLP_HEADERS: "authorization=Bearer%20other",
    };
    yield* files.writeFileString(file, " \n");
    expect(
      (yield* Effect.flip(
        exported(Effect.void, environment, Option.some(file)),
      )).message,
    ).toBe(
      "the telemetry bearer token must be non-empty, with no surrounding whitespace",
    );
    yield* files.writeFileString(file, "first\n");
    const bearers = yield* exported(
      Effect.gen(function* () {
        const { flush, reconnect } = yield* Telemetry;
        const bearer = Effect.gen(function* () {
          const from = collector.received.length;
          yield* Effect.withSpan(Effect.void, "asked");
          yield* flush(Duration.minutes(1));
          return collector.received
            .slice(from)
            .flatMap(({ path: at, headers }) =>
              at === "/v1/traces" ? [headers["authorization"]] : [],
            );
        });
        const first = yield* bearer;
        yield* files.writeFileString(file, "second\n");
        const unread = yield* bearer;
        yield* reconnect;
        const second = yield* bearer;
        yield* files.remove(file);
        yield* reconnect;
        yield* reconnect;
        return [first, unread, second, yield* bearer];
      }),
      environment,
      Option.some(file),
    );
    expect(bearers).toEqual([
      ["Bearer first"],
      ["Bearer first"],
      ["Bearer second"],
      [],
    ]);
    expect(yield* TestConsole.errorLines).toEqual([
      expect.stringContaining("bayma: telemetry: not exported: "),
    ]);
  }),
);

turned(
  "an export is tried again where it may yet be taken, and given up on in time, which fails nothing",
  Effect.gen(function* () {
    const collector = yield* fakeCollector;
    yield* exported(
      Effect.gen(function* () {
        const { flush } = yield* Telemetry;
        yield* Effect.withSpan(Effect.void, "one");
        collector.answerWith(503, { "retry-after": "2" });
        const flushing = yield* Effect.forkChild(flush(Duration.minutes(1)));
        const tried = (count: number): Effect.Effect<void> =>
          Effect.suspend(() =>
            collector.received.length >= count
              ? Effect.void
              : Effect.andThen(
                  Effect.promise(() => Bun.sleep(1)),
                  tried(count),
                ),
          );
        yield* tried(1);
        yield* Effect.promise(() => Bun.sleep(5));
        collector.answerWith(200);
        yield* TestClock.adjust("2 seconds");
        yield* Fiber.await(flushing);
        expect(collector.received.length).toBe(2);

        collector.hang();
        yield* Effect.withSpan(Effect.void, "two");
        const hanging = yield* Effect.forkChild(flush(Duration.minutes(1)));
        yield* tried(3);
        yield* TestClock.adjust("10 seconds");
        yield* Fiber.await(hanging);
      }),
      {
        ...exporting(collector),
        OTEL_METRICS_EXPORTER: "none",
        OTEL_LOG_LEVEL: "error",
      },
    );
    expect(yield* TestConsole.errorLines).toEqual([
      "bayma: telemetry: traces not exported: no answer within 10s",
    ]);
  }),
);
