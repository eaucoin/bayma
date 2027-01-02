import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { SessionCheckpoint } from "@bayma/engine";

// The files of a state directory, as bayma keeps them, for a test that says
// what one holds as a server starts, or reads what one left there.

function write(path: readonly string[], value: unknown): void {
  const file = join(...path);
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

const read = (...path: string[]): unknown =>
  JSON.parse(readFileSync(join(...path), "utf8"));

/** Keeps a session in `stateDir`, `entry` saying of it what is not as most are. */
export function keepSession(
  stateDir: string,
  sessionId: string,
  entry: Record<string, unknown> = {},
  history: readonly unknown[] = [],
): void {
  write([stateDir, "sessions", `${sessionId}.json`], {
    schemaVersion: 3,
    sessionId,
    runtimeId: "bun",
    title: sessionId,
    cwd: stateDir,
    status: "live_idle",
    durabilityMode: "checkpointed",
    runtimeGeneration: 1,
    createdAtMs: 1,
    updatedAtMs: 2,
    closed: false,
    cols: 80,
    rows: 24,
    ...entry,
  });
  write([stateDir, "histories", `${sessionId}.json`], {
    schemaVersion: 1,
    history,
  });
}

/** Keeps `value` as the session's checkpoint, as a bayma from before manifests did. */
export function keepLegacyCheckpoint(
  stateDir: string,
  sessionId: string,
  revision: string,
  value: unknown,
): void {
  write([stateDir, "checkpoints", `${sessionId}.json`], {
    revision,
    updatedAtMs: 2,
    value,
  });
}

/** What the catalog says of the session. */
export const keptSession = (stateDir: string, sessionId: string) =>
  read(stateDir, "sessions", `${sessionId}.json`) as { status: string };

const manifestOf = (stateDir: string, sessionId: string): string =>
  join(stateDir, "checkpoints", sessionId, "manifest.json");

/** The session's committed checkpoint's manifest. */
export const keptCheckpoint = (stateDir: string, sessionId: string) =>
  read(manifestOf(stateDir, sessionId)) as SessionCheckpoint;

/** Keeps `manifest` in place of the session's. */
export const keepCheckpoint = (
  stateDir: string,
  sessionId: string,
  manifest: unknown,
): void => write([manifestOf(stateDir, sessionId)], manifest);

/** The file the session's committed checkpoint keeps its payload in. */
export function keptPayload(stateDir: string, sessionId: string): string {
  const { payloadPath } = keptCheckpoint(stateDir, sessionId);
  if (payloadPath === undefined) throw new Error("its payload is inline");
  return join(stateDir, "checkpoints", sessionId, payloadPath);
}
