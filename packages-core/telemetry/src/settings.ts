/**
 * What the environment says of telemetry: the traces, metrics and logs of bayma itself, and, through
 * the tooling's own, of its development, exported with OpenTelemetry to whatever backend its
 * operator or developer chooses. It is configured only through OpenTelemetry's standard variables:
 * https://opentelemetry.io/docs/specs/otel/configuration/sdk-environment-variables/ and
 * https://opentelemetry.io/docs/specs/otel/protocol/exporter/
 *
 *   OTEL_EXPORTER_OTLP_ENDPOINT          where to send every signal over OTLP
 *   OTEL_EXPORTER_OTLP_TRACES_ENDPOINT   ...or each signal separately
 *   OTEL_EXPORTER_OTLP_METRICS_ENDPOINT
 *   OTEL_EXPORTER_OTLP_LOGS_ENDPOINT
 *   OTEL_EXPORTER_OTLP_PROTOCOL          http/protobuf, the default, or http/json, and the
 *                                        per-signal OTEL_EXPORTER_OTLP_*_PROTOCOL
 *   OTEL_EXPORTER_OTLP_HEADERS           authentication, and the per-signal
 *                                        OTEL_EXPORTER_OTLP_*_HEADERS
 *   OTEL_TRACES_EXPORTER                 each signal's exporter: otlp or none
 *   OTEL_METRICS_EXPORTER
 *   OTEL_LOGS_EXPORTER
 *   OTEL_SERVICE_NAME                    bayma, or bayma-development, unless set
 *   OTEL_RESOURCE_ATTRIBUTES             more attributes for every signal
 *   OTEL_METRIC_EXPORT_INTERVAL          how often metrics are read, in milliseconds
 *   OTEL_LOG_LEVEL                       the exporters' own diagnostics, on stderr
 *   OTEL_SDK_DISABLED=true               turns it all off
 *
 * All are as the specification describes, with four differences. Nothing is exported until a variable
 * names somewhere to export to, and each signal only when an endpoint or an exporter is set for it, or
 * for every signal. bayma exports over OTLP's HTTP protocols alone: a server over stdio owns stdout,
 * where a console exporter would write. A variable set to nothing counts as unset, as
 * otel.env.example's are, and as CI sets one whose secret is missing. And a server's metrics are read
 * every interval but sent only where a reading has changed since they were last sent, as an idle server
 * has nothing new to tell; deltas, the first export after a restore, and an export at least every five
 * minutes are always sent.
 */
import { Array as Arr, Duration, Option, Result } from "effect";

export const SIGNALS = ["traces", "metrics", "logs"] as const;
export type Signal = (typeof SIGNALS)[number];

export const PROTOCOLS = ["http/protobuf", "http/json"] as const;
export type Protocol = (typeof PROTOCOLS)[number];

export type Environment = Readonly<Record<string, string | undefined>>;

/** Where a signal goes, and how. */
export interface Destination {
  readonly url: string;
  readonly protocol: Protocol;
  readonly headers: Readonly<Record<string, string>>;
  readonly gzip: boolean;
  /** How long an export may take, its retries too. */
  readonly timeout: Duration.Duration;
  /** Files a connection over TLS is made with, each where it is named. */
  readonly tls: {
    readonly ca: Option.Option<string>;
    readonly cert: Option.Option<string>;
    readonly key: Option.Option<string>;
  };
}

/** How a signal's records are gathered: sent once the first has waited, or so many have come. */
export interface Batching {
  readonly interval: Duration.Duration;
  readonly size: number;
  /** As many as are held; what comes once they are is dropped. */
  readonly held: number;
}

export interface Sampling {
  /** The part of traces kept. */
  readonly ratio: number;
  /** Whether a span is kept where the one it is part of is. */
  readonly parentBased: boolean;
}

/** The levels the exporters' own troubles are told at, the worst first. */
export const DIAGNOSTICS = [
  "ERROR",
  "WARN",
  "INFO",
  "DEBUG",
  "VERBOSE",
] as const;
export type DiagnosticLevel = (typeof DIAGNOSTICS)[number];

