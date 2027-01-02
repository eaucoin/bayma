/** What a development command exports of itself, and what it does where it exports nothing. */
import { BAYMA_VERSION } from "@bayma/core/version";
import { type Environment } from "@bayma/telemetry";
import { type FakeCollector, fakeCollector } from "@bayma/telemetry/testing";
import { expect, live, slow, test } from "@bayma/testing";
import { Effect, FileSystem, Metric, Path, Schema } from "effect";

import {
  answerOf,
  asCommand,
  BUN_TEST,
  developmentTelemetry,
  piped,
  produced,
  run,
  runTests,
  runToSuccess,
  shownOf,
  testsIn,
} from "../src/index.ts";

const Attributes = Schema.Record(Schema.String, Schema.Json);
const Span = Schema.Struct({
  name: Schema.String,
  traceId: Schema.String,
  spanId: Schema.String,
  parentSpanId: Schema.optionalKey(Schema.String),
  attributes: Attributes,
  status: Schema.Struct({
    code: Schema.Number,
    message: Schema.optionalKey(Schema.String),
  }),
});
const Traces = Schema.Struct({
  resourceSpans: Schema.Array(
    Schema.Struct({
      resource: Schema.Struct({ attributes: Attributes }),
      scopeSpans: Schema.Array(
        Schema.Struct({
          scope: Schema.Struct({ name: Schema.String }),
          spans: Schema.Array(Span),
        }),
      ),
    }),
  ),
});
const Logs = Schema.Struct({
  resourceLogs: Schema.Array(
    Schema.Struct({
      scopeLogs: Schema.Array(
        Schema.Struct({
          logRecords: Schema.Array(
            Schema.Struct({
              severityNumber: Schema.Number,
              body: Schema.Struct({ stringValue: Schema.String }),
              attributes: Attributes,
              spanId: Schema.optionalKey(Schema.String),
            }),
          ),
        }),
      ),
    }),
  ),
});
const Points = Schema.Struct({
  dataPoints: Schema.Array(
    Schema.Struct({
      attributes: Attributes,
      explicitBounds: Schema.optionalKey(Schema.Array(Schema.Number)),
    }),
  ),
});
const Metrics = Schema.Struct({
  resourceMetrics: Schema.Array(
    Schema.Struct({
      scopeMetrics: Schema.Array(
        Schema.Struct({
          metrics: Schema.Array(
            Schema.Struct({
              name: Schema.String,
              unit: Schema.String,
              histogram: Schema.optionalKey(Points),
              sum: Schema.optionalKey(Points),
              gauge: Schema.optionalKey(Points),
            }),
          ),
        }),
      ),
    }),
  ),
});

const at = <S extends Schema.ConstraintDecoder<unknown>>(
  collector: FakeCollector,
  path: string,
  schema: S,
) =>
  Effect.forEach(collector.sent(path), (each) =>
    Schema.decodeUnknownEffect(schema)(each),
  );

/** All that was sent to `collector`, of each signal. */
const sentTo = (collector: FakeCollector) =>
  Effect.gen(function* () {
    const traces = (yield* at(collector, "/v1/traces", Traces)).flatMap(
      ({ resourceSpans }) => resourceSpans,
    );
    return {
      resource: traces[0]?.resource.attributes ?? {},
      scope: traces[0]?.scopeSpans[0]?.scope.name,
      spans: traces.flatMap(({ scopeSpans }) =>
        scopeSpans.flatMap(({ spans }) => spans),
      ),
      logs: (yield* at(collector, "/v1/logs", Logs)).flatMap(
        ({ resourceLogs }) =>
          resourceLogs.flatMap(({ scopeLogs }) =>
            scopeLogs.flatMap(({ logRecords }) => logRecords),
          ),
      ),
      metrics: (yield* at(collector, "/v1/metrics", Metrics)).flatMap(
        ({ resourceMetrics }) =>
          resourceMetrics.flatMap(({ scopeMetrics }) =>
            scopeMetrics.flatMap(({ metrics }) => metrics),
          ),
      ),
    };
  });

/** What `work` exports as the command `name`, however it ends. */
const exportedBy = <A, E, R>(
  name: string,
  work: Effect.Effect<A, E, R>,
  environment: Environment = {},
) =>
  Effect.gen(function* () {
    const collector = yield* fakeCollector;
    yield* asCommand(name)(work).pipe(
      Effect.exit,
      Effect.provide(
        developmentTelemetry({
          OTEL_EXPORTER_OTLP_ENDPOINT: collector.url,
          OTEL_EXPORTER_OTLP_PROTOCOL: "http/json",
          ...environment,
        }),
      ),
    );
    return yield* sentTo(collector);
  }).pipe(Effect.provideService(Metric.MetricRegistry, new Map()));

const TALKS = [
  'console.log("to stdout");',
  'console.error("\\u001b[31mto stderr\\u001b[0m");',
  'console.log("traceparent " + process.env.TRACEPARENT);',
].join(" ");

