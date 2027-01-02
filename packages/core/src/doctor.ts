import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { aggregateFailure } from "@bayma/core/failure";
import { type Language, wrongAnswer } from "@bayma/languages";
import { Option } from "effect";
import type { RuntimeId } from "./runtime/id.ts";
import {
  processSnapshotter,
  snapshotsUnavailable as snapshotsUnavailableFor,
  type ProcessSnapshotter,
} from "./runtime/process-snapshots.ts";
import { createEngine, type Engine } from "./engine.ts";
import type { SessionManagerOptions } from "./session/session-manager.ts";
import { inSpan } from "./telemetry/record.ts";

// `doctor` proves that every selected runtime can create a session and
// execute its probe, through the same engine the servers use, and reports
// whether sessions can be snapshotted here, which they need not be: without
// process snapshots, sessions outlive the server through their checkpoints.

export interface DoctorOptions {
  cwd: string;
  stateDir?: string;
  outputFormat?: "text" | "json";
  /** The environment's snapshotter unless given; null for none. */
  processSnapshotter?: ProcessSnapshotter | null;
  /** What runs its languages: the runtimes each has of its own unless given. */
  runtimes?: SessionManagerOptions["runtimes"];
}

export const DOCTOR_RESULT_SCHEMA_VERSION = 1 as const;
const PROBE_TIMEOUT_MS = 60_000;

/**
 * The record of a doctor that passed `runtimeIds`, where process snapshots
 * are unavailable for `snapshotsUnavailable`, or available if undefined.
 */
export function doctorSuccessOutput(
  runtimeIds: readonly RuntimeId[],
  snapshotsUnavailable: string | undefined,
): string {
  return JSON.stringify({
    schemaVersion: DOCTOR_RESULT_SCHEMA_VERSION,
    status: "passed",
    runtimes: runtimeIds,
    processSnapshots:
      snapshotsUnavailable === undefined
        ? { available: true }
        : { available: false, reason: snapshotsUnavailable },
  });
}

export function assertDoctorProcessResult(
  runtimeIds: readonly RuntimeId[],
  snapshotsUnavailable: string | undefined,
  result: { status: number; stdout: string; stderr: string },
): void {
  if (
    result.status !== 0 ||
    result.stdout !==
      doctorSuccessOutput(runtimeIds, snapshotsUnavailable) + "\n" ||
    result.stderr !== ""
  ) {
    throw new Error("doctor process did not emit its exact success record");
  }
}

/** Proves one runtime, as the span `bayma.doctor.probe`. */
function probe(
  engine: Engine,
  language: Language,
  actorId: string,
  cwd: string,
): Promise<string> {
  return inSpan(
    "bayma.doctor.probe",
    { "bayma.runtime": language.runtimeId },
    () => probeRuntime(engine, language, actorId, cwd),
  );
}

async function probeRuntime(
  engine: Engine,
  language: Language,
  actorId: string,
  cwd: string,
): Promise<string> {
  const session = await engine.manager.create(
    actorId,
    `doctor ${language.displayName}`,
    cwd,
    "controller",
    language.runtimeId,
  );
  const { execId } = await engine.manager.submitExec(
    session.sessionId,
    actorId,
    language.probe,
  );
  const deadline = Date.now() + PROBE_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const exec = engine.manager.exec(session.sessionId, execId);
    if (exec.status === "ok") {
      const wrong = Option.getOrUndefined(wrongAnswer(exec));
      if (wrong !== undefined) throw new Error(wrong);
      return session.sessionId;
    }
    if (exec.status === "error" || exec.status === "interrupted") {
      throw new Error(
        `${language.runtimeId} doctor exec ended with status ${exec.status}`,
      );
    }
    await sleep(25);
  }
  throw new Error(`${language.runtimeId} doctor exec timed out`);
}

/**
 * Why sessions cannot be snapshotted here, or undefined if they can, as the
 * span `bayma.doctor.snapshots`.
 */
function checkSnapshots(
  snapshotter: ProcessSnapshotter | null,
): Promise<string | undefined> {
  return inSpan("bayma.doctor.snapshots", {}, () =>
    snapshotsUnavailableFor(snapshotter),
  );
}

/** Runs doctor as the span `bayma.doctor`. */
export async function runDoctor(
  languages: readonly Language[],
  options: DoctorOptions,
): Promise<void> {
  await inSpan("bayma.doctor", {}, () => diagnose(languages, options));
}

async function diagnose(
  languages: readonly Language[],
  options: DoctorOptions,
): Promise<void> {
  const stateDir =
    options.stateDir ?? mkdtempSync(join(tmpdir(), "bayma-doctor-"));
  const cleanupStateDir = options.stateDir === undefined;
  const actorId = "doctor";
  const runtimeIds = languages.map(({ runtimeId }) => runtimeId);

  let engine: Engine | undefined;
  let engineShutdownSucceeded = false;
  const doctorSessionIds: string[] = [];
  let snapshotsUnavailable: string | undefined;
  let operationError: unknown;
  try {
    engine = await createEngine(
      languages,
      {
        stateDir: resolve(stateDir),
        maxSessions: Math.max(4, languages.length),
        warnUsagePercent: 75,
        defaultCols: 120,
        defaultRows: 40,
        runtimes: options.runtimes,
      },
      () => undefined,
    );
    for (const language of languages) {
      doctorSessionIds.push(
        await probe(engine, language, actorId, resolve(options.cwd)),
      );
    }
    snapshotsUnavailable = await checkSnapshots(
      options.processSnapshotter !== undefined
        ? options.processSnapshotter
        : processSnapshotter(),
    );
  } catch (error) {
    operationError = error;
  }

  // Only the sessions this invocation created are closed; a caller-supplied
  // state directory may hold durable sessions that are not ours to touch.
  const cleanupFailures: unknown[] = [];
  if (engine) {
    for (const sessionId of doctorSessionIds) {
      if (!engine.manager.list().some((entry) => entry.sessionId === sessionId))
        continue;
      try {
        await engine.manager.close(sessionId, actorId);
      } catch (error) {
        cleanupFailures.push(error);
      }
    }
    try {
      await engine.shutdown();
      engineShutdownSucceeded = true;
    } catch (error) {
      cleanupFailures.push(error);
    }
  }
  if (cleanupStateDir && engineShutdownSucceeded) {
    try {
      rmSync(stateDir, { recursive: true, force: true });
    } catch (error) {
      cleanupFailures.push(error);
    }
  }

  if (operationError !== undefined) {
    if (cleanupFailures.length > 0) {
      throw aggregateFailure("doctor failed and cleanup was incomplete", [
        operationError,
        ...cleanupFailures,
      ]);
    }
    throw operationError;
  }
  if (cleanupFailures.length > 0)
    throw aggregateFailure("doctor cleanup failed", cleanupFailures);
  console.log(
    options.outputFormat === "json"
      ? doctorSuccessOutput(runtimeIds, snapshotsUnavailable)
      : [
          `ok: Bayma passed for ${runtimeIds.join(", ")}`,
          snapshotsUnavailable === undefined
            ? "ok: process snapshots work here"
            : `warning: process snapshots do not work here, so sessions outlive the server through their checkpoints alone: ${snapshotsUnavailable}`,
        ].join("\n"),
  );
}
