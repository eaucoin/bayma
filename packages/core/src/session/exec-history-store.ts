import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { z } from "../zod.ts";
import { assertSafePersistedId, SAFE_PERSISTED_ID_PATTERN } from "../ids.ts";
import {
  EXEC_IMAGE_MIME_TYPES,
  EXEC_INTERRUPTION_REASONS,
  EXEC_MESSAGE_KINDS,
  EXEC_STATUSES,
  SESSION_RETURNS,
  type ExecRecord,
} from "./exec-types.ts";

export const EXEC_HISTORY_SCHEMA_VERSION = 1 as const;

const ExecMessageRecordSchema = z
  .strictObject({
    seq: z.number().check(z.int(), z.positive()),
    messageId: z.string().check(z.minLength(1)),
    kind: z.enum(EXEC_MESSAGE_KINDS),
    text: z.string(),
    occurredAtMs: z.number().check(z.nonnegative()),
    image: z.optional(
      z.strictObject({
        mimeType: z.enum(EXEC_IMAGE_MIME_TYPES),
        byteLength: z.number().check(z.int(), z.positive()),
      }),
    ),
  })
  .check(
    z.refine(
      (message) =>
        message.kind === "image"
          ? message.image !== undefined && message.text === ""
          : message.image === undefined,
      { message: "only an image message, without text, describes an image" },
    ),
  );

const ExecRecordSchema: z.ZodMiniType<ExecRecord> = z
  .strictObject({
    execId: z
      .string()
      .check(
        z.regex(
          SAFE_PERSISTED_ID_PATTERN,
          "exec ID must use the safe persisted ID grammar",
        ),
      ),
    code: z.string(),
    status: z.enum(EXEC_STATUSES),
    submittedAtMs: z.number().check(z.nonnegative()),
    startedAtMs: z.optional(z.number().check(z.nonnegative())),
    finishedAtMs: z.optional(z.number().check(z.nonnegative())),
    durationMs: z.optional(z.number().check(z.nonnegative())),
    interruptionReason: z.optional(z.enum(EXEC_INTERRUPTION_REASONS)),
    notice: z.optional(
      z.strictObject({
        returnedFrom: z.enum(SESSION_RETURNS),
        snapshotAtMs: z.optional(z.number().check(z.nonnegative())),
        stopReason: z.optional(z.string()),
        // Read of what 0.15.20 wrote, and written no more (asWritten).
        unrestorable: z.optional(z.string()),
        memory: z.optional(
          z.strictObject({
            grewBytes: z.number().check(z.int(), z.positive()),
            budgetBytes: z.number().check(z.int(), z.positive()),
            keepsOfEachCell: z.optional(z.string()),
            from: z.enum(["checkpoint", "fresh"]),
            stoodDownBytes: z.optional(z.number().check(z.int(), z.positive())),
          }),
        ),
        memoryKill: z.optional(
          z.strictObject({
            limit: z.nullable(z.string()),
            from: z.enum(["checkpoint", "fresh"]),
            checkpointAtMs: z.optional(z.number().check(z.nonnegative())),
          }),
        ),
        restart: z.optional(
          z.strictObject({
            from: z.enum(["checkpoint", "fresh"]),
            checkpointAtMs: z.optional(z.number().check(z.nonnegative())),
          }),
        ),
      }),
    ),
    messages: z.array(ExecMessageRecordSchema),
  })
  .check(
    z.superRefine((record, context) => {
      const terminal = ["ok", "error", "interrupted"].includes(record.status);
      if (
        (record.finishedAtMs === undefined) !==
          (record.durationMs === undefined) ||
        terminal !== (record.finishedAtMs !== undefined)
      ) {
        context.addIssue({
          code: "custom",
          message: `exec ${record.execId} terminal state and completion fields disagree`,
        });
      }
      if (
        (record.status === "interrupted") !==
        (record.interruptionReason !== undefined)
      ) {
        context.addIssue({
          code: "custom",
          message: `exec ${record.execId} interruption state and reason disagree`,
        });
      }
      if (
        (record.status === "queued" && record.startedAtMs !== undefined) ||
        (record.status === "running" && record.startedAtMs === undefined) ||
        (["ok", "error"].includes(record.status) &&
          record.startedAtMs === undefined)
      ) {
        context.addIssue({
          code: "custom",
          message: `exec ${record.execId} start fields disagree with status`,
        });
      }
      const durationOrigin = record.startedAtMs ?? record.submittedAtMs;
      const expectedDuration =
        record.status === "interrupted" && record.startedAtMs === undefined
          ? 0
          : record.finishedAtMs !== undefined
            ? record.finishedAtMs - durationOrigin
            : undefined;
      if (
        (record.startedAtMs !== undefined &&
          record.startedAtMs < record.submittedAtMs) ||
        (record.finishedAtMs !== undefined &&
          record.finishedAtMs < durationOrigin) ||
        (record.durationMs !== undefined &&
          record.durationMs !== expectedDuration)
      ) {
        context.addIssue({
          code: "custom",
          message: `exec ${record.execId} timing fields disagree`,
        });
      }
      const messageIds = new Set<string>();
      record.messages.forEach((message, index) => {
        const previous = record.messages[index - 1];
        if (
          message.seq !== index + 1 ||
          messageIds.has(message.messageId) ||
          message.occurredAtMs < durationOrigin ||
          (previous !== undefined &&
            message.occurredAtMs < previous.occurredAtMs) ||
          (record.finishedAtMs !== undefined &&
            message.occurredAtMs > record.finishedAtMs)
        ) {
          context.addIssue({
            code: "custom",
            message: `exec ${record.execId} messages are not a unique contiguous temporal sequence`,
          });
        }
        if (message.messageId !== `${record.execId}_${message.seq}`) {
          context.addIssue({
            code: "custom",
            message: `exec ${record.execId} message ${message.seq} has a noncanonical message id`,
          });
        }
        messageIds.add(message.messageId);
      });
      if (record.status === "queued" && record.messages.length > 0) {
        context.addIssue({
          code: "custom",
          message: `queued exec ${record.execId} may not contain messages`,
        });
      }
    }),
  );