/** What is exported, each signal where it is. */
export interface Settings {
  readonly traces: Option.Option<
    Destination & Batching & { readonly sampling: Sampling }
  >;
  readonly metrics: Option.Option<
    Destination & {
      readonly interval: Duration.Duration;
      /** Whether counts are told as what came since they last were. */
      readonly deltas: boolean;
    }
  >;
  readonly logs: Option.Option<Destination & Batching>;
  /** Why each signal that is configured and cannot be exported is not. */
  readonly refusals: ReadonlyArray<string>;
  /** The last of the levels told, where any is. */
  readonly diagnostics: Option.Option<DiagnosticLevel>;
  /** What the environment says the process is. */
  readonly attributes: Readonly<Record<string, string>>;
  /** The W3C trace context of what started the process. */
  readonly traceparent: Option.Option<string>;
}

/** What `environment` gives `name`, where it is not blank. */
const settingOf =
  (environment: Environment) =>
  (name: string): Option.Option<string> =>
    Option.filter(
      Option.fromUndefinedOr(environment[name]?.trim()),
      (value) => value !== "",
    );
type Setting = ReturnType<typeof settingOf>;

const decoded = (text: string): string =>
  Result.getOrElse(
    Result.try(() => decodeURIComponent(text)),
    () => text,
  );

/** A list of `name=value`, both percent-encoded: what is no such pair says nothing. */
const pairsOf = (list: string): Readonly<Record<string, string>> =>
  Object.fromEntries(
    list.split(",").flatMap((pair) => {
      const at = pair.indexOf("=");
      const name = decoded(pair.slice(0, Math.max(at, 0)).trim());
      return name === "" ? [] : [[name, decoded(pair.slice(at + 1).trim())]];
    }),
  );

/** Whether `signal` has somewhere to go. */
const isConfigured = (setting: Setting, signal: Signal): boolean => {
  const upper = signal.toUpperCase();
  return Option.match(setting(`OTEL_${upper}_EXPORTER`), {
    onSome: (exporter) => exporter !== "none",
    onNone: () =>
      Option.isSome(setting("OTEL_EXPORTER_OTLP_ENDPOINT")) ||
      Option.isSome(setting(`OTEL_EXPORTER_OTLP_${upper}_ENDPOINT`)),
  });
};

/** What a variable of `signal`'s exporter says, or else the one for every signal. */
const exporterSetting =
  (setting: Setting, signal: Signal) =>
  (name: string): Option.Option<string> =>
    Option.orElse(
      setting(`OTEL_EXPORTER_OTLP_${signal.toUpperCase()}_${name}`),
      () => setting(`OTEL_EXPORTER_OTLP_${name}`),
    );

/** The protocol `signal` goes over, or why it cannot be exported. */
const protocolOf = (
  setting: Setting,
  signal: Signal,
): Result.Result<Protocol, string> => {
  const exporter = Option.getOrElse(
    setting(`OTEL_${signal.toUpperCase()}_EXPORTER`),
    () => "otlp",
  );
  if (exporter !== "otlp") {
    return Result.fail(`${signal}: bayma has no ${exporter} exporter`);
  }
  const chosen = Option.getOrElse(
    exporterSetting(setting, signal)("PROTOCOL"),
    () => "http/protobuf",
  );
  return Result.fromOption(
    Arr.findFirst(PROTOCOLS, (each) => each === chosen),
    () =>
      `${signal}: bayma exports over ${PROTOCOLS.join(" or ")}, not ${chosen}`,
  );
};

/** A count a variable gives, where it gives one. */
const countOf = (given: Option.Option<string>, otherwise: number): number =>
  given.pipe(
    Option.map(Number),
    Option.filter((count) => Number.isFinite(count) && count > 0),
    Option.getOrElse(() => otherwise),
  );

/** Where `signal` goes: its own endpoint as it is, or its path under the one for every signal. */
const urlOf = (setting: Setting, signal: Signal): string => {
  const own = setting(
    `OTEL_EXPORTER_OTLP_${signal.toUpperCase()}_ENDPOINT`,
  ).pipe(Option.filter((url) => URL.canParse(url)));
  return Option.getOrElse(own, () => {
    const base = setting("OTEL_EXPORTER_OTLP_ENDPOINT").pipe(
      Option.filter((url) => URL.canParse(url)),
      Option.getOrElse(() => "http://localhost:4318"),
    );
    return `${base.replace(/\/+$/u, "")}/v1/${signal}`;
  });
};

