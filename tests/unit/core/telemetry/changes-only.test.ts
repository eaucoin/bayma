import { expect, live, promised } from "@bayma/testing";
import { ValueType, type HrTime } from "@opentelemetry/api";
import { ExportResultCode, type ExportResult } from "@opentelemetry/core";
import { resourceFromAttributes } from "@opentelemetry/resources";
import {
  AggregationTemporality,
  DataPointType,
  type MetricData,
  type PushMetricExporter,
  type ResourceMetrics,
} from "@opentelemetry/sdk-metrics";
import {
  changesOnly,
  UNCHANGED_METRICS_RESENT_MS,
} from "../../../../packages/core/src/telemetry/sdk.ts";

// The metrics exporter a server exports through sends an export only where a
// reading has changed since it last sent one, but always one that carries
// deltas, the next after one that failed or after a restore, and one at
// least every UNCHANGED_METRICS_RESENT_MS.

const INTERVAL_MS = 60_000;

/** An exporter that keeps what it is sent, answering each with `result`. */
function fakeExporter(): PushMetricExporter & {
  sent: ResourceMetrics[];
  result: ExportResult["code"];
} {
  const fake = {
    sent: [] as ResourceMetrics[],
    result: ExportResultCode.SUCCESS as ExportResult["code"],
    export: (
      metrics: ResourceMetrics,
      done: (result: ExportResult) => void,
    ) => {
      fake.sent.push(metrics);
      done({ code: fake.result });
    },
    forceFlush: async () => {},
    shutdown: async () => {},
  };
  return fake;
}

/** A reading of `value` by a metric of `kind`, read at `second`. */
function reading(
  kind: "cumulative sum" | "delta sum" | "delta histogram" | "gauge",
  value: number,
  second = 0,
): ResourceMetrics {
  const times: { startTime: HrTime; endTime: HrTime } = {
    startTime: [0, 0],
    endTime: [second, 0],
  };
  const descriptor = {
    name: "bayma.test",
    description: "",
    unit: "",
    valueType: ValueType.DOUBLE,
  };
  const temporality = kind.startsWith("delta")
    ? AggregationTemporality.DELTA
    : AggregationTemporality.CUMULATIVE;
  const metric: MetricData =
    kind === "delta histogram"
      ? {
          descriptor,
          aggregationTemporality: temporality,
          dataPointType: DataPointType.HISTOGRAM,
          dataPoints: [
            {
              ...times,
              attributes: { outcome: "ok" },
              value: {
                buckets: { boundaries: [10], counts: [value, 0] },
                sum: value,
                count: value,
                min: 1,
                max: 1,
              },
            },
          ],
        }
      : kind === "gauge"
        ? {
            descriptor,
            aggregationTemporality: temporality,
            dataPointType: DataPointType.GAUGE,
            dataPoints: [{ ...times, attributes: { outcome: "ok" }, value }],
          }
        : {
            descriptor,
            aggregationTemporality: temporality,
            dataPointType: DataPointType.SUM,
            isMonotonic: true,
            dataPoints: [{ ...times, attributes: { outcome: "ok" }, value }],
          };
  return {
    resource: resourceFromAttributes({}),
    scopeMetrics: [{ scope: { name: "bayma" }, metrics: [metric] }],
  };
}

/** Exports `metrics` through `exporter`, returning what it answered. */
function exportThrough(
  exporter: PushMetricExporter,
  metrics: ResourceMetrics,
): ExportResult["code"] {
  let answered: ExportResult["code"] | undefined;
  exporter.export(metrics, ({ code }) => {
    answered = code;
  });
  if (answered === undefined) throw new Error("the export was not answered");
  return answered;
}

live(
  "an export that reads as the last sent is not sent, however later it is read; one that differs is",
  promised(() => {
    for (const kind of ["cumulative sum", "gauge"] as const) {
      const fake = fakeExporter();
      const exporter = changesOnly(fake, INTERVAL_MS, () => 0);
      expect(exportThrough(exporter, reading(kind, 1, 0))).toBe(
        ExportResultCode.SUCCESS,
      );
      expect(exportThrough(exporter, reading(kind, 1, 60))).toBe(
        ExportResultCode.SUCCESS,
      );
      expect(fake.sent.length).toBe(1);
      exportThrough(exporter, reading(kind, 2, 120));
      expect(fake.sent.length).toBe(2);
    }
  }),
);

live(
  "an export of delta sums or histograms is sent however much it reads as the last",
  promised(() => {
    for (const kind of ["delta sum", "delta histogram"] as const) {
      const fake = fakeExporter();
      const exporter = changesOnly(fake, INTERVAL_MS, () => 0);
      exportThrough(exporter, reading(kind, 1, 0));
      exportThrough(exporter, reading(kind, 1, 60));
      expect(fake.sent.length).toBe(2);
    }
  }),
);

live(
  "after an export that failed, or as the exporter forgets, the next is sent, changed or not",
  promised(() => {
    const fake = fakeExporter();
    const exporter = changesOnly(fake, INTERVAL_MS, () => 0);
    fake.result = ExportResultCode.FAILED;
    expect(exportThrough(exporter, reading("gauge", 1))).toBe(
      ExportResultCode.FAILED,
    );
    fake.result = ExportResultCode.SUCCESS;
    exportThrough(exporter, reading("gauge", 1));
    expect(fake.sent.length).toBe(2);
    exportThrough(exporter, reading("gauge", 1));
    expect(fake.sent.length).toBe(2);
    exporter.forget();
    exportThrough(exporter, reading("gauge", 1));
    expect(fake.sent.length).toBe(3);
  }),
);

live(
  "an export is sent, changed or not, where the next would come more than UNCHANGED_METRICS_RESENT_MS after the last sent",
  promised(() => {
    const fake = fakeExporter();
    let now = 0;
    const exporter = changesOnly(fake, INTERVAL_MS, () => now);
    const sentAt: number[] = [];
    for (; now <= 3 * UNCHANGED_METRICS_RESENT_MS; now += INTERVAL_MS) {
      const before = fake.sent.length;
      exportThrough(exporter, reading("gauge", 1));
      if (fake.sent.length > before) sentAt.push(now);
    }
    expect(sentAt).toEqual([
      0,
      UNCHANGED_METRICS_RESENT_MS,
      2 * UNCHANGED_METRICS_RESENT_MS,
      3 * UNCHANGED_METRICS_RESENT_MS,
    ]);
    // Read a moment late, where the next export would come past the bound,
    // this one is sent.
    const late = fakeExporter();
    now = 0;
    const lateExporter = changesOnly(late, INTERVAL_MS, () => now);
    exportThrough(lateExporter, reading("gauge", 1));
    now = UNCHANGED_METRICS_RESENT_MS - INTERVAL_MS + 1;
    exportThrough(lateExporter, reading("gauge", 1));
    expect(late.sent.length).toBe(2);
  }),
);
