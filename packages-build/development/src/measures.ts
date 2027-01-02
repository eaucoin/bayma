/** What is measured of development. */
import { Effect, Metric } from "effect";

import { ATTRIBUTE } from "./names.ts";

/** Seconds, from a quick tool's run to an hour-long build. */
const RUN_SECONDS = [
  0.01, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 120, 300, 600, 1800, 3600,
];
/** Seconds, from a unit test's milliseconds to a slow integration test. */
const TEST_SECONDS = [
  0.001, 0.005, 0.01, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 120,
];
/** Bytes, from a kilobyte to ten gigabytes. */
const BYTES = [1e3, 1e4, 1e5, 1e6, 1e7, 1e8, 1e9, 1e10];

const seconds = (
  name: string,
  description: string,
  boundaries: ReadonlyArray<number> = RUN_SECONDS,
) =>
  Metric.histogram(name, {
    description,
    boundaries,
    attributes: { unit: "s" },
  });

const commandDuration = seconds(
  "bayma.dev.command.duration",
  "How long a development command took.",
);
const processDuration = seconds(
  "bayma.dev.process.duration",
  "How long a process development tooling ran took.",
);
const provisionLookups = Metric.counter("bayma.dev.provision.lookups", {
  description:
    "Provisioned directories looked up, by whether they were reused.",
  incremental: true,
});
const downloadSize = Metric.histogram("bayma.dev.download.size", {
  description: "The size of a pinned download.",
  boundaries: BYTES,
  attributes: { unit: "By" },
});
const downloadDuration = seconds(
  "bayma.dev.download.duration",
  "How long a pinned download took, verification included.",
);
const artifactSize = Metric.gauge("bayma.dev.artifact.size", {
  description: "The size of something a development command produced.",
  attributes: { unit: "By" },
});
const testCases = Metric.counter("bayma.dev.test.cases", {
  description: "Tests run, by outcome.",
  incremental: true,
});
const testDuration = seconds(
  "bayma.dev.test.duration",
  "How long a test that ran took.",
  TEST_SECONDS,
);

/** A development command took `took` seconds, and failed of `failedOf`, if it did. */
export const commandTook = (
  command: string,
  took: number,
  failedOf: string | undefined,
): Effect.Effect<void> =>
  Metric.update(
    Metric.withAttributes(commandDuration, {
      [ATTRIBUTE.command]: command,
      ...(failedOf !== undefined && { [ATTRIBUTE.errorType]: failedOf }),
    }),
    took,
  );

/** A program a development command ran took `took` seconds to end with `code`. */
export const processTook = (
  executable: string,
  took: number,
  code: number,
): Effect.Effect<void> =>
  Metric.update(
    Metric.withAttributes(processDuration, {
      [ATTRIBUTE.processExecutableName]: executable,
      [ATTRIBUTE.processExitCode]: String(code),
    }),
    took,
  );

/** A provisioned directory was looked up, and could be used again or not. */
export const provisionLookedUp = (
  directory: string,
  cached: boolean,
): Effect.Effect<void> =>
  Metric.update(
    Metric.withAttributes(provisionLookups, {
      [ATTRIBUTE.provisionDirectory]: directory,
      [ATTRIBUTE.provisionCached]: String(cached),
    }),
    1,
  );

/** A pinned download was had, from its source or from where an earlier one was kept. */
export const downloaded = (
  label: string,
  {
    bytes,
    took,
    cached,
  }: {
    readonly bytes: number;
    readonly took: number;
    readonly cached: boolean;
  },
): Effect.Effect<void> => {
  const labels = {
    [ATTRIBUTE.downloadLabel]: label,
    [ATTRIBUTE.downloadCached]: String(cached),
  };
  return Effect.andThen(
    Metric.update(Metric.withAttributes(downloadSize, labels), bytes),
    Metric.update(Metric.withAttributes(downloadDuration, labels), took),
  );
};

/** A development command produced `artifact`, of so many bytes. */
export const produced = (
  artifact: string,
  bytes: number,
): Effect.Effect<void> =>
  Metric.update(
    Metric.withAttributes(artifactSize, { [ATTRIBUTE.artifact]: artifact }),
    bytes,
  );

/** A test of `suite` came to `status`, and took `took` seconds, where it ran. */
export const testEnded = (
  runner: string,
  suite: string,
  status: string,
  took: number | undefined,
): Effect.Effect<void> => {
  const labels = {
    [ATTRIBUTE.testRunner]: runner,
    [ATTRIBUTE.testSuiteName]: suite,
    [ATTRIBUTE.testCaseResultStatus]: status,
  };
  const counted = Metric.update(Metric.withAttributes(testCases, labels), 1);
  return took === undefined
    ? counted
    : Effect.andThen(
        counted,
        Metric.update(Metric.withAttributes(testDuration, labels), took),
      );
};