slow(
  "a command, the programs it runs and what they say are one trace",
  "programs are run",
  Effect.gen(function* () {
    const { resource, scope, spans, logs } = yield* exportedBy(
      "shipping",
      Effect.gen(function* () {
        yield* runToSuccess(["bun", "-e", TALKS]);
        yield* run(["bun", "-e", "process.exit(3)"]);
      }),
    );
    expect(resource).toMatchObject({
      "service.name": "bayma-development",
      "service.version": BAYMA_VERSION,
      "vcs.ref.head.revision": yield* answerOf(["git", "rev-parse", "HEAD"]),
    });
    expect(resource["service.instance.id"]).toMatch(/^[0-9a-f-]{36}$/u);
    expect(scope).toBe("bayma-development");
    const [talked, failed, root] = spans;
    expect(root).toMatchObject({
      name: "shipping",
      attributes: { "bayma.dev.command": "shipping" },
    });
    expect([talked, failed]).toMatchObject([
      {
        name: "bun",
        traceId: root?.traceId,
        parentSpanId: root?.spanId,
        status: { code: 0 },
        attributes: {
          "process.executable.name": "bun",
          "process.command_args": ["bun", "-e", TALKS],
          "process.exit.code": 0,
        },
      },
      {
        name: "bun",
        parentSpanId: root?.spanId,
        status: { code: 2, message: "exited with status 3" },
        attributes: { "process.exit.code": 3 },
      },
    ]);
    expect(
      logs
        .map(({ body, attributes, spanId }) => ({
          line: body.stringValue,
          of: attributes["log.iostream"],
          isTalked: spanId === talked?.spanId,
        }))
        .toSorted((one, other) => one.line.localeCompare(other.line)),
    ).toEqual([
      { line: "to stderr", of: "stderr", isTalked: true },
      { line: "to stdout", of: "stdout", isTalked: true },
      {
        line: `traceparent 00-${talked?.traceId}-${talked?.spanId}-01`,
        of: "stdout",
        isTalked: true,
      },
    ]);
  }),
);

slow(
  "a command that fails is a failed span, and an error log that says why",
  "programs are run",
  Effect.gen(function* () {
    const { spans, logs, metrics } = yield* exportedBy(
      "shipping",
      runToSuccess(["bun", "-e", "process.exit(4)"]),
      { TRACEPARENT: `00-${"ab".repeat(16)}-${"cd".repeat(8)}-01` },
    );
    expect(spans.find(({ name }) => name === "shipping")).toMatchObject({
      traceId: "ab".repeat(16),
      parentSpanId: "cd".repeat(8),
      status: { code: 2 },
      attributes: { "error.type": "CommandFailed" },
    });
    expect(logs).toMatchObject([
      {
        severityNumber: 17,
        body: {
          stringValue:
            "shipping failed: bun -e process.exit(4) failed with status 4",
        },
        attributes: { "error.type": "CommandFailed" },
      },
    ]);
    expect(
      metrics.find(({ name }) => name === "bayma.dev.command.duration")
        ?.histogram?.dataPoints[0]?.attributes,
    ).toEqual({
      "bayma.dev.command": "shipping",
      "error.type": "CommandFailed",
    });
  }),
);

slow(
  "each test a runner runs is a log record of its run, and counted and timed",
  "programs are run",
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fs.makeTempDirectoryScoped();
    yield* fs.writeFileString(
      path.join(cwd, "sample.test.ts"),
      [
        'import { expect, test } from "bun:test";',
        'test("passes", () => expect(1).toBe(1));',
        'test("fails", () => expect(1).toBe(2));',
        'test.skip("skipped", () => {});',
      ].join("\n"),
    );
    const { spans, logs, metrics } = yield* exportedBy(
      "testing",
      Effect.andThen(
        runTests(BUN_TEST, ["bun", "test"], { cwd }),
        produced("a program", 1234),
      ),
    );
    const suite = spans.find(({ name }) => name === "test bun");
    expect(
      logs.flatMap(({ attributes, severityNumber, spanId }) =>
        "test.case.name" in attributes
          ? [
              [
                attributes["test.case.name"],
                attributes["test.case.result.status"],
                severityNumber,
                spanId === suite?.spanId,
              ],
            ]
          : [],
      ),
    ).toEqual([
      ["passes", "pass", 9, true],
      ["fails", "fail", 17, true],
      ["skipped", "skipped", 9, true],
    ]);
    expect(
      metrics
        .map(({ name, unit, histogram, sum, gauge }) => [
          name,
          unit,
          (histogram ?? sum ?? gauge)?.dataPoints.length,
          // A duration in seconds has buckets for less than one.
          histogram?.dataPoints[0]?.explicitBounds?.filter((each) => each < 1)
            .length,
        ])
        .toSorted(([one = ""], [other = ""]) =>
          String(one).localeCompare(String(other)),
        ),
    ).toEqual([
      ["bayma.dev.artifact.size", "By", 1, undefined],
      ["bayma.dev.command.duration", "s", 1, 5],
      ["bayma.dev.process.duration", "s", 1, 5],
      ["bayma.dev.test.cases", "", 3, undefined],
      ["bayma.dev.test.duration", "s", 2, 7],
    ]);
  }),
);

