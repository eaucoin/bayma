/**
 * What is measured of sessions: how long an exec, a runtime's start and a session's recovery take, and,
 * of what befalls sessions, counts and log records. Each is a span too, where it takes time. What an
 * exec's or a client's every step raises is left to the spans.
 */
import { type SessionEvent } from "@bayma/model";
import { type Measures, type Sessions } from "@bayma/sessions";
import { type Attributes, logEvent, Telemetry } from "@bayma/telemetry";
import { Effect, type LogLevel, Metric } from "effect";

type Identity = NonNullable<
  Parameters<(typeof Measures)["Service"]["happened"]>[1]
>;

/** Seconds, from a quick exec to an hour-long one. */
const RUN_SECONDS = [
  0.01, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 120, 300, 600, 1800, 3600,
];
/** Bytes, from a kilobyte to the checkpoint store's 64 MiB limit. */
const CHECKPOINT_BYTES = [1e3, 1e4, 1e5, 1e6, 1e7, 1e8];

const seconds = (name: string, description: string) =>
  Metric.histogram(name, {
    description,
    boundaries: RUN_SECONDS,
    attributes: { unit: "s" },
  });
const counter = (name: string, description: string) =>
  Metric.counter(name, { description, incremental: true });

const DURATIONS = {
  exec: seconds(
    "bayma.exec.duration",
    "How long a client's exec ran, from starting in its runtime to ending.",
  ),
  "runtime start": seconds(
    "bayma.runtime.start.duration",
    "How long a session's runtime took to start and answer.",
  ),
  recovery: seconds(
    "bayma.session.recovery.duration",
    "How long a session took to come back after the server that ran it stopped.",
  ),
};
const checkpointSize = Metric.histogram("bayma.checkpoint.size", {
  description: "The size of a checkpoint a session committed.",
  boundaries: CHECKPOINT_BYTES,
  attributes: { unit: "By" },
});
const checkpointCommits = counter(
  "bayma.checkpoint.commits",
  "Checkpoints sessions committed, or failed to commit.",
);
const quarantines = counter(
  "bayma.session.quarantines",
  "Sessions quarantined.",
);
const evictions = counter(
  "bayma.session.evictions",
  "Sessions evicted to make room for another.",
);
const restores = counter(
  "bayma.runtime.restores",
  "Restores of sessions' runtimes from their process snapshots, by outcome: restored; pids_taken, a PID the tree needs held by a process started since it was dumped; or failed otherwise.",
);

/** The runtime alone: what a metric is labelled with, never the session. */
const labelsOf = (
  session: Pick<Identity, "runtimeId"> | undefined,
): Readonly<Record<string, string>> =>
  session?.runtimeId === undefined
    ? {}
    : { "bayma.runtime": session.runtimeId };

/** What of an event an operator is told. */
interface Told {
  readonly level: LogLevel.Severity;
  readonly body: string;
  readonly attributes?: Attributes;
}

/** What is told of an event of a session's, as the end of a sentence of it. */
const toldOfSession = (
  event: SessionEvent,
): (Omit<Told, "body"> & { readonly rest: string }) | undefined => {
  if (event.type === "session/started") {
    return { level: "Info", rest: " started" };
  }
  if (event.type === "session/closed") {
    return { level: "Info", rest: ` closed: ${event.reason}` };
  }
  if (
    event.type === "session/recoveryStarted" ||
    event.type === "session/recoveryFinished"
  ) {
    return {
      level: "Info",
      rest:
        event.type === "session/recoveryStarted"
          ? " is recovering"
          : " recovered",
      attributes: { "bayma.runtime.generation": event.runtimeGeneration },
    };
  }
  if (event.type === "session/runtimeRecycled") {
    return { level: "Info", rest: `'s runtime was recycled: ${event.reason}` };
  }
  if (event.type === "session/quarantined") {
    return { level: "Warn", rest: ` was quarantined: ${event.reason}` };
  }
  if (event.type === "session/checkpointFailed") {
    return {
      level: "Warn",
      rest: ` did not commit its checkpoint: ${event.reason}`,
    };
  }
  return event.type === "session/evictionScheduled"
    ? { level: "Info", rest: ` is evicted: ${event.reason}` }
    : undefined;
};

const toldOf = (event: SessionEvent): Told | undefined => {
  if (event.type === "session/pressureWarning") {
    return {
      level: "Warn",
      body: `${event.liveSessions} of at most ${event.maxSessions} sessions are live`,
    };
  }
  const told = toldOfSession(event);
  return told === undefined
    ? undefined
    : {
        level: told.level,
        body: `session ${event.sessionId}${told.rest}`,
        ...(told.attributes !== undefined && { attributes: told.attributes }),
      };
};

const count = (
  counted: typeof restores,
  labels: Readonly<Record<string, string>>,
): Effect.Effect<void> =>
  Metric.update(Metric.withAttributes(counted, labels), 1);

/** Counts what of an event is counted, of sessions labelled `labels`. */
const counting = (
  event: SessionEvent,
  labels: Readonly<Record<string, string>>,
): Effect.Effect<void> => {
  if (event.type === "session/quarantined") {
    return count(quarantines, labels);
  }
  if (event.type === "session/evictionScheduled") {
    return count(evictions, labels);
  }
  if (event.type === "session/checkpointFailed") {
    return count(checkpointCommits, {
      ...labels,
      "bayma.checkpoint.outcome": "failed",
    });
  }
  if (event.type !== "session/checkpointCommitted") {
    return Effect.void;
  }
  const { byteLength } = event;
  return Effect.andThen(
    count(checkpointCommits, {
      ...labels,
      "bayma.checkpoint.outcome": "committed",
    }),
    Metric.update(Metric.withAttributes(checkpointSize, labels), byteLength),
  );
};

export const measures: (typeof Measures)["Service"] = {
  happened: (event, of) => {
    const told = toldOf(event);
    const counted = counting(event, labelsOf(of));
    return told === undefined
      ? counted
      : Effect.andThen(
          counted,
          logEvent(
            told.level,
            told.body,
            {
              ...(of !== undefined && { "bayma.session.id": of.sessionId }),
              ...labelsOf(of),
              ...told.attributes,
            },
            `bayma.${event.type.replace("/", ".")}`,
          ),
        );
  },
  took: (what, took, of, labels) =>
    Metric.update(
      Metric.withAttributes(DURATIONS[what], { ...labelsOf(of), ...labels }),
      took,
    ),
  restored: (outcome) => count(restores, { "bayma.restore.outcome": outcome }),
};

/** Says how many sessions there are, by status and runtime, whenever metrics are read, until the scope ends. */
export const observeSessions = Effect.fnUntraced(function* ({
  list,
}: Pick<Sessions["Service"], "list">) {
  const telemetry = yield* Telemetry;
  yield* telemetry.observe(
    "bayma.session.count",
    {
      unit: "{session}",
      description: "Sessions this server holds, by status.",
    },
    Effect.map(list, (sessions) =>
      [
        ...Map.groupBy(
          sessions,
          ({ status, runtimeId }) => `${status} ${runtimeId}`,
        ).values(),
      ].flatMap((alike) =>
        alike.slice(0, 1).map((session) => ({
          labels: {
            "bayma.session.status": session.status,
            ...labelsOf(session),
          },
          value: alike.length,
        })),
      ),
    ),
  );
});