const ExecHistorySchema = z
  .strictObject({
    schemaVersion: z.literal(EXEC_HISTORY_SCHEMA_VERSION),
    history: z.array(ExecRecordSchema),
  })
  .check(
    z.superRefine((value, context) => {
      const ids = value.history.map((record) => record.execId);
      if (new Set(ids).size !== ids.length) {
        context.addIssue({
          code: "custom",
          message: "exec history contains duplicate exec ids",
        });
      }
      value.history.forEach((record, index) => {
        const previous = value.history[index - 1];
        if (previous && record.submittedAtMs < previous.submittedAtMs) {
          context.addIssue({
            code: "custom",
            message:
              "exec history is not ordered by nondecreasing submission time",
          });
        }
      });
    }),
  );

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
    const validated = ExecHistorySchema.parse({
      schemaVersion: EXEC_HISTORY_SCHEMA_VERSION,
      history: history.map(asWritten),
    });
    const finalPath = this.historyPath(sessionId);
    const tempPath = `${finalPath}.tmp`;
    writeFileSync(tempPath, JSON.stringify(validated, null, 2) + "\n", "utf8");
    renameSync(tempPath, finalPath);
  }

  read(sessionId: string): ExecRecord[] {
    const path = this.historyPath(sessionId);
    if (!existsSync(path)) return [];
    const value: unknown = JSON.parse(readFileSync(path, "utf8"));
    const normalized =
      value &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      !("schemaVersion" in value)
        ? { schemaVersion: EXEC_HISTORY_SCHEMA_VERSION, ...value }
        : value;
    return ExecHistorySchema.parse(normalized).history;
  }

  remove(sessionId: string): void {
    rmSync(this.historyPath(sessionId), { force: true });
    rmSync(this.sessionImagesDir(sessionId), { recursive: true, force: true });
  }
}