const destinationOf = (
  setting: Setting,
  signal: Signal,
  protocol: Protocol,
): Destination => {
  const given = exporterSetting(setting, signal);
  const headersOf = (name: string) =>
    Option.match(setting(name), { onNone: () => ({}), onSome: pairsOf });
  return {
    url: urlOf(setting, signal),
    protocol,
    headers: {
      ...headersOf("OTEL_EXPORTER_OTLP_HEADERS"),
      ...headersOf(`OTEL_EXPORTER_OTLP_${signal.toUpperCase()}_HEADERS`),
    },
    gzip: Option.contains(given("COMPRESSION"), "gzip"),
    timeout: Duration.millis(countOf(given("TIMEOUT"), 10_000)),
    tls: {
      ca: given("CERTIFICATE"),
      cert: given("CLIENT_CERTIFICATE"),
      key: given("CLIENT_KEY"),
    },
  };
};

const batchingOf = (
  setting: Setting,
  prefix: string,
  interval: number,
): Batching => {
  const held = countOf(setting(`${prefix}_MAX_QUEUE_SIZE`), 2048);
  return {
    interval: Duration.millis(
      countOf(setting(`${prefix}_SCHEDULE_DELAY`), interval),
    ),
    size: Math.min(
      countOf(setting(`${prefix}_MAX_EXPORT_BATCH_SIZE`), 512),
      held,
    ),
    held,
  };
};

const samplingOf = (setting: Setting): Sampling => {
  const named = Option.getOrElse(
    setting("OTEL_TRACES_SAMPLER"),
    () => "parentbased_always_on",
  );
  const parentBased = named.startsWith("parentbased_");
  switch (named.replace("parentbased_", "")) {
    case "always_off": {
      return { ratio: 0, parentBased };
    }
    case "traceidratio": {
      const ratio = setting("OTEL_TRACES_SAMPLER_ARG").pipe(
        Option.map(Number),
        Option.filter((each) => each >= 0 && each <= 1),
        Option.getOrElse(() => 1),
      );
      return { ratio, parentBased };
    }
    case "always_on": {
      return { ratio: 1, parentBased };
    }
    default: {
      return { ratio: 1, parentBased: true };
    }
  }
};

/** What `environment` says is exported, where and how. */
export const settingsOf = (environment: Environment): Settings => {
  const setting = settingOf(environment);
  const disabled =
    Option.getOrElse(
      setting("OTEL_SDK_DISABLED"),
      () => "false",
    ).toLowerCase() === "true";
  const configured = disabled
    ? []
    : SIGNALS.filter((signal) => isConfigured(setting, signal));
  const [protocols, refusals] = Arr.partition(configured, (signal) =>
    Result.map(protocolOf(setting, signal), (protocol) => ({
      signal,
      protocol,
    })),
  );
  const destination = (signal: Signal): Option.Option<Destination> =>
    Arr.findFirst(protocols, (each) => each.signal === signal).pipe(
      Option.map(({ protocol }) => destinationOf(setting, signal, protocol)),
    );
  const named = setting("OTEL_SERVICE_NAME");
  return {
    traces: Option.map(destination("traces"), (to) => ({
      ...to,
      ...batchingOf(setting, "OTEL_BSP", 5000),
      sampling: samplingOf(setting),
    })),
    metrics: Option.map(destination("metrics"), (to) => ({
      ...to,
      interval: Duration.millis(
        countOf(setting("OTEL_METRIC_EXPORT_INTERVAL"), 60_000),
      ),
      deltas: setting("OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE").pipe(
        Option.exists((each) =>
          ["delta", "lowmemory"].includes(each.toLowerCase()),
        ),
      ),
    })),
    logs: Option.map(destination("logs"), (to) => ({
      ...to,
      ...batchingOf(setting, "OTEL_BLRP", 1000),
    })),
    refusals,
    diagnostics: setting("OTEL_LOG_LEVEL").pipe(
      Option.flatMap((level) =>
        Arr.findFirst(
          DIAGNOSTICS,
          (each) =>
            each === level.toUpperCase() ||
            (each === "VERBOSE" && level.toUpperCase() === "ALL"),
        ),
      ),
    ),
    attributes: {
      ...Option.match(setting("OTEL_RESOURCE_ATTRIBUTES"), {
        onNone: () => ({}),
        onSome: pairsOf,
      }),
      ...Option.match(named, {
        onNone: () => ({}),
        onSome: (name) => ({ "service.name": name }),
      }),
    },
    traceparent: setting("TRACEPARENT"),
  };
};
