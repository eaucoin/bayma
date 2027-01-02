/** A test runner's run, and what each of its tests came to. */
import { logEvent } from "@bayma/telemetry";
import { Effect, FileSystem, Path } from "effect";

import { testsIn, type TestResult } from "./junit.ts";
import { testEnded } from "./measures.ts";
import { ATTRIBUTE } from "./names.ts";
import { Recorded, run, type RunOptions, type Words } from "./run.ts";

/** A test runner, and how it is asked for a JUnit report at a path. */
export interface Runner {
  readonly name: string;
  readonly reportTo: (path: string) => ReadonlyArray<string>;
}

export const BUN_TEST: Runner = {
  name: "bun",
  reportTo: (path) => ["--reporter=junit", `--reporter-outfile=${path}`],
};
export const PYTEST: Runner = {
  name: "pytest",
  reportTo: (path) => ["--junitxml", path],
};

/** Records what a test of `runner`'s came to: counted, timed, and a log record of it. */
const record = (
  runner: string,
  { suite, name, status, seconds, file, line, failure }: TestResult,
) => {
  const why = failure?.message === undefined ? "" : `: ${failure.message}`;
  return Effect.andThen(
    testEnded(
      runner,
      suite,
      status,
      status === "skipped" ? undefined : seconds,
    ),
    logEvent(
      status === "fail" ? "Error" : "Info",
      `${status} ${suite} > ${name}${why}`,
      {
        [ATTRIBUTE.testRunner]: runner,
        [ATTRIBUTE.testSuiteName]: suite,
        [ATTRIBUTE.testCaseResultStatus]: status,
        [ATTRIBUTE.testCaseName]: name,
        ...(file !== undefined && { [ATTRIBUTE.codeFilePath]: file }),
        ...(line !== undefined && { [ATTRIBUTE.codeLineNumber]: line }),
        ...(failure?.type !== undefined && {
          [ATTRIBUTE.errorType]: failure.type,
        }),
      },
    ),
  );
};

/**
 * Runs `command`, which is `runner`'s, to its end. Where telemetry is exported it writes a report
 * too, and what each test came to is recorded, failures included, before this returns.
 */
export const runTests = Effect.fnUntraced(function* (
  runner: Runner,
  command: Words,
  options: RunOptions,
) {
  if (!(yield* Recorded)) {
    return yield* run(command, options);
  }
  return yield* Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({
      prefix: "bayma-junit-",
    });
    const report = path.join(directory, "report.xml");
    const ran = yield* run([...command, ...runner.reportTo(report)], options);
    if (yield* fs.exists(report)) {
      const tests = yield* Effect.flatMap(fs.readFileString(report), testsIn);
      yield* Effect.forEach(tests, (test) => record(runner.name, test), {
        discard: true,
      });
    }
    return ran;
  }).pipe(
    Effect.scoped,
    Effect.withSpan(`test ${runner.name}`, {
      attributes: { [ATTRIBUTE.testRunner]: runner.name },
    }),
  );
});
