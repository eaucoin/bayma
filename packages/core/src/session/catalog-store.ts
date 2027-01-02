import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";
import { CatalogFile } from "@bayma/persistence";
import { Schema } from "effect";
import { withoutUndefined } from "../without-undefined.ts";
import { assertSafePersistedId, SAFE_PERSISTED_ID_PATTERN } from "../ids.ts";
import type { RuntimeId } from "../runtime/id.ts";
import type { ProcessSnapshot } from "../runtime/process-snapshots.ts";
import type { DurabilityMode, SessionStatus } from "./model.ts";

export interface SessionCatalogEntry {
  schemaVersion: typeof SESSION_CATALOG_SCHEMA_VERSION;
  sessionId: string;
  runtimeId: RuntimeId;
  title: string;
  cwd: string;
  status: SessionStatus;
  durabilityMode: DurabilityMode;
  bootstrapCode?: string;
  checkpointRevision?: string;
  checkpointUpdatedAtMs?: number;
  runtimeGeneration: number;
  quarantineReason?: string;
  createdAtMs: number;
  updatedAtMs: number;
  closed: boolean;
  cols: number;
  rows: number;
  /** The session's process tree, dumped when its server stopped. */
  processSnapshot?: ProcessSnapshot;
}

export const SESSION_CATALOG_SCHEMA_VERSION = 3 as const;
export type SessionCatalogWrite = Omit<SessionCatalogEntry, "schemaVersion"> & {
  schemaVersion?: typeof SESSION_CATALOG_SCHEMA_VERSION;
};

const decodeEntry = Schema.decodeUnknownSync(CatalogFile, {
  onExcessProperty: "error",
});

export interface SessionCatalogFailure {
  sessionId: string;
  catalogFileName: string;
  persistedSessionId?: string;
  reason: string;
}

export interface SessionCatalogListing {
  entries: SessionCatalogEntry[];
  failures: SessionCatalogFailure[];
}

export class SessionCatalogStore {
  readonly rootDir: string;

  constructor(rootDir: string) {
    this.rootDir = rootDir;
    mkdirSync(this.sessionsDir, { recursive: true });
  }

  get sessionsDir(): string {
    return join(this.rootDir, "sessions");
  }

  entryPath(sessionId: string): string {
    return join(
      this.sessionsDir,
      `${assertSafePersistedId(sessionId, "session ID")}.json`,
    );
  }

  write(entry: SessionCatalogWrite): void {
    mkdirSync(this.sessionsDir, { recursive: true });
    const validated = parseCatalogEntry(entry);
    const finalPath = this.entryPath(validated.sessionId);
    const tempPath = `${finalPath}.tmp`;
    writeFileSync(tempPath, JSON.stringify(validated, null, 2) + "\n", "utf8");
    renameSync(tempPath, finalPath);
  }

  read(sessionId: string): SessionCatalogEntry | null {
    const path = this.entryPath(sessionId);
    if (!existsSync(path)) return null;
    return parseCatalogEntry(JSON.parse(readFileSync(path, "utf8")));
  }

  list(): SessionCatalogListing {
    const entries: SessionCatalogEntry[] = [];
    const failures: SessionCatalogFailure[] = [];
    const fileNames = readdirSync(this.sessionsDir)
      .filter((entry) => entry.endsWith(".json"))
      .sort();
    const canonicalIds = new Set(
      fileNames
        .map((fileName) => fileName.slice(0, -".json".length))
        .filter((sessionId) => SAFE_PERSISTED_ID_PATTERN.test(sessionId)),
    );
    const allocatedFailureIds = new Set<string>();
    for (const fileName of fileNames) {
      const persistedSessionId = fileName.slice(0, -".json".length);
      const sessionId = SAFE_PERSISTED_ID_PATTERN.test(persistedSessionId)
        ? persistedSessionId
        : allocateCatalogFailureId(fileName, canonicalIds, allocatedFailureIds);
      allocatedFailureIds.add(sessionId);
      try {
        if (sessionId !== persistedSessionId) {
          throw new Error(
            `catalog filename ${JSON.stringify(fileName)} does not contain a safe persisted session ID`,
          );
        }
        const parsed = parseCatalogEntry(
          JSON.parse(readFileSync(join(this.sessionsDir, fileName), "utf8")),
        );
        if (parsed.sessionId !== sessionId) {
          throw new Error(
            `catalog session id ${parsed.sessionId} does not match filename ${sessionId}`,
          );
        }
        entries.push(parsed);
      } catch (error) {
        failures.push({
          sessionId,
          catalogFileName: fileName,
          ...(sessionId === persistedSessionId ? { persistedSessionId } : {}),
          reason: error instanceof Error ? error.message : String(error),
        });
      }
    }
    entries.sort((left, right) => left.createdAtMs - right.createdAtMs);
    failures.sort((left, right) =>
      left.sessionId.localeCompare(right.sessionId),
    );
    return { entries, failures };
  }

  remove(sessionId: string): void {
    rmSync(this.entryPath(sessionId), { force: true });
  }

  removeCatalogFile(fileName: string): void {
    if (!fileName.endsWith(".json") || basename(fileName) !== fileName) {
      throw new Error(`invalid catalog filename: ${fileName}`);
    }
    rmSync(join(this.sessionsDir, fileName), { force: true });
  }
}

function allocateCatalogFailureId(
  fileName: string,
  canonicalIds: ReadonlySet<string>,
  allocatedFailureIds: ReadonlySet<string>,
): string {
  for (let nonce = 0; ; nonce += 1) {
    const digest = createHash("sha256")
      .update(nonce === 0 ? fileName : `${fileName}:${nonce}`)
      .digest("hex");
    const candidate = `corrupt_catalog_${digest}`;
    if (!canonicalIds.has(candidate) && !allocatedFailureIds.has(candidate)) {
      return candidate;
    }
  }
}

function parseCatalogEntry(value: unknown): SessionCatalogEntry {
  return {
    ...decodeEntry(withoutUndefined(value)),
    // Version 2 is version 3 without process snapshots.
    schemaVersion: SESSION_CATALOG_SCHEMA_VERSION,
  };
}
