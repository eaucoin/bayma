/** What a bayma tells an OpenTelemetry collector, as the names it uses: of spans, metrics and logs. */
import { Effect, Ref, Schema } from "effect";
import { HttpServerRequest, HttpServerResponse } from "effect/http";

type Json = Schema.Json;

const Attributes = Schema.optionalKey(
  Schema.Array(Schema.Struct({ key: Schema.String })),
);
const Points = Schema.optionalKey(
  Schema.Struct({
    dataPoints: Schema.optionalKey(
      Schema.Array(
        Schema.Struct({
          attributes: Attributes,
          explicitBounds: Schema.optionalKey(Schema.Array(Schema.Number)),
        }),
      ),
    ),
  }),
);
const Resource = Schema.optionalKey(Schema.Struct({ attributes: Attributes }));
const many = <S extends Schema.Top>(each: S) =>
  Schema.optionalKey(Schema.Array(each));

/** As much of an export, in OTLP's JSON, as names are read from. */
const Export = Schema.Struct({
  resourceSpans: many(
    Schema.Struct({
      resource: Resource,
      scopeSpans: many(
        Schema.Struct({
          spans: many(
            Schema.Struct({
              name: Schema.String,
              kind: Schema.optionalKey(Schema.Number),
              attributes: Attributes,
              events: many(Schema.Struct({ name: Schema.String })),
            }),
          ),
        }),
      ),
    }),
  ),
  resourceMetrics: many(
    Schema.Struct({
      resource: Resource,
      scopeMetrics: many(
        Schema.Struct({
          metrics: many(
            Schema.Struct({
              name: Schema.String,
              unit: Schema.optionalKey(Schema.String),
              gauge: Points,
              sum: Points,
              histogram: Points,
            }),
          ),
        }),
      ),
    }),
  ),
  resourceLogs: many(
    Schema.Struct({
      resource: Resource,
      scopeLogs: many(
        Schema.Struct({
          logRecords: many(
            Schema.Struct({
              severityText: Schema.optionalKey(Schema.String),
              body: Schema.optionalKey(
                Schema.Struct({
                  stringValue: Schema.optionalKey(Schema.String),
                }),
              ),
              attributes: Attributes,
            }),
          ),
        }),
      ),
    }),
  ),
});
type Export = typeof Export.Type;

/** A name a bayma uses, and the facts of it that hold wherever it uses it. */
interface Named {
  readonly name: string;
  readonly facts: Readonly<Record<string, Json>>;
  readonly attributes: ReadonlyArray<string>;
}

/** What is logged or not as one run's races and process numbers fall out. */
const UNSTEADY =
  /toolbelt|ahead of the PID counter|says nothing of its memory/u;

/** A log's text, without whose it is or where in bayma's code it came from. */
const wording = (text: string): string =>
  text
    .replaceAll(/\b(?<kind>sess|exec)_[0-9a-f]{32}/gu, "<$<kind>>")
    .replaceAll(/\bpid \d+/gu, "pid <pid>")
    .replaceAll(/\n +at .*/gu, "");

const keys = (
  attributes: ReadonlyArray<{ readonly key: string }> | undefined,
): ReadonlyArray<string> =>
  (attributes ?? [])
    .map(({ key }) => key)
    // Known only where whoever runs bayma has a name on its machine.
    .filter((key) => key !== "process.owner");

const spansOf = (sent: Export): ReadonlyArray<Named> =>
  (sent.resourceSpans ?? [])
    .flatMap(({ scopeSpans }) => scopeSpans ?? [])
    .flatMap(({ spans }) => spans ?? [])
    .map(({ name, kind, attributes }) => ({
      name,
      facts: { kind: kind ?? 0 },
      attributes: keys(attributes),
    }));
const metricsOf = (sent: Export): ReadonlyArray<Named> =>
  (sent.resourceMetrics ?? [])
    .flatMap(({ scopeMetrics }) => scopeMetrics ?? [])
    .flatMap(({ metrics }) => metrics ?? [])
    .map(({ name, unit, gauge, sum, histogram }) => {
      const points = (gauge ?? sum ?? histogram)?.dataPoints ?? [];
      const counted = sum === undefined ? "histogram" : "sum";
      return {
        name,
        facts: {
          unit: unit ?? "",
          kind: gauge === undefined ? counted : "gauge",
          bounds: points[0]?.explicitBounds ?? null,
        },
        attributes: points.flatMap((point) => keys(point.attributes)),
      };
    });
const logsOf = (sent: Export): ReadonlyArray<Named> =>
  (sent.resourceLogs ?? [])
    .flatMap(({ scopeLogs }) => scopeLogs ?? [])
    .flatMap(({ logRecords }) => logRecords ?? [])
    .map(({ severityText, body, attributes }) => ({
      name: wording(body?.stringValue ?? ""),
      facts: { severity: severityText ?? "" },
      attributes: keys(attributes),
    }));
const resourcesOf = (sent: Export): ReadonlyArray<string> =>
  [
    ...(sent.resourceSpans ?? []),
    ...(sent.resourceMetrics ?? []),
    ...(sent.resourceLogs ?? []),
  ].flatMap(({ resource }) => keys(resource?.attributes));

const sorted = (names: ReadonlyArray<string>): ReadonlyArray<string> =>
  [...new Set(names)].toSorted();

/** Each name once, with every attribute any use of it had. */
const gathered = (all: ReadonlyArray<Named>): Readonly<Record<string, Json>> =>
  Object.fromEntries(
    sorted(all.map(({ name }) => name)).map((name) => {
      const uses = all.filter((each) => each.name === name);
      return [
        name,
        {
          ...uses[0]?.facts,
          attributes: sorted(uses.flatMap(({ attributes }) => attributes)),
        },
      ];
    }),
  );

/** The names in `sent`, whatever came when. */
export const namesIn = (sent: ReadonlyArray<Export>): Json => ({
  resource: sorted(sent.flatMap(resourcesOf)),
  spans: gathered(sent.flatMap(spansOf)),
  metrics: gathered(sent.flatMap(metricsOf)),
  logs: gathered(
    sent.flatMap(logsOf).filter(({ name }) => !UNSTEADY.test(name)),
  ),
});

/** A collector, and what has been sent to it. */
export const collector = Effect.gen(function* () {
  const sent = yield* Ref.make<ReadonlyArray<Export>>([]);
  return {
    sent: Ref.get(sent),
    answer: Effect.gen(function* () {
      const received = yield* HttpServerRequest.schemaBodyJson(Export);
      yield* Ref.update(sent, (all) => [...all, received]);
      return yield* HttpServerResponse.json({});
    }),
  };
});
