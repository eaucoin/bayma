/** What metrics read, as it is sent. */
import { Predicate } from "effect";
import { type OtlpMetrics } from "effect/observability";

type OtlpMetric = OtlpMetrics.OtlpMetric;

// OTLP's AggregationTemporality.
const DELTA = 1;

type NumberPoint = NonNullable<OtlpMetric["sum"]>["dataPoints"][number];
type HistogramPoint = NonNullable<
  OtlpMetric["histogram"]
>["dataPoints"][number];
type Attributes = NumberPoint["attributes"];

/** What each series had counted, as it was last sent. */
export type Counted = ReadonlyMap<string, NumberPoint | HistogramPoint>;

const ofUnit = ({ key }: Attributes[number]): boolean => key === "unit";

const unlabelled = <P extends { readonly attributes?: Attributes }>(
  point: P,
): P => ({
  ...point,
  attributes: (point.attributes ?? []).filter((each) => !ofUnit(each)),
});

/** `metric`, whose unit Effect takes from an attribute of its name, without that attribute. */
export const withoutUnitLabel = (metric: OtlpMetric): OtlpMetric => {
  const { sum, gauge, histogram } = metric;
  if (sum !== undefined) {
    return {
      ...metric,
      sum: { ...sum, dataPoints: sum.dataPoints.map(unlabelled) },
    };
  }
  if (histogram !== undefined) {
    return {
      ...metric,
      histogram: {
        ...histogram,
        dataPoints: histogram.dataPoints.map(unlabelled),
      },
    };
  }
  return gauge === undefined
    ? metric
    : { ...metric, gauge: { dataPoints: gauge.dataPoints.map(unlabelled) } };
};

const seriesOf = (
  name: string,
  { attributes }: { readonly attributes?: Attributes },
): string => JSON.stringify([name, attributes]);

/** What each series of `metrics` has counted. */
export const countedBy = (metrics: ReadonlyArray<OtlpMetric>): Counted =>
  new Map(
    metrics.flatMap(({ name, sum, histogram }) =>
      [...(sum?.dataPoints ?? []), ...(histogram?.dataPoints ?? [])].map(
        (point) => [seriesOf(name, point), point] as const,
      ),
    ),
  );

const numberOf = ({ asDouble, asInt }: NumberPoint): number =>
  asDouble ?? Number(asInt ?? 0);

const isHistogram = (
  point: NumberPoint | HistogramPoint | undefined,
): point is HistogramPoint => Predicate.hasProperty(point, "bucketCounts");

/** What a histogram took since `before`, whose least and most no longer say. */
const histogramSince = (
  { min: _min, max: _max, ...point }: HistogramPoint,
  before: HistogramPoint,
): HistogramPoint => ({
  ...point,
  startTimeUnixNano: before.timeUnixNano ?? 0,
  count: (point.count ?? 0) - (before.count ?? 0),
  sum: (point.sum ?? 0) - (before.sum ?? 0),
  bucketCounts: (point.bucketCounts ?? []).map(
    (count, index) => count - (before.bucketCounts?.[index] ?? 0),
  ),
});

const numberSince = (
  { asInt: _asInt, ...point }: NumberPoint,
  now: number,
  before: NumberPoint,
): NumberPoint => ({
  ...point,
  startTimeUnixNano: before.timeUnixNano ?? 0,
  asDouble: now - numberOf(before),
});

/** `metrics`, their counts as what came since `before`: none of a series nothing came of. */
export const since = (
  metrics: ReadonlyArray<OtlpMetric>,
  before: Counted,
): ReadonlyArray<OtlpMetric> =>
  metrics.map((metric) => {
    const { name, sum, histogram } = metric;
    if (sum !== undefined) {
      const dataPoints = sum.dataPoints
        .map((point) => {
          const last = before.get(seriesOf(name, point));
          return last === undefined || isHistogram(last)
            ? point
            : numberSince(point, numberOf(point), last);
        })
        .filter((point) => numberOf(point) !== 0);
      return {
        ...metric,
        sum: { ...sum, dataPoints, aggregationTemporality: DELTA },
      };
    }
    if (histogram !== undefined) {
      const dataPoints = histogram.dataPoints
        .map((point) => {
          const last = before.get(seriesOf(name, point));
          return isHistogram(last) ? histogramSince(point, last) : point;
        })
        .filter(({ count }) => count !== 0);
      return {
        ...metric,
        histogram: { ...histogram, dataPoints, aggregationTemporality: DELTA },
      };
    }
    return metric;
  });

/** Whether `metrics` carry what came since they were last sent, which is news however alike. */
export const areNews = (metrics: ReadonlyArray<OtlpMetric>): boolean =>
  metrics.some(({ sum, histogram }) =>
    [sum, histogram].some(
      (each) =>
        each?.aggregationTemporality === DELTA && each.dataPoints.length > 0,
    ),
  );

/** What `metrics` read, and not when. */
export const readingsOf = (metrics: ReadonlyArray<OtlpMetric>): string =>
  JSON.stringify(metrics, (key, value: unknown) =>
    key === "timeUnixNano" || key === "startTimeUnixNano" ? undefined : value,
  );