live(
  "a program's end and what it said are returned, where nothing is recorded too",
  Effect.gen(function* () {
    expect(
      yield* run(["sh", "-c", "cat; echo no >&2; exit 2"], {
        input: "one\ntwo\n",
      }),
    ).toEqual({ code: 2, out: "one\ntwo", err: "no" });
    expect(
      yield* run(["sh", "-c", 'echo "$GIVEN$HOME" && pwd'], {
        cwd: "/",
        env: { GIVEN: "given", HOME: undefined },
      }),
    ).toMatchObject({ code: 0, out: "given\n/" });
    const failure = yield* Effect.flip(
      runToSuccess(["sh", "-c", "echo it broke; echo badly >&2; exit 7"]),
    );
    expect(failure.message).toBe(
      "sh -c echo it broke; echo badly >&2; exit 7 failed with status 7\nit broke\nbadly",
    );
  }),
);

live(
  "what one program says is piped to another, and where either fails both do",
  Effect.gen(function* () {
    expect(
      yield* answerOf(piped(["printf", "%s", "a  b"], ["tr", "a", "c"])),
    ).toBe("c  b");
    expect(yield* run(piped(["false"], ["cat"]))).toMatchObject({ code: 1 });
  }),
);

test(
  "a line is what a terminal shows of it",
  Effect.sync(() => {
    expect(
      [
        "\u001B[32mpassed\u001B[0m",
        "10%\r50%\r100%",
        "a windows line\r",
        "  \t",
      ].map(shownOf),
    ).toEqual(["passed", "100%", "a windows line", ""]);
  }),
);

test(
  "bun's report gives each test, within its describe blocks",
  Effect.gen(function* () {
    expect(
      yield* testsIn(`<?xml version="1.0" encoding="UTF-8"?>
<testsuites name="bun test" tests="4" failures="1" skipped="1">
  <testsuite name="sample.test.ts" file="sample.test.ts" tests="4">
    <testsuite name="group" file="sample.test.ts" line="2" tests="2">
      <testcase name="passes" classname="group" time="0.030645" file="sample.test.ts" line="2" />
      <testcase name="fails" classname="group" time="0.000662" file="sample.test.ts" line="3">
        <failure type="AssertionError" />
      </testcase>
    </testsuite>
    <testcase name="later" classname="" time="0" file="sample.test.ts" line="5">
      <skipped message="TODO" />
    </testcase>
    <testcase name="top" classname="" time="0.000038" file="sample.test.ts" line="6" />
  </testsuite>
</testsuites>`),
    ).toEqual([
      {
        suite: "sample.test.ts",
        name: "later",
        status: "skipped",
        seconds: 0,
        file: "sample.test.ts",
        line: 5,
      },
      {
        suite: "sample.test.ts",
        name: "top",
        status: "pass",
        seconds: 0.000038,
        file: "sample.test.ts",
        line: 6,
      },
      {
        suite: "sample.test.ts",
        name: "group > passes",
        status: "pass",
        seconds: 0.030645,
        file: "sample.test.ts",
        line: 2,
      },
      {
        suite: "sample.test.ts",
        name: "group > fails",
        status: "fail",
        seconds: 0.000662,
        file: "sample.test.ts",
        line: 3,
        failure: { type: "AssertionError" },
      },
    ]);
  }),
);

test(
  "pytest's report gives each test, by its class, with why it failed",
  Effect.gen(function* () {
    const tests = yield* testsIn(`<?xml version="1.0" encoding="utf-8"?>
<testsuites>
  <testsuite name="pytest" errors="1" failures="1" skipped="1" tests="4">
    <testcase classname="tests.test_things.ThingTest" name="test_works" time="0.001" />
    <testcase classname="tests.test_things.ThingTest" name="test_breaks" time="0.002">
      <failure message="AssertionError: 1 != 2">Traceback (most recent call last)</failure>
    </testcase>
    <testcase classname="tests.test_things" name="test_setup" time="0.003">
      <error message="failed on setup">Traceback</error>
    </testcase>
    <testcase classname="tests.test_things" name="test_later" time="0">
      <skipped type="pytest.skip" message="not yet">skipped</skipped>
    </testcase>
  </testsuite>
</testsuites>`);
    expect(
      tests.map(({ suite, name, status, failure }) => [
        suite,
        name,
        status,
        failure?.message,
      ]),
    ).toEqual([
      ["tests.test_things.ThingTest", "test_works", "pass", undefined],
      [
        "tests.test_things.ThingTest",
        "test_breaks",
        "fail",
        "AssertionError: 1 != 2",
      ],
      ["tests.test_things", "test_setup", "fail", "failed on setup"],
      ["tests.test_things", "test_later", "skipped", undefined],
    ]);
  }),
);
