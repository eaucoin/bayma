import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { HistoryFile } from "@bayma/persistence";
import { Schema } from "effect";
import { assertSafePersistedId } from "../ids.ts";
import { withoutUndefined } from "../without-undefined.ts";
import type { ExecRecord } from "./exec-types.ts";

export const EXEC_HISTORY_SCHEMA_VERSION = 1 as const;

const decodeHistory = Schema.decodeUnknownSync(HistoryFile, {
  onExcessProperty: "error",
});

/**
 * `record` as a history on disk holds it: without why a snapshot could not be
 * restored, which the exec's result told, as the versions of bayma before
 * notices said it read no history that holds it, and one may take this one's
 * place again.
 */
function asWritten(record: ExecRecord): ExecRecord {
  if (record.notice?.unrestorable === undefined) return record;
  const { unrestorable: _told, ...notice } = record.notice;
  return { ...record, notice };
}

export class ExecHistoryStore {
  readonly rootDir: string;

  constructor(rootDir: string) {
    this.rootDir = rootDir;
    mkdirSync(this.historiesDir, { recursive: true });
    mkdirSync(this.execBundlesDir, { recursive: true });
  }

  get historiesDir(): string {
    return join(this.rootDir, "histories");
  }

  get execBundlesDir(): string {
    return join(this.rootDir, "execs");
  }

  /** Where each session keeps the images its execs showed. */
  get imagesDir(): string {
    return join(this.rootDir, "images");
  }

  historyPath(sessionId: string): string {
    return join(
      this.historiesDir,
      `${assertSafePersistedId(sessionId, "session ID")}.json`,
    );
  }

  private sessionImagesDir(sessionId: string): string {
    return join(this.imagesDir, assertSafePersistedId(sessionId, "session ID"));
  }

  /** The file holding the bytes of an image message. */
  imagePath(sessionId: string, messageId: string): string {
    return join(
      this.sessionImagesDir(sessionId),
      assertSafePersistedId(messageId, "message ID"),
    );
  }

  writeImage(sessionId: string, messageId: string, bytes: Uint8Array): void {
    mkdirSync(this.sessionImagesDir(sessionId), { recursive: true });
    const finalPath = this.imagePath(sessionId, messageId);
    const tempPath = `${finalPath}.tmp`;
    writeFileSync(tempPath, bytes);
    renameSync(tempPath, finalPath);
  }

  readImage(sessionId: string, messageId: string): Buffer {
    return readFileSync(this.imagePath(sessionId, messageId));
  }

  write(sessionId: string, history: ExecRecord[]): void {
    mkdirSync(this.historiesDir, { recursive: true });
    const validated = decodeHistory(
      withoutUndefined({
        schemaVersion: EXEC_HISTORY_SCHEMA_VERSION,
        history: history.map(asWritten),
      }),
    );
    const finalPath = this.historyPath(sessionId);
    const tempPath = `${finalPath}.tmp`;
    writeFileSync(tempPath, JSON.stringify(validated, null, 2) + "\n", "utf8");
    renameSync(tempPath, finalPath);
  }

  read(sessionId: string): ExecRecord[] {
    const path = this.historyPath(sessionId);
    if (!existsSync(path)) return [];
    return decodeHistory(JSON.parse(readFileSync(path, "utf8"))).history.map(
      (record) => ({ ...record, messages: [...record.messages] }),
    );
  }

  remove(sessionId: string): void {
    rmSync(this.historyPath(sessionId), { force: true });
    rmSync(this.sessionImagesDir(sessionId), { recursive: true, force: true });
  }
}
