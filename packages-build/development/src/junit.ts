/**
 * The tests in a JUnit XML report, the one format every test runner here writes: `bun test
 * --reporter=junit` and pytest's `--junitxml`. A report says what each test came to and how long it
 * took, but not when it began, so a test is recorded as a result and not as a span.
 */
import { Array as Arr, Effect, Schema } from "effect";

export interface TestResult {
  /** The file for bun, the test's class for pytest. */
  readonly suite: string;
  /** The test's name, within the describe blocks around it. */
  readonly name: string;
  readonly status: "pass" | "fail" | "skipped";
  readonly seconds: number;
  readonly file?: string;
  readonly line?: number;
  /** Of a failure: what failed, and the runner's message where it has one. */
  readonly failure?: { readonly type?: string; readonly message?: string };
}

/** What a report may hold one or many of, which reads as itself or as a list. */
const many = <S extends Schema.Top>(each: S) =>
  Schema.optionalKey(Schema.Union([Schema.Array(each), each]));
const text = Schema.optionalKey(Schema.String);

const Failure = Schema.Union([
  Schema.String,
  Schema.Struct({ "@type": text, "@message": text, "#text": text }),
]);
type Failure = typeof Failure.Type;

const TestCase = Schema.Struct({
  "@name": Schema.String,
  "@classname": text,
  "@file": text,
  "@line": text,
  "@time": text,
  failure: many(Failure),
  error: many(Failure),
  skipped: Schema.optionalKey(Schema.Unknown),
});
type TestCase = typeof TestCase.Type;

interface Suite {
  readonly "@name"?: string;
  readonly testcase?: TestCase | ReadonlyArray<TestCase>;
  readonly testsuite?: Suite | ReadonlyArray<Suite>;
}
const Suite = Schema.Struct({
  "@name": text,
  testcase: many(TestCase),
  testsuite: many(Schema.suspend((): Schema.Codec<Suite> => Suite)),
});

const Report = Schema.Union([
  Schema.Struct({ testsuites: Suite }),
  Schema.Struct({ testsuite: Suite }),
]);

const given = (value: string | undefined): string | undefined =>
  value === "" ? undefined : value;

const failureOf = (failure: Failure): NonNullable<TestResult["failure"]> => {
  if (typeof failure === "string") {
    const message = given(failure);
    return message === undefined ? {} : { message };
  }
  const type = given(failure["@type"]);
  const message = given(failure["@message"]) ?? given(failure["#text"]);
  return {
    ...(type !== undefined && { type }),
    ...(message !== undefined && { message }),
  };
};

/** What `test` came to, in the suites named `within`, the outermost first. */
const resultOf = (
  test: TestCase,
  within: ReadonlyArray<string>,
): TestResult => {
  const [failed] = Arr.ensure(test.failure ?? test.error ?? []);
  const file = given(test["@file"]);
  const line = Number(test["@line"]);
  const passedOrNot = test.skipped === undefined ? "pass" : "skipped";
  return {
    suite: file ?? given(test["@classname"]) ?? within[0] ?? "",
    name: [...within.slice(1), test["@name"]].join(" > "),
    status: failed === undefined ? passedOrNot : "fail",
    seconds: Number(test["@time"]) || 0,
    ...(file !== undefined && { file }),
    ...(Number.isInteger(line) && line > 0 && { line }),
    ...(failed !== undefined && { failure: failureOf(failed) }),
  };
};

const resultsIn = (
  suite: Suite,
  within: ReadonlyArray<string>,
): ReadonlyArray<TestResult> => [
  ...Arr.ensure(suite.testcase ?? []).map((test) => resultOf(test, within)),
  ...Arr.ensure(suite.testsuite ?? []).flatMap((each) =>
    resultsIn(each, [...within, each["@name"] ?? ""]),
  ),
];

/** What was read is no report. */
export class NoReport extends Schema.TaggedError<NoReport>()("NoReport", {
  cause: Schema.Defect(),
}) {
  override readonly message = "what was read is no JUnit report";
}

/** Every test in the report `xml`, a suite's own before those of the suites in it. */
export const testsIn = Effect.fnUntraced(function* (xml: string) {
  const read = yield* Effect.try({
    try: () => Bun.XML.parse(xml),
    catch: (cause) => new NoReport({ cause }),
  });
  const report = yield* Effect.mapError(
    Schema.decodeUnknownEffect(Report)(read),
    (cause) => new NoReport({ cause }),
  );
  return resultsIn("testsuites" in report ? report.testsuites : report, []);
});
