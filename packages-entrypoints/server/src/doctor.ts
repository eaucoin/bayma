/**
 * `doctor` proves that each runtime can start a session and run its probe, through the same engine the
 * servers use, and says whether sessions can be snapshotted here, which they need not be: without
 * process snapshots, sessions outlive the server through their checkpoints.
 */
import { aggregateFailure } from "@bayma/core/failure";
import { type Criu, NOT_ON_PATH } from "@bayma/criu";
import { type Language, wrongAnswer } from "@bayma/languages";
import { isPending, type RuntimeId } from "@bayma/model";
import { Clients, type Runtimes } from "@bayma/sessions";
import {
  Console,
  Duration,
  Effect,
  FileSystem,
  Option,
  Path,
  Result,
  Schedule,
  Schema,
} from "effect";

import { type Engine, openEngine } from "./engine.ts";
import { type Languages } from "./languages.ts";

export const DOCTOR_SCHEMA_VERSION = 1;

const ACTOR = "doctor";
const PROBED_WITHIN = Duration.seconds(60);
const PROBE_POLL = "25 millis";

/** A runtime did not do what doctor asked of it. */
export class DoctorFailed extends Schema.TaggedError<DoctorFailed>()(
  "DoctorFailed",
  { reason: Schema.String },
) {
  override get message(): string {
    return this.reason;
  }
}

/**
 * The record of a doctor that passed `runtimeIds`, where process snapshots are unavailable for a
 * reason, or available for none.
 */
export const doctorRecord = (
  runtimeIds: ReadonlyArray<RuntimeId>,
  unavailable: Option.Option<string>,
): string =>
  JSON.stringify({
    schemaVersion: DOCTOR_SCHEMA_VERSION,
    status: "passed",
    runtimes: runtimeIds,
    processSnapshots: Option.match(unavailable, {
      onNone: () => ({ available: true }),
      onSome: (reason) => ({ available: false, reason }),
    }),
  });

const textOf = (
  runtimeIds: ReadonlyArray<RuntimeId>,
  unavailable: Option.Option<string>,
): string =>
  [
    `ok: Bayma passed for ${runtimeIds.join(", ")}`,
    Option.match(unavailable, {
      onNone: () => "ok: process snapshots work here",
      onSome: (reason) =>
        `warning: process snapshots do not work here, so sessions outlive the server through their checkpoints alone: ${reason}`,
    }),
  ].join("\n");

/** Has a session of `language` run its probe. */
const probe = Effect.fnUntraced(
  function* (
    { sessions }: Engine,
    { runtimeId, displayName, probe: code }: Language,
    cwd: string,
  ) {
    const { sessionId } = yield* sessions.create({
      actorId: ACTOR,
      title: `doctor ${displayName}`,
      cwd,
      role: "controller",
      runtimeId,
      durabilityMode: "checkpointed",
    });
    const { execId } = yield* sessions.submit(sessionId, ACTOR, code);
    const exec = yield* sessions.exec(sessionId, execId).pipe(
      Effect.repeat({
        until: (each) => !isPending(each),
        schedule: Schedule.spaced(PROBE_POLL),
      }),
      Effect.timeoutOrElse({
        duration: PROBED_WITHIN,
        orElse: () =>
          new DoctorFailed({ reason: `${runtimeId} doctor exec timed out` }),
      }),
    );
    if (exec.status !== "ok") {
      return yield* new DoctorFailed({
        reason: `${runtimeId} doctor exec ended with status ${exec.status}`,
      });
    }
    return yield* Option.match(wrongAnswer(exec), {
      onNone: () => Effect.void,
      onSome: (reason) => new DoctorFailed({ reason }),
    });
  },
  (effect, _engine, { runtimeId }) =>
    Effect.withSpan(effect, "bayma.doctor.probe", {
      attributes: { "bayma.runtime": runtimeId },
    }),
);

export interface DoctorOptions {
  readonly languages: Languages;
  /** Where the sessions it probes with work. */
  readonly cwd: string;
  /** A state directory to use, rather than one of its own. */
  readonly stateDir: Option.Option<string>;
  readonly format: "json" | "text";
  readonly snapshotter: Option.Option<Criu["Service"]>;
  /** What runs its languages: the runtimes each has of its own unless given. */
  readonly runtimes?: Runtimes["Service"];
}

/** Proves each language, and says so, as the span `bayma.doctor`. */
export const doctor = Effect.fnUntraced(
  function* ({
    languages,
    cwd,
    stateDir,
    format,
    snapshotter,
    runtimes,
  }: DoctorOptions) {
    const files = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const own = Option.isNone(stateDir)
      ? yield* files.makeTempDirectory({ prefix: "bayma-doctor-" })
      : undefined;
    const engine = yield* openEngine({
      stateDir: Option.getOrElse(stateDir, () => own ?? ""),
      settings: {
        maxSessions: Math.max(4, languages.length),
        warnUsagePercent: 75,
        cols: 120,
        rows: 40,
        memoryBudget: {},
        checkpointReuse: false,
      },
      languages,
      clients: Clients.defaultValue(),
      snapshotter,
      ...(runtimes !== undefined && { runtimes }),
    });
    const { sessions } = engine;
    const before = new Set(
      (yield* sessions.list).map(({ sessionId }) => sessionId),
    );

    const diagnosed = yield* Effect.gen(function* () {
      yield* Effect.forEach(
        languages,
        (language) => probe(engine, language, path.resolve(cwd)),
        { discard: true },
      );
      return yield* Effect.withSpan(
        Option.match(snapshotter, {
          onNone: () => Effect.succeedSome(NOT_ON_PATH),
          onSome: (there) => there.unavailable,
        }),
        "bayma.doctor.snapshots",
      );
    }).pipe(Effect.result);

    // Only the sessions this made are closed: a state directory it was given may hold sessions that
    // are not its to touch.
    const closed = yield* Effect.forEach(
      (yield* sessions.list).filter(({ sessionId }) => !before.has(sessionId)),
      ({ sessionId }) => Effect.result(sessions.close(sessionId, ACTOR)),
    );
    const shut = yield* Effect.result(engine.shutdown);
    const removed =
      own === undefined || Result.isFailure(shut)
        ? Result.succeed(undefined)
        : yield* Effect.result(
            files.remove(own, { recursive: true, force: true }),
          );
    const attempts: ReadonlyArray<Result.Result<unknown, Error>> = [
      ...closed,
      shut,
      removed,
    ];
    const unclean = attempts.flatMap((each) =>
      Result.match(each, {
        onSuccess: (): ReadonlyArray<Error> => [],
        onFailure: (error) => [error],
      }),
    );
    if (Result.isFailure(diagnosed)) {
      return yield* Effect.fail(
        unclean.length === 0
          ? diagnosed.failure
          : aggregateFailure("doctor failed and cleanup was incomplete", [
              diagnosed.failure,
              ...unclean,
            ]),
      );
    }
    if (unclean.length > 0) {
      return yield* Effect.fail(
        aggregateFailure("doctor cleanup failed", unclean),
      );
    }
    const runtimeIds = languages.map(({ runtimeId }) => runtimeId);
    return yield* Console.log(
      (format === "json" ? doctorRecord : textOf)(
        runtimeIds,
        diagnosed.success,
      ),
    );
  },
  (effect) => Effect.withSpan(effect, "bayma.doctor"),
);
