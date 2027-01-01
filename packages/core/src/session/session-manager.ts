import { Buffer } from "node:buffer";
import { execFile as execFileCallback } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
} from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { join } from "node:path";
import { promisify, TextDecoder } from "node:util";
import {
  aggregateFailure,
  failureDetail,
  failureMessage,
} from "@bayma/core/failure";
import { Option } from "effect";
import { run } from "../effect.ts";
import { removeTree } from "../remove-tree.ts";
import {
  runningTimeout,
  SandboxSaveOutlived,
  sandboxRunsOn,
  sandboxSaved,
  sleepRunning,
  type RunningTimeout,
} from "../sandbox.ts";
import type { RuntimeId } from "../runtime/id.ts";
import {
  payloadRuntimeDigest,
  preparePayloadRuntime,
} from "../runtime/payload-environment.ts";
import {
  PID_ADVANCE_BUDGET,
  pidReservation,
  processSnapshotter,
  restoreLostPids,
  type ProcessSnapshot,
  type ProcessSnapshotter,
  type Unrestorable,
} from "../runtime/process-snapshots.ts";
import {
  ofThisRuntime,
  recordRuntimeDigest,
} from "../runtime/runtime-digest.ts";
import type { RuntimeBinding, RuntimeRegistry } from "../runtime/registry.ts";
import type {
  RuntimeAdapter,
  RuntimeOutputCollector,
} from "../runtime/adapter.ts";
import { assertRuntimeCheckpointCompatible } from "../runtime/adapter.ts";
import {
  type MemoryKill,
  ranOutOf,
  RuntimeMemoryKilled,
} from "../runtime/memory-kills.ts";
import type {
  RuntimeTransport,
  StartSessionInput,
  TransportChunkListener,
  TransportSessionHandle,
} from "../runtime/transport.ts";
import { createOpaqueId } from "../ids.ts";
import {
  killIfStill,
  processesMapping,
  procHidepid,
} from "../runtime/mapping-processes.ts";
import type {
  SessionEvent,
  SessionEventRecord,
  SessionEventSink,
} from "./events.ts";
import {
  SESSION_CATALOG_SCHEMA_VERSION,
  SessionCatalogStore,
  type SessionCatalogEntry,
} from "./catalog-store.ts";
import { ExecHistoryStore } from "./exec-history-store.ts";
import {
  readStateGeneration,
  StateGeneration,
  StateGenerationNotMoved,
  writeLastSave,
} from "./state-generation.ts";
import {
  CheckpointStore,
  type RuntimeCheckpointCommit,
  type RuntimeCheckpointSnapshot,
  type SessionCheckpoint,
} from "./checkpoint-store.ts";
import type {
  DurabilityMode,
  ExecActivity,
  SandboxSave,
  SessionDetail,
  SessionRole,
  SessionStatus,
  SessionSummary,
} from "./model.ts";
import {
  pickEvictionCandidate,
  shouldWarn,
  validateRetentionPolicy,
  type RetentionPolicy,
  type SessionSnapshot,
} from "./retention-policy.ts";
import { reconcileOrphanedExecs } from "./exec-recovery.ts";
import type {
  ExecImage,
  ExecInterruptionReason,
  ExecMessageRecord,
  ExecNotice,
  ExecRecord,
  RecoverySource,
} from "./exec-types.ts";
import { execTimestampAtOrAfterHistory, isPendingExec } from "./exec-types.ts";
import { EventLog } from "./event-log.ts";
import { hostAnonymousBytes } from "./host-memory.ts";
import {
  appendExecMessage,
  execFinishedEvent,
  execMessageEvent,
  ExecOutputCapture,
  finishExec,
} from "./exec-capture.ts";
import { report as reportLine } from "../telemetry/record.ts";
import {
  observeSessionEvent,
  rememberSubmission,
  sessionAttributes,
  traceExec,
  traceRecovery,
  traceRestore,
  traceRuntimeStart,
  traceSnapshot,
} from "./telemetry.ts";

export interface SessionRecord {
  sessionId: string;
  runtimeId?: RuntimeId;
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
  controllerActorId?: string;
  observerActorIds: Set<string>;
  /** The session's process tree, dumped when a server stopped, to restore. */
  processSnapshot?: ProcessSnapshot;
}

interface ActiveExec {
  record: ExecRecord;
  emitActors: boolean;
  commitCheckpoint: boolean;
  seq: number;
  collector: RuntimeOutputCollector;
  decoder: TextDecoder;
  capture: ExecOutputCapture;
  completion: Promise<void>;
  resolveCompletion: () => void;
  dispose?: () => void;
  /** Whether it ended while the server was saved, its end held until the server runs on. */
  endHeld?: boolean;
}

interface LiveRuntimeSession {
  handle: TransportSessionHandle;
  unsubscribe: () => void;
  queue: ExecRecord[];
  activeExec?: ActiveExec;
  /**
   * What the host held of its own as it started or was restored, which the
   * runtime memory budget counts its growth from; undefined where it could
   * not be told, or the budget does not cover the runtime.
   */
  startedHolding?: number;
  /** Whether the server has been told the host's memory cannot be told, as it is once for each host. */
  untoldReported?: boolean;
  /**
   * Whether the host has ended and waits to be started again: no exec starts
   * on it meanwhile.
   */
  ended?: boolean;
}

interface RecoveryState {
  canRecover: boolean;
  hasCheckpoint: boolean;
  lastAttemptAtMs?: number;
  lastError?: string;
}

interface SessionEntry {
  record: SessionRecord;
  history: ExecRecord[];
  runtime?: LiveRuntimeSession;
  cols: number;
  rows: number;
  recovery: RecoveryState;
  /** How the session came back, for the next exec it runs to be told. */
  notice?: ExecNotice;
  /** Why its process snapshot cannot be restored here, as its catalog entry was loaded. */
  unrestorable?: string;
  /**
   * Whether the runtime memory budget stands down for the session until it
   * is closed, as a host restored from its checkpoint already held more than
   * it.
   */
  budgetStoodDown?: boolean;
  /**
   * When the kernel last killed the session's runtime for its memory, and when
   * it last ended otherwise with no exec running, by the monotonic clock
   * (performance.now): one that ends so again sooner than RUNTIME_ENDS_APART_MS
   * after is not started again.
   */
  memoryKilledAtMs?: number;
  endedIdleAtMs?: number;
  eventLog: EventLog;
  persistable?: boolean;
  catalogFailure?: {
    fileName: string;
    persistedSessionId?: string;
  };
  mutationTail: Promise<void>;
}

interface SubmitResult {
  sessionId: string;
  execId: string;
}

interface SessionMutationOptions {
  admittedBeforeShutdown?: boolean;
  allowClosed?: boolean;
}

interface InternalExecOptions {
  emitActors: boolean;
  commitCheckpoint: boolean;
  checkpoint?: RuntimeCheckpointSnapshot | null;
}

export interface SessionCreatePolicy {
  durabilityMode: DurabilityMode;
  bootstrapCode?: string;
  initialCheckpoint?: unknown;
}

export interface SessionManagerOptions extends RetentionPolicy {
  defaultCols: number;
  defaultRows: number;
  /** The environment's snapshotter unless given; null for none. */
  processSnapshotter?: ProcessSnapshotter | null;
  /**
   * Whether an actor's client is still there; every actor is unless given. A
   * controller lease whose actor is gone may be taken over, and does not keep
   * its session from eviction.
   */
  isActorLive?: (actorId: string) => boolean;
  /**
   * How long until a live actor whose client has no connection open, and is
   * only within its reconnect grace, is gone; 0 for one that is connected or
   * gone. Taking over such an actor's lease waits this long, so a client
   * replacing one that just vanished is not refused for a few seconds.
   */
  actorReconnectWindowMs?: (actorId: string) => number;
  resolveCreatePolicy?: (request: {
    actorId: string;
    runtimeId: RuntimeId;
    title: string;
    cwd: string;
    role: SessionRole;
  }) => SessionCreatePolicy;
  /**
   * How much more a session's host may come to hold of its own than it held
   * as it started, or was restored, once an exec has ended, by runtime: one
   * that holds more is started again, from the session's checkpoint, or
   * afresh where none was committed, its next exec told why
   * (RuntimeMemoryBudget).
   */
  runtimeMemoryBudget?: RuntimeMemoryBudget;
  /**
   * What the host `pid` holds of its own, in bytes, as hostAnonymousBytes
   * says unless given; undefined where it cannot be told.
   */
  hostMemoryBytes?: (pid: number) => number | undefined;
  /**
   * Whether a runtime that can reads the session's committed checkpoint only
   * as an exec reads it, and commits none where an exec left it as committed
   * (PrepareExecInput.checkpointReuse).
   */
  checkpointReuse?: boolean;
}

/**
 * The runtime memory budget, in bytes, 0 for none: for the runtimes whose
 * host keeps something of every cell it runs (RuntimeAdapter.keepsOfEachCell),
 * DEFAULT_RUNTIME_MEMORY_BUDGET_BYTES unless given; for every runtime, where
 * given; and for each runtime named, which comes before both. A runtime it does
 * not cover has none: a host that holds much, as a Python session holding a
 * model does, holds it as its user means it to.
 */
export interface RuntimeMemoryBudget {
  keeping?: number;
  all?: number;
  runtimes?: Partial<Record<RuntimeId, number>>;
}

/** The runtime memory budget of a server that is told none: 2 GiB. */
export const DEFAULT_RUNTIME_MEMORY_BUDGET_BYTES = 2 * 1024 ** 3;

/**
 * How long after the kernel killed a session's runtime for its memory one it
 * kills again is not started again, its session quarantined instead, and the
 * same of one that ended otherwise with no exec running: a runtime that ends
 * as it comes back, or at once after, would otherwise be started again without
 * end. One that an exec ends is started again however often, as each takes a
 * client to ask for it.
 */
export const RUNTIME_ENDS_APART_MS = 60_000;

/** `bytes` in MiB, whole, as the budget's reports say them. */
function mebibytes(bytes: number): string {
  return `${Math.round(bytes / 1024 ** 2)} MiB`;
}

/** The budget `budget` gives the runtime of `adapter`, in bytes, 0 for none. */
export function runtimeMemoryBudgetOf(
  budget: RuntimeMemoryBudget | undefined,
  adapter: Pick<RuntimeAdapter, "runtimeId" | "keepsOfEachCell">,
): number {
  return (
    budget?.runtimes?.[adapter.runtimeId] ??
    budget?.all ??
    (adapter.keepsOfEachCell === undefined
      ? 0
      : (budget?.keeping ?? DEFAULT_RUNTIME_MEMORY_BUDGET_BYTES))
  );
}

function validateTerminalDimension(name: string, value: number): void {
  if (!Number.isSafeInteger(value) || value < 1 || value > 65_535) {
    throw new Error(`${name} must be an integer between 1 and 65535`);
  }
}

export function validateSessionManagerOptions(
  options: SessionManagerOptions,
): void {
  validateRetentionPolicy(options);
  const budget = options.runtimeMemoryBudget;
  for (const bytes of [
    budget?.keeping,
    budget?.all,
    ...Object.values(budget?.runtimes ?? {}),
  ]) {
    if (bytes !== undefined && (!Number.isSafeInteger(bytes) || bytes < 0)) {
      throw new Error(
        "a runtime memory budget must be a whole number of bytes, 0 or more",
      );
    }
  }
  for (const [name, value] of [
    ["defaultCols", options.defaultCols],
    ["defaultRows", options.defaultRows],
  ] as const) {
    validateTerminalDimension(name, value);
  }
}

const execFile = promisify(execFileCallback);

const PTY_DELTA_MAX_BYTES = 64 * 1024;
// How long a fresh start waits for the hosts of the server before it, which
// it kills, to stop mapping their scratch files, and how often it looks.
const ENDED_HOSTS_WAIT_MS = 10_000;
const ENDED_HOSTS_POLL_MS = 50;
// How long a runtime restored from a process snapshot has to answer a probe.
const PROBE_TIMEOUT_MS = 30_000;
/** How long a process snapshot only another version of bayma can restore is kept for it (keepsUnrestorable): a week, as its images take tens of MB or more. */
const UNRESTORABLE_KEPT_MS = 7 * 24 * 60 * 60_000;
// How long a runtime has to collect its garbage as a save that ends the
// sandbox is taken, which its host bounds: Bun collects a session that worked
// on 200 MiB in some 75 ms.
const GARBAGE_COLLECTION_TIMEOUT_MS = 5_000;

/**
 * What an exec is told of how its session came back, told `earlier` and now
 * `notice`: a sandbox's latest restore, unless the session lost more than a
 * restore of the sandbox loses.
 */
function noticeAfter(
  earlier: ExecNotice | undefined,
  notice: ExecNotice,
): ExecNotice {
  return earlier === undefined || earlier.returnedFrom === "sandbox_snapshot"
    ? notice
    : earlier;
}

function execFailed(record: ExecRecord): boolean {
  return record.status === "error";
}

/** Note what the server's operator should know of, in its log. */
function report(
  message: string,
  session?: Parameters<typeof sessionAttributes>[0],
): void {
  reportLine(`bayma: ${message}`, session ? sessionAttributes(session) : {});
}

/**
 * Removes `path`, as removeTree does, saying what it could not remove, of
 * `what`, in the server's log: a cleanup's failure never stops the server.
 */
function removeOrReport(
  path: string,
  what: string,
  session?: Parameters<typeof sessionAttributes>[0],
): void {
  const failure = removeTree(path);
  if (failure)
    report(
      `could not remove ${path}, ${what}: ${failureMessage(failure)}`,
      session,
    );
}

/**
 * The server holds its stop for a save of its sandbox (../mcp/held-stop.ts),
 * and takes no new session and no new exec until it lets the stop go.
 */
export class ServerStopping extends Error {
  override readonly name = "ServerStopping";
}

export class SessionManager {
  private readonly sessions = new Map<string, SessionEntry>();
  /** Why the server takes no new session or exec, while it holds a stop. */
  private stopHeldBecause: string | undefined;
  private readonly serverEventLog = new EventLog();
  private admissionMutationTail = Promise.resolve();
  private catalogLoaded = false;
  private shuttingDown = false;
  private shutdownPromise?: Promise<void>;
  /**
   * When the server started, or the last exec of a session since closed or
   * evicted ended, whichever was later.
   */
  private removedSessionsIdleSinceMs = Date.now();
  /** Whether the server said that no process snapshot can be taken here. */
  private snapshotsUnavailableReported = false;

  private readonly registry: RuntimeRegistry;
  private readonly catalogStore: SessionCatalogStore;
  private readonly historyStore: ExecHistoryStore;
  private readonly checkpointStore: CheckpointStore;
  private readonly options: SessionManagerOptions;
  private readonly emit: SessionEventSink;
  /**
   * The state directory's generation, moved on before any change is
   * persisted (persist bumps it first) or told to a client as state: an exec
   * submitted, started or ended, an interrupt, a recycle, a session created,
   * resized, recovered, scheduled for eviction, closed or quarantined, a
   * checkpoint committed or failed, and a start of the server that is no
   * restore. What is of clients' connections alone, which a restored server
   * has again from them (controllers and observers joining, changing and
   * leaving, pressure warnings), and an exec's output, move nothing. A bump
   * that cannot reach the disk throws, and what it counts is told to no one.
   */
  private readonly generation: StateGeneration;

  constructor(
    registry: RuntimeRegistry,
    catalogStore: SessionCatalogStore,
    historyStore: ExecHistoryStore,
    checkpointStore: CheckpointStore,
    options: SessionManagerOptions,
    emit: SessionEventSink,
    generation = new StateGeneration(catalogStore.rootDir),
  ) {
    validateSessionManagerOptions(options);
    this.registry = registry;
    this.catalogStore = catalogStore;
    this.historyStore = historyStore;
    this.checkpointStore = checkpointStore;
    this.options = options;
    this.emit = emit;
    this.generation = generation;
  }

  async loadCatalog(): Promise<void> {
    if (this.catalogLoaded) {
      throw new Error("session catalog may only be loaded once");
    }
    this.catalogLoaded = true;
    // A start that is no restore: no save from before it may be restored,
    // and nothing it writes is before the state generation moves on.
    this.generation.openAfresh();
    this.generation.bump();
    const recoveredAtMs = Date.now();
    const catalog = this.catalogStore.list();
    for (const failure of catalog.failures) {
      const reason = `session catalog is unreadable: ${failure.reason}`;
      const record: SessionRecord = {
        sessionId: failure.sessionId,
        title: `Unreadable session ${failure.sessionId}`,
        cwd: this.catalogStore.rootDir,
        status: "quarantined",
        durabilityMode: "checkpointed",
        runtimeGeneration: 0,
        quarantineReason: reason,
        createdAtMs: recoveredAtMs,
        updatedAtMs: recoveredAtMs,
        observerActorIds: new Set(),
      };
      this.sessions.set(failure.sessionId, {
        record,
        history: [],
        cols: this.options.defaultCols,
        rows: this.options.defaultRows,
        recovery: {
          canRecover: false,
          hasCheckpoint: false,
          lastError: reason,
        },
        eventLog: new EventLog(),
        persistable: false,
        catalogFailure: {
          fileName: failure.catalogFileName,
          persistedSessionId: failure.persistedSessionId,
        },
        mutationTail: Promise.resolve(),
      });
    }

    for (const stored of catalog.entries) {
      if (stored.closed) {
        this.removeClosedSession(stored.sessionId);
        continue;
      }
      const metadata = {
        ...stored,
        processSnapshot: stored.processSnapshot,
      };
      const unrestorable = this.unrestorable(stored);
      if (unrestorable && !this.keepsUnrestorable(stored, unrestorable))
        metadata.processSnapshot = undefined;
      let history: ExecRecord[] = [];
      let historyFailure: string | undefined;
      try {
        history = reconcileOrphanedExecs(
          this.historyStore.read(metadata.sessionId),
          recoveredAtMs,
        ).history;
      } catch (error) {
        historyFailure = `session history is unreadable: ${
          error instanceof Error ? error.message : String(error)
        }`;
      }
      const checkpointRead = this.checkpointStore.inspect(metadata.sessionId);
      const checkpoint = checkpointRead.checkpoint;
      const normalized = historyFailure
        ? {
            ...metadata,
            status: "quarantined" as const,
            quarantineReason: historyFailure,
            closed: false,
          }
        : // A session with a process snapshot needs its checkpoint only if
          // the snapshot does not restore, and finds it unreadable then.
          checkpointRead.failure && !metadata.processSnapshot
          ? {
              ...metadata,
              checkpointRevision: undefined,
              checkpointUpdatedAtMs: undefined,
              status: "quarantined" as const,
              quarantineReason: checkpointRead.failure,
              closed: false,
            }
          : this.normalizeCatalogEntry(metadata, checkpoint);
      if (normalized.closed) {
        this.removeClosedSession(normalized.sessionId);
        continue;
      }
      const record: SessionRecord = {
        sessionId: normalized.sessionId,
        runtimeId: normalized.runtimeId,
        title: normalized.title,
        cwd: normalized.cwd,
        status: normalized.status,
        durabilityMode: normalized.durabilityMode,
        bootstrapCode: normalized.bootstrapCode,
        checkpointRevision: normalized.checkpointRevision,
        checkpointUpdatedAtMs: normalized.checkpointUpdatedAtMs,
        runtimeGeneration: normalized.runtimeGeneration,
        quarantineReason: normalized.quarantineReason,
        createdAtMs: normalized.createdAtMs,
        updatedAtMs: normalized.updatedAtMs,
        observerActorIds: new Set(),
        // A quarantined session comes back from nothing.
        processSnapshot:
          normalized.status === "quarantined"
            ? undefined
            : normalized.processSnapshot,
      };
      const recovery = this.buildRecoveryState(record, checkpoint);
      const entry: SessionEntry = {
        record,
        history,
        cols: normalized.cols,
        rows: normalized.rows,
        recovery,
        unrestorable: unrestorable?.reason,
        eventLog: new EventLog(),
        persistable: historyFailure === undefined,
        mutationTail: Promise.resolve(),
      };
      if (entry.persistable) {
        this.persist(entry);
      }
      this.sessions.set(record.sessionId, entry);
    }
    // Cleanups, which say what they could not do and never stop the start.
    try {
      this.sweepSessionDirectories();
    } catch (error) {
      report(
        `could not sweep the sessions' directories: ${failureMessage(error)}`,
      );
    }
    await this.reservePidsForSnapshots();
    // What the hosts of the server before left in the scratch directories of
    // sessions with no process snapshot goes, which a save the generation
    // matched before the bump above may have mapped.
    try {
      await this.removeScratchOfEndedHosts();
    } catch (error) {
      report(
        `could not empty the scratch directories of the sessions the server before left: ${failureMessage(error)}`,
      );
    }
  }

  /**
   * Empties the scratch directories of the sessions with no process
   * snapshot to restore of what the hosts of the servers before this one
   * left there, as this server starts afresh and runs no host yet; a
   * snapshot's processes map what they left, and their restore needs it.
   * Their server ended, so they end too, as they read their input's end; one
   * of this server's user that maps a file of any session's scratch
   * meanwhile, as a Go host maps its session's plugins, is killed first, and
   * said so: none goes on mapping what is removed, which a save would then
   * hold whole, and a process snapshot's restore makes processes of its own.
   */
  private async removeScratchOfEndedHosts(): Promise<void> {
    const root = join(this.catalogStore.rootDir, "scratch");
    let sessionIds: string[];
    try {
      // A session's scratch is a directory; anything else there is no
      // session's, and left as it is.
      sessionIds = readdirSync(root, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name);
    } catch {
      return;
    }
    let mounts = "";
    try {
      mounts = readFileSync("/proc/mounts", "utf8");
    } catch {}
    const hidepid = procHidepid(mounts);
    if (hidepid !== null)
      report(
        `/proc is mounted with hidepid=${hidepid}, so the hosts of the server before this one are seen only where they are of its user`,
      );
    const deadline = Date.now() + ENDED_HOSTS_WAIT_MS;
    for (;;) {
      const mapping = await processesMapping([realpathSync(root)]);
      if (mapping.length === 0) break;
      if (Date.now() > deadline) {
        report(
          `processes ${mapping.map(({ pid }) => pid).join(", ")} still map files of sessions' scratch directories after ${ENDED_HOSTS_WAIT_MS} ms, which are removed beneath them`,
        );
        break;
      }
      for (const found of mapping) {
        if (await killIfStill(found))
          report(
            `killed process ${found.pid} (${found.cmdline}), a host of the server before this one, which still mapped files of a session's scratch directory`,
          );
      }
      await sleep(ENDED_HOSTS_POLL_MS);
    }
    for (const sessionId of sessionIds) {
      if (this.sessions.get(sessionId)?.record.processSnapshot !== undefined)
        continue;
      const directory = join(root, sessionId);
      let names: string[];
      try {
        names = readdirSync(directory);
      } catch (error) {
        report(
          `could not read ${directory}, the scratch directory of session ${sessionId}: ${failureMessage(error)}`,
        );
        continue;
      }
      for (const name of names)
        removeOrReport(
          join(directory, name),
          `which a host of the server before left in session ${sessionId}'s scratch directory`,
        );
    }
  }

  /**
   * Removes what the host of `handle`, which has ended, left in the session's
   * scratch directory that a save may map (RuntimeTransport.endedHostFiles),
   * once the state generation has moved on past every such save; what a
   * process maps still, as a host that is still exiting, stays, for the
   * session's close or a fresh start.
   */
  private async removeEndedHostFiles(
    session: SessionEntry,
    handle: TransportSessionHandle,
  ): Promise<void> {
    const left =
      this.transport(session).endedHostFiles?.(
        this.scratchDir(session.record.sessionId),
        handle,
      ) ?? [];
    for (const path of left) {
      try {
        if ((await processesMapping([realpathSync(path)])).length > 0) continue;
        const failure = removeTree(path);
        if (failure) throw failure;
      } catch (error) {
        report(
          `could not remove ${path}, which an ended host of session ${session.record.sessionId} left: ${failureMessage(error)}`,
          session.record,
        );
      }
    }
  }

  /** The directory a session keeps its scratch files in, as long as it lives. */
  private scratchDir(sessionId: string): string {
    return join(this.catalogStore.rootDir, "scratch", sessionId);
  }

  /** The directory a session's process snapshot is dumped into. */
  private snapshotDir(sessionId: string): string {
    return join(this.catalogStore.rootDir, "snapshots", sessionId);
  }

  /**
   * Why a stored session's process snapshot cannot be restored by this
   * server, which says so; undefined where it can, or there is none.
   */
  private unrestorable(entry: SessionCatalogEntry): Unrestorable | undefined {
    const snapshot = entry.processSnapshot;
    if (!snapshot) return undefined;
    const { sessionId, runtimeId } = entry;
    const { snapshots } = this.registry.get(runtimeId).transport;
    const unrestorable = snapshots
      ? snapshots.unrestorable(
          snapshot,
          ofThisRuntime(
            snapshot,
            this.snapshotDir(sessionId),
            runtimeId,
            payloadRuntimeDigest(runtimeId),
          ),
        )
      : {
          reason: "this server cannot restore process snapshots",
          elsewhere: false,
        };
    if (unrestorable)
      report(
        `session ${sessionId}'s process snapshot cannot be restored: ${unrestorable.reason}`,
        entry,
      );
    return unrestorable;
  }

  /**
   * Whether a snapshot this server cannot restore is kept all the same, for
   * the bayma that took it to restore where it takes this one's place again:
   * until its session next runs, which comes back from its checkpoint, or for
   * UNRESTORABLE_KEPT_MS after it was taken.
   */
  private keepsUnrestorable(
    { processSnapshot }: SessionCatalogEntry,
    { elsewhere }: Unrestorable,
  ): boolean {
    return (
      elsewhere &&
      processSnapshot !== undefined &&
      Date.now() - processSnapshot.createdAtMs < UNRESTORABLE_KEPT_MS
    );
  }

  /**
   * Remove the scratch and image directories no session owns any more, and
   * the snapshot directories of no stored snapshot.
   */
  private sweepSessionDirectories(): void {
    const exists = (session: SessionEntry | undefined) => session !== undefined;
    const owners: [string, (session: SessionEntry | undefined) => boolean][] = [
      [join(this.catalogStore.rootDir, "scratch"), exists],
      [
        join(this.catalogStore.rootDir, "snapshots"),
        (session) => session?.record.processSnapshot !== undefined,
      ],
      [this.historyStore.imagesDir, exists],
    ];
    for (const [root, owns] of owners) {
      let entries: string[];
      try {
        entries = readdirSync(root);
      } catch {
        continue;
      }
      for (const sessionId of entries) {
        if (!owns(this.sessions.get(sessionId)))
          removeOrReport(
            join(root, sessionId),
            `the directory of session ${sessionId}, which no session owns`,
          );
      }
    }
  }

  /**
   * A snapshot restores its tree at the PIDs it had, so before this server
   * starts anything, its PID counter moves past the stored snapshots' it is
   * near, within PID_ADVANCE_BUDGET, round its wrap where they lie behind it:
   * nothing started from now on can take a PID one of them needs. One
   * further ahead is left, as the counter takes as long to climb to it as it
   * took the server before, and no start waits that long: it restores while
   * its PIDs stay free, and else from its checkpoint (pidReservation).
   */
  private async reservePidsForSnapshots(): Promise<void> {
    const snapshots = [...this.sessions.values()].flatMap(
      (session) =>
        (session.unrestorable === undefined &&
          session.record.processSnapshot) ||
        [],
    );
    const snapshotter = this.snapshotter();
    if (snapshots.length === 0 || !snapshotter) return;
    const counter = await run(snapshotter.counter);
    if (Option.isNone(counter)) {
      report(
        "process snapshots may not restore: this PID namespace's PID counter cannot be read, so it is moved past none of their PIDs",
      );
      return;
    }
    const { advance, beyond } = pidReservation(counter.value, snapshots);
    if (Option.isSome(beyond)) {
      report(
        `${beyond.value.count} process snapshot(s) lie further ahead of the PID counter than a start moves it, ${PID_ADVANCE_BUDGET} PIDs, the nearest ${beyond.value.nearest} PIDs ahead: each restores while its PIDs stay free, and else from its checkpoint`,
      );
    }
    if (Option.isNone(advance)) return;
    const { past, wrapping } = advance.value;
    try {
      await run(snapshotter.advancePast(past, { wrapping }));
    } catch (error) {
      // A restore that then finds a PID taken fails, and its session comes
      // back from its checkpoint instead.
      report(`process snapshots may not restore: ${failureMessage(error)}`);
    }
  }

  private snapshotter(): ProcessSnapshotter | null {
    return this.options.processSnapshotter !== undefined
      ? this.options.processSnapshotter
      : processSnapshotter();
  }

  /** The runtimes this engine hosts, in canonical order. */
  runtimeIds(): RuntimeId[] {
    return this.registry.runtimeIds();
  }

  list(): SessionSummary[] {
    return [...this.sessions.values()].map((session) =>
      this.toSummary(session),
    );
  }

  detail(sessionId: string): SessionDetail {
    const session = this.requireSession(sessionId);
    return this.toDetail(session);
  }

  execs(sessionId: string): ExecRecord[] {
    return this.requireSession(sessionId).history.map(cloneExecRecord);
  }

  exec(sessionId: string, execId: string): ExecRecord {
    return cloneExecRecord(
      this.requireExec(this.requireSession(sessionId), execId),
    );
  }

  execMessages(
    sessionId: string,
    execId: string,
    fromSeq = 1,
  ): ExecMessageRecord[] {
    return this.requireExec(this.requireSession(sessionId), execId)
      .messages.filter((message) => message.seq >= fromSeq)
      .map((message) => ({ ...message }));
  }

  /** The image an exec's message `seq` showed, with its bytes. */
  execImage(
    sessionId: string,
    execId: string,
    seq: number,
  ): ExecImage & { bytes: Buffer } {
    const message = this.requireExec(
      this.requireSession(sessionId),
      execId,
    ).messages.find((candidate) => candidate.seq === seq);
    if (!message?.image) {
      throw new Error(`exec ${execId} has no image at seq ${seq}`);
    }
    return {
      ...message.image,
      bytes: this.historyStore.readImage(sessionId, message.messageId),
    };
  }

  events(sessionId: string, fromSeq = 1): SessionEventRecord[] {
    return this.requireSession(sessionId).eventLog.since(fromSeq);
  }

  serverEvents(fromSeq = 1): SessionEventRecord[] {
    return this.serverEventLog.since(fromSeq);
  }

  /**
   * How many execs clients submitted are running and queued in every
   * session, and since when none has been. An exec counts from its
   * submission to its end, whether or not a call still waits on it; bayma's
   * own, which probe and recover sessions, are not counted.
   */
  execActivity(): ExecActivity {
    const running: ExecActivity["running"] = [];
    let execsQueued = 0;
    let idleSinceMs = this.removedSessionsIdleSinceMs;
    for (const { record: session, history } of this.sessions.values()) {
      // A session runs its execs one at a time in the order they came, so
      // those that have not ended are the last of its history.
      for (let index = history.length - 1; index >= 0; index -= 1) {
        const record = history[index]!;
        if (!isPendingExec(record)) {
          idleSinceMs = Math.max(idleSinceMs, record.finishedAtMs ?? 0);
          break;
        }
        if (record.status === "running") {
          running.push({ sessionId: session.sessionId, execId: record.execId });
        } else execsQueued += 1;
      }
    }
    return {
      execsRunning: running.length,
      execsQueued,
      running,
      idleSinceMs: running.length + execsQueued > 0 ? null : idleSinceMs,
      generation: this.generation.current,
    };
  }

  checkpoint(sessionId: string): SessionCheckpoint | null {
    return this.checkpointStore.read(sessionId);
  }

  recoveryState(sessionId: string): RecoveryState {
    return { ...this.requireSession(sessionId).recovery };
  }

  async create(
    actorId: string,
    title: string,
    cwd: string,
    role: SessionRole = "controller",
    runtimeId: RuntimeId = this.registry.onlyRuntimeId(),
  ): Promise<SessionSummary> {
    return this.createWithPolicy(
      actorId,
      title,
      cwd,
      this.resolveCreatePolicy(actorId, runtimeId, title, cwd, role),
      role,
      runtimeId,
    );
  }

  async createWithPolicy(
    actorId: string,
    title: string,
    cwd: string,
    policy: SessionCreatePolicy,
    role: SessionRole = "controller",
    runtimeId: RuntimeId = this.registry.onlyRuntimeId(),
  ): Promise<SessionSummary> {
    this.assertStopNotHeld();
    return this.withAdmissionMutation(() =>
      this.createWithPolicyUnlocked(
        actorId,
        runtimeId,
        title,
        cwd,
        policy,
        role,
      ),
    );
  }

  private async createWithPolicyUnlocked(
    actorId: string,
    runtimeId: RuntimeId,
    title: string,
    cwd: string,
    policy: SessionCreatePolicy,
    role: SessionRole,
  ): Promise<SessionSummary> {
    const sessionId = this.allocateSessionId();
    await this.makeRoomIfNeeded();
    const { durabilityMode, bootstrapCode, initialCheckpoint } = policy;

    const createdAtMs = Date.now();
    const record: SessionRecord = {
      sessionId,
      runtimeId,
      title,
      cwd,
      status: "recovering",
      durabilityMode,
      bootstrapCode,
      runtimeGeneration: 0,
      createdAtMs,
      updatedAtMs: createdAtMs,
      controllerActorId: role === "controller" ? actorId : undefined,
      observerActorIds: role === "observer" ? new Set([actorId]) : new Set(),
    };
    const entry: SessionEntry = {
      record,
      history: [],
      cols: this.options.defaultCols,
      rows: this.options.defaultRows,
      recovery: {
        canRecover: false,
        hasCheckpoint: false,
      },
      eventLog: new EventLog(),
      mutationTail: Promise.resolve(),
    };
    let releaseInitialization: () => void = () => {};
    entry.mutationTail = new Promise<void>((resolve) => {
      releaseInitialization = resolve;
    });
    this.sessions.set(sessionId, entry);

    try {
      if (
        durabilityMode === "checkpointed" &&
        initialCheckpoint !== undefined
      ) {
        this.commitCheckpointValue(entry, initialCheckpoint, runtimeId);
      }
      await this.spawnRuntime(entry, "create");
      entry.record.status = "live_idle";
      this.touchSession(entry);
      this.persist(entry);
    } catch (error) {
      const reason = failureDetail(error);
      if (durabilityMode === "checkpointed") {
        await this.quarantineSession(entry, reason);
      } else {
        const cleanupFailures: unknown[] = [];
        try {
          await this.stopRuntime(entry);
        } catch (cleanupError) {
          cleanupFailures.push(cleanupError);
        }
        try {
          this.removePersistedSession(sessionId);
        } catch (cleanupError) {
          cleanupFailures.push(cleanupError);
        } finally {
          this.sessions.delete(sessionId);
        }
        if (cleanupFailures.length > 0) {
          throw aggregateFailure(
            `failed to create and clean up session ${sessionId}`,
            [error, ...cleanupFailures],
          );
        }
      }
      throw error;
    } finally {
      releaseInitialization();
    }
    this.emitToActors(this.actorRecipients(entry.record), {
      type: "session/started",
      sessionId,
      status: entry.record.status,
    });
    this.emitToActors(this.actorRecipients(entry.record), {
      type: "session/actorJoined",
      sessionId,
      role,
      actorId,
    });
    return this.toSummary(entry);
  }

  async attach(
    sessionId: string,
    actorId: string,
    role: SessionRole,
  ): Promise<SessionSummary> {
    if (role === "controller") {
      // A controller whose client just lost its connections may reconnect;
      // wait out its window rather than refuse, outside the session's lock.
      // If it reconnects meanwhile, its lease stays its own.
      const holder = this.sessions.get(sessionId)?.record.controllerActorId;
      const windowMs =
        holder && holder !== actorId
          ? (this.options.actorReconnectWindowMs?.(holder) ?? 0)
          : 0;
      if (windowMs > 0) await sleepRunning(windowMs);
    }
    return this.withSessionMutation(sessionId, async (session) => {
      if (role === "controller") {
        const holder = this.liveController(session.record);
        if (holder && holder !== actorId) {
          throw new Error("controller lease already held");
        }
        session.record.observerActorIds.delete(actorId);
        session.record.controllerActorId = actorId;
        this.emitToActors(this.actorRecipients(session.record), {
          type: "session/controllerChanged",
          sessionId,
          actorId,
        });
      } else {
        if (session.record.controllerActorId === actorId) {
          throw new Error("controller actor cannot also attach as an observer");
        }
        session.record.observerActorIds.add(actorId);
      }
      this.touchSession(session);
      this.emitToActors(this.actorRecipients(session.record), {
        type: "session/actorJoined",
        sessionId,
        role,
        actorId,
      });
      return this.toSummary(session);
    });
  }

  async detach(sessionId: string, actorId: string): Promise<SessionSummary> {
    return this.withSessionMutation(sessionId, async (session) => {
      if (session.record.controllerActorId === actorId) {
        session.record.controllerActorId = undefined;
        this.emitToActors(this.actorRecipients(session.record), {
          type: "session/controllerChanged",
          sessionId,
        });
      }
      session.record.observerActorIds.delete(actorId);
      this.touchSession(session);
      this.emitToActors(this.actorRecipients(session.record), {
        type: "session/actorLeft",
        sessionId,
        actorId,
      });
      return this.toSummary(session);
    });
  }

  async recoverSession(
    sessionId: string,
    actorId: string,
  ): Promise<SessionSummary> {
    return this.withAdmissionMutation(() =>
      this.withSessionMutation(
        sessionId,
        async (session) => {
          this.assertController(session.record, actorId);
          if (!session.runtime) await this.makeRoomIfNeeded();
          await this.ensureRuntime(session);
          return this.toSummary(session);
        },
        { admittedBeforeShutdown: true },
      ),
    );
  }

  async setBootstrap(
    sessionId: string,
    actorId: string,
    bootstrapCode?: string,
  ): Promise<SessionSummary> {
    return this.withSessionMutation(sessionId, async (session) => {
      this.assertController(session.record, actorId);
      const previousBootstrapCode = session.record.bootstrapCode;
      const previousRecovery = session.recovery;
      const previousUpdatedAtMs = session.record.updatedAtMs;
      const checkpointRead = this.checkpointStore.inspect(sessionId);
      if (checkpointRead.failure) {
        throw new Error(checkpointRead.failure);
      }
      if (checkpointRead.checkpoint) {
        assertRuntimeCheckpointCompatible(
          this.adapter(session),
          checkpointRead.checkpoint,
        );
      }
      session.record.bootstrapCode = bootstrapCode;
      this.touchSession(session);
      session.recovery = this.buildRecoveryState(
        session.record,
        checkpointRead.checkpoint,
      );
      try {
        this.persist(session);
      } catch (error) {
        session.record.bootstrapCode = previousBootstrapCode;
        session.record.updatedAtMs = previousUpdatedAtMs;
        session.recovery = previousRecovery;
        throw error;
      }
      return this.toSummary(session);
    });
  }

  async resize(
    sessionId: string,
    actorId: string,
    cols: number,
    rows: number,
  ): Promise<SessionSummary> {
    validateTerminalDimension("cols", cols);
    validateTerminalDimension("rows", rows);
    return this.withSessionMutation(sessionId, async (session) => {
      this.assertController(session.record, actorId);
      try {
        const runtime = session.runtime;
        if (runtime) {
          await this.transport(session).resize(runtime.handle, { cols, rows });
          if (session.runtime !== runtime) {
            throw new Error(
              session.record.quarantineReason ??
                "runtime changed while resize was in flight",
            );
          }
        }
        session.cols = cols;
        session.rows = rows;
        this.touchSession(session);
        this.persist(session);
      } catch (error) {
        await this.quarantineSession(
          session,
          `session resize failed: ${failureDetail(error)}`,
        );
        throw error;
      }
      return this.toSummary(session);
    });
  }

  async submitExec(
    sessionId: string,
    actorId: string,
    code: string,
  ): Promise<SubmitResult> {
    this.assertStopNotHeld();
    return this.withAdmissionMutation(() =>
      this.withSessionMutation(
        sessionId,
        async (session) => {
          this.assertController(session.record, actorId);
          if (!session.runtime) await this.makeRoomIfNeeded();
          await this.ensureRuntime(session);
          const execId = this.allocateExecId(session);

          const record: ExecRecord = {
            execId,
            code,
            status: "queued",
            submittedAtMs: Math.max(
              Date.now(),
              session.history.at(-1)?.submittedAtMs ?? 0,
            ),
            messages: [],
          };
          if (session.notice) record.notice = session.notice;
          session.notice = undefined;
          rememberSubmission(record);
          session.history.push(record);
          this.touchSession(session);
          session.runtime!.queue.push(record);
          try {
            this.persist(session);
          } catch (error) {
            await this.quarantineSession(
              session,
              `exec submission persistence failed: ${failureDetail(error)}`,
            );
            throw error;
          }
          void this.drainExecQueue(session);
          return { sessionId, execId };
        },
        { admittedBeforeShutdown: true },
      ),
    );
  }

  async resetToCheckpoint(
    sessionId: string,
    actorId: string,
  ): Promise<SessionSummary> {
    return this.withAdmissionMutation(() =>
      this.withSessionMutation(
        sessionId,
        async (session) => {
          this.assertController(session.record, actorId);
          if (session.record.durabilityMode !== "checkpointed") {
            throw new Error(
              "reset to checkpoint requires a checkpointed session",
            );
          }
          this.requireCompatibleCheckpoint(sessionId);
          if (!session.runtime) await this.makeRoomIfNeeded();
          await this.recycleRuntime(session, "reset to checkpoint");
          return this.toSummary(session);
        },
        { admittedBeforeShutdown: true },
      ),
    );
  }

  async interrupt(sessionId: string, actorId: string): Promise<SessionSummary> {
    return this.withSessionMutation(sessionId, async (session) => {
      this.assertController(session.record, actorId);
      const active = session.runtime?.activeExec;
      if (!active || !session.runtime) return this.toSummary(session);
      const runtime = session.runtime;

      let interruptMode: "soft" | "recycle";
      try {
        active.capture.completionStatus = "interrupted";
        interruptMode = await this.transport(session).interrupt(runtime.handle);
        if (session.runtime !== runtime) {
          throw new Error(
            session.record.quarantineReason ??
              "runtime changed while interrupt was in flight",
          );
        }
        if (runtime.activeExec !== active) return this.toSummary(session);
        this.finalizeInterruptedExec(session, active.record.execId);
      } catch (error) {
        await this.quarantineSession(
          session,
          `session interrupt failed: ${failureDetail(error)}`,
        );
        throw error;
      }
      if (interruptMode === "recycle") {
        this.tellNextExec(session, {
          returnedFrom: "interrupt",
          restart: this.restartOf(session),
        });
        await this.recycleRuntime(session, "interrupt", {
          allowFresh: true,
        });
      } else {
        session.record.status = "live_idle";
        this.touchSession(session);
        this.persist(session);
        this.emitToActors(this.actorRecipients(session.record), {
          type: "session/statusChanged",
          sessionId,
          status: "live_idle",
          reason: "interrupted",
        });
      }
      return this.toSummary(session);
    });
  }

  async close(sessionId: string, actorId: string): Promise<SessionSummary> {
    return this.withSessionMutation(
      sessionId,
      async (session) => {
        this.assertController(session.record, actorId);
        await this.stopRuntime(session, "controller_request");
        return this.finalizeSessionRemoval(session, "closed");
      },
      { allowClosed: true },
    );
  }

  async releaseActor(actorId: string): Promise<void> {
    for (const sessionId of [...this.sessions.keys()]) {
      try {
        await this.withSessionMutation(sessionId, async (session) => {
          const wasController = session.record.controllerActorId === actorId;
          const wasObserver = session.record.observerActorIds.delete(actorId);
          if (wasController) {
            session.record.controllerActorId = undefined;
            this.emitToActors(this.actorRecipients(session.record), {
              type: "session/controllerChanged",
              sessionId: session.record.sessionId,
            });
          }
          if (wasController || wasObserver) {
            this.touchSession(session);
          }
        });
      } catch (error) {
        if (this.sessions.has(sessionId)) throw error;
      }
    }
  }

  /**
   * Waits until what every session committed, its state and the files of
   * the directory it works in, is on storage: the sandbox bayma runs in is
   * about to be saved, and if the save cannot be restored, its sessions come
   * back from what storage holds. Checkpoints commit as their execs end, so
   * none is ever half-written while this runs.
   */
  async syncToStorage(): Promise<void> {
    const directories = [
      this.catalogStore.rootDir,
      ...new Set(
        [...this.sessions.values()].map((session) => session.record.cwd),
      ),
    ].filter((directory) => existsSync(directory));
    await execFile("sync", ["--file-system", ...directories]);
  }

  /**
   * Has the runtime of each live session that waits at its prompt collect
   * its garbage, where its transport can (RuntimeTransport.collectGarbage),
   * as a save that ends the sandbox is about to take what it holds: how many
   * did. One that runs an exec is left as it is, as no exec starts while the
   * server is saved, and one that fails to, or does not within
   * GARBAGE_COLLECTION_TIMEOUT_MS, is said and left: the save goes on.
   */
  async collectGarbage(): Promise<number> {
    const collected = await Promise.all(
      [...this.sessions.values()].map(async (session) => {
        const runtime = session.runtime;
        if (
          !runtime ||
          session.record.status !== "live_idle" ||
          runtime.activeExec ||
          runtime.ended
        )
          return false;
        const transport = this.transport(session);
        if (!transport.collectGarbage) return false;
        try {
          await transport.collectGarbage(
            runtime.handle,
            GARBAGE_COLLECTION_TIMEOUT_MS,
          );
          return true;
        } catch (error) {
          report(
            `session ${session.record.sessionId}'s ${this.adapter(session).runtimeId} runtime did not collect its garbage before the save: ${failureMessage(error)}`,
            session.record,
          );
          return false;
        }
      }),
    );
    return collected.filter(Boolean).length;
  }

  /**
   * What a save of the sandbox now catches, as the server is saved: the
   * state generation, which the save may be restored at only while it is
   * the one on the disk, and the execs running, which none joins while the
   * server is saved. It is the state directory's last-save.json too, for a
   * host that reads it there after its save.
   */
  sandboxSaving(): SandboxSave {
    // A server whose generation is stale, restored from a save the state
    // directory moved on from, says nothing of a save over what is newer.
    this.generation.assertCurrent();
    const caught: SandboxSave = {
      generation: this.generation.current,
      running: this.execActivity().running,
    };
    writeLastSave(this.catalogStore.rootDir, caught);
    return caught;
  }

  /**
   * Refuses the restore of the sandbox, throwing SandboxSaveOutlived, where
   * the state generation on the disk is no longer the one the save caught, or
   * cannot be read, as the state directory has moved on since the save.
   */
  assertSandboxRestorable(): void {
    let onDisk: number;
    try {
      onDisk = readStateGeneration(this.catalogStore.rootDir);
    } catch (error) {
      throw new SandboxSaveOutlived(
        `the state generation cannot be read, so this save may be one the state directory has moved on from: ${failureMessage(error)}`,
      );
    }
    if (onDisk !== this.generation.current) {
      throw new SandboxSaveOutlived(
        `the state directory has moved on since this save: its generation is ${onDisk}, and was ${this.generation.current} as the sandbox was saved`,
      );
    }
  }

  /**
   * Tells each live session it came back whole with the sandbox bayma runs
   * in, restored from a snapshot taken at `snapshotAtMs`, stopped before as
   * `stopReason` says, where its host said why: through the exec it
   * is running or runs next, which a client still waits on, or else the next
   * it runs. A restore after one told of earlier tells of itself instead; a
   * session told it came back from its checkpoint, or its process snapshot,
   * keeps what it was told.
   */
  sandboxRestored(snapshotAtMs: number, stopReason?: string): void {
    const notice: ExecNotice = {
      returnedFrom: "sandbox_snapshot",
      snapshotAtMs,
      ...(stopReason === undefined ? {} : { stopReason }),
    };
    const failures: unknown[] = [];
    for (const session of this.sessions.values()) {
      if (!session.runtime) continue;
      const pending = session.history.find(isPendingExec);
      if (!pending) {
        session.notice = noticeAfter(session.notice, notice);
        continue;
      }
      pending.notice = noticeAfter(pending.notice, notice);
      try {
        this.persist(session);
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length > 0) {
      throw aggregateFailure(
        "sessions' notices of the sandbox's restore were not persisted",
        failures,
      );
    }
  }

  shutdown(): Promise<void> {
    if (this.shutdownPromise) return this.shutdownPromise;
    this.shuttingDown = true;
    this.shutdownPromise = this.performShutdown();
    return this.shutdownPromise;
  }

  private async performShutdown(): Promise<void> {
    await this.admissionMutationTail;
    await Promise.all(
      [...this.sessions.values()].map((session) => session.mutationTail),
    );
    const failures: unknown[] = [];
    for (const session of [...this.sessions.values()]) {
      session.record.controllerActorId = undefined;
      session.record.observerActorIds.clear();
      const hadRuntime = session.runtime !== undefined;
      if (hadRuntime && !(await this.snapshotRuntime(session))) {
        try {
          await this.stopRuntime(session, "server_restart");
        } catch (error) {
          failures.push(error);
        }
      }
      if (session.record.durabilityMode === "checkpointed") {
        if (hadRuntime) {
          const checkpointRead = this.checkpointStore.inspect(
            session.record.sessionId,
          );
          const checkpoint = checkpointRead.checkpoint;
          let checkpointFailure = checkpointRead.failure;
          if (checkpoint && !checkpointFailure) {
            try {
              assertRuntimeCheckpointCompatible(
                this.adapter(session),
                checkpoint,
              );
            } catch (error) {
              checkpointFailure =
                error instanceof Error ? error.message : String(error);
            }
          }
          if (session.record.status !== "quarantined") {
            // A session comes back from its process snapshot, or from its
            // checkpoint if it cannot; one that never committed a checkpoint
            // comes back as it began.
            const lost =
              !checkpoint && session.record.checkpointRevision !== undefined
                ? "checkpoint is missing"
                : undefined;
            const failure = checkpointFailure ?? lost;
            if (failure && !session.record.processSnapshot) {
              session.record.status = "quarantined";
              session.record.quarantineReason = failure;
            } else {
              session.record.status = "suspended";
              session.record.quarantineReason = undefined;
            }
          }
          this.touchSession(session);
          session.recovery = this.buildRecoveryState(
            session.record,
            checkpoint,
          );
          try {
            this.persist(session);
          } catch (error) {
            failures.push(error);
          }
        }
      } else {
        try {
          // Before its files go: a save the generation still matches maps them.
          this.generation.bump();
          this.removePersistedSession(session.record.sessionId);
        } catch (error) {
          failures.push(error);
        } finally {
          this.sessions.delete(session.record.sessionId);
        }
      }
    }
    try {
      await this.registry.shutdown();
    } catch (error) {
      failures.push(error);
    }
    this.generation.close();
    if (failures.length > 0) {
      throw aggregateFailure("session manager shutdown failed", failures);
    }
  }

  private async withAdmissionMutation<T>(
    mutation: () => Promise<T>,
  ): Promise<T> {
    this.assertAcceptingMutations();
    const predecessor = this.admissionMutationTail;
    let release: () => void = () => {};
    this.admissionMutationTail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await predecessor;
    try {
      return await mutation();
    } finally {
      release();
    }
  }

  private async withSessionMutation<T>(
    sessionId: string,
    mutation: (session: SessionEntry) => Promise<T>,
    options: SessionMutationOptions = {},
  ): Promise<T> {
    if (!options.admittedBeforeShutdown) this.assertAcceptingMutations();
    const session = this.requireSession(sessionId);
    const predecessor = session.mutationTail;
    let release: () => void = () => {};
    session.mutationTail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await predecessor;
    try {
      if (this.sessions.get(sessionId) !== session) {
        throw new Error(`unknown session ${sessionId}`);
      }
      if (session.record.status === "closed" && !options.allowClosed) {
        throw new Error(`session ${sessionId} is closed`);
      }
      return await mutation(session);
    } finally {
      release();
    }
  }

  /**
   * The server holds its stop, for `reason`: it takes no new session and no
   * new exec until releaseStop, those running or queued carrying on.
   */
  holdStop(reason: string): void {
    this.stopHeldBecause = reason;
  }

  /** The server runs on, as before its stop was held. */
  releaseStop(): void {
    this.stopHeldBecause = undefined;
  }

  private assertStopNotHeld(): void {
    if (this.stopHeldBecause !== undefined)
      throw new ServerStopping(this.stopHeldBecause);
  }

  private assertAcceptingMutations(): void {
    if (this.shuttingDown) {
      throw new Error("session manager is shutting down");
    }
  }

  private actorRecipients(record: SessionRecord): string[] {
    return [
      ...new Set(
        [record.controllerActorId, ...record.observerActorIds].filter(
          (actorId): actorId is string => actorId !== undefined,
        ),
      ),
    ];
  }

  private emitToActors(actorIds: string[], event: SessionEvent): void {
    this.recordEvent(event);
    try {
      this.emit({ actorIds, event });
    } catch {
      // Notifications project authoritative state and never control mutations.
    }
  }

  private async makeRoomIfNeeded(): Promise<void> {
    const liveSessions = () =>
      [...this.sessions.values()]
        .filter(
          (session) => session.runtime && session.record.status !== "closed",
        )
        .map((session) => this.toSnapshot(session.record));
    let current = liveSessions();
    const nextCount = current.length + 1;

    if (shouldWarn(this.options, nextCount)) {
      const actorIds = [
        ...new Set(
          current.flatMap((snapshot) =>
            this.actorRecipients(
              this.requireSession(snapshot.sessionId).record,
            ),
          ),
        ),
      ];
      this.emitToActors(actorIds, {
        type: "session/pressureWarning",
        liveSessions: nextCount,
        maxSessions: this.options.maxSessions,
      });
    }

    while (current.length + 1 > this.options.maxSessions) {
      const victim = pickEvictionCandidate(current);
      if (!victim) {
        throw new Error("session capacity exhausted");
      }
      try {
        await this.withSessionMutation(
          victim.sessionId,
          async (session) => {
            const stillEvictable = pickEvictionCandidate([
              this.toSnapshot(session.record),
            ]);
            if (!session.runtime || !stillEvictable) return;
            this.generation.bump();
            this.emitToActors(this.actorRecipients(session.record), {
              type: "session/evictionScheduled",
              sessionId: session.record.sessionId,
              reason: "max sessions reached",
            });
            await this.stopRuntime(session);
            this.finalizeSessionRemoval(session, "evicted");
          },
          { admittedBeforeShutdown: true },
        );
      } catch (error) {
        if (this.sessions.has(victim.sessionId)) throw error;
      }
      current = liveSessions();
    }
  }

  private toSnapshot(record: SessionRecord): SessionSnapshot {
    return {
      sessionId: record.sessionId,
      createdAtMs: record.createdAtMs,
      busy: record.status === "live_busy" || record.status === "recovering",
      controllerActorId: this.liveController(record),
      status: record.status,
    };
  }

  private toSummary(session: SessionEntry): SessionSummary {
    const record = session.record;
    return {
      sessionId: record.sessionId,
      runtimeId: record.runtimeId,
      title: record.title,
      cwd: record.cwd,
      status: record.status,
      quarantineReason: record.quarantineReason,
      createdAtMs: record.createdAtMs,
      updatedAtMs: record.updatedAtMs,
      controllerActorId: record.controllerActorId,
      observerActorIds: [...record.observerActorIds],
      historyLength: session.history.length,
    };
  }

  private toDetail(session: SessionEntry): SessionDetail {
    return {
      ...this.toSummary(session),
      activeExecId: session.runtime?.activeExec?.record.execId,
      queuedExecIds:
        session.runtime?.queue.map((submission) => submission.execId) ?? [],
      latestExecId: session.history.at(-1)?.execId,
      execCount: session.history.length,
    };
  }

  private resolveCreatePolicy(
    actorId: string,
    runtimeId: RuntimeId,
    title: string,
    cwd: string,
    role: SessionRole,
  ): SessionCreatePolicy {
    return (
      this.options.resolveCreatePolicy?.({
        actorId,
        runtimeId,
        title,
        cwd,
        role,
      }) ?? {
        durabilityMode: "checkpointed",
      }
    );
  }

  /** The session's controller, unless its client is gone. */
  private liveController(record: SessionRecord): string | undefined {
    const actorId = record.controllerActorId;
    if (actorId === undefined) return undefined;
    return (this.options.isActorLive?.(actorId) ?? true) ? actorId : undefined;
  }

  private assertController(record: SessionRecord, actorId: string): void {
    if (record.controllerActorId !== actorId) {
      throw new Error("write action requires controller lease");
    }
  }

  /** The runtime a session is bound to; a session without one is unreadable state. */
  private binding(session: SessionEntry): RuntimeBinding {
    const { runtimeId } = session.record;
    if (!runtimeId) {
      throw new Error(`session ${session.record.sessionId} has no runtime`);
    }
    return this.registry.get(runtimeId);
  }

  private adapter(session: SessionEntry): RuntimeAdapter {
    return this.binding(session).adapter;
  }

  private transport(session: SessionEntry): RuntimeTransport {
    return this.binding(session).transport;
  }

  private requireSession(sessionId: string): SessionEntry {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error(`unknown session ${sessionId}`);
    return session;
  }

  private allocateExecId(session: SessionEntry): string {
    while (true) {
      const execId = createOpaqueId("exec");
      if (
        session.history.some((entry) => entry.execId === execId) ||
        session.runtime?.activeExec?.record.execId === execId ||
        session.runtime?.queue.some((queued) => queued.execId === execId)
      ) {
        continue;
      }
      return execId;
    }
  }

  private allocateSessionId(): string {
    while (true) {
      const sessionId = createOpaqueId("sess");
      if (!this.sessions.has(sessionId)) return sessionId;
    }
  }

  private requireExec(session: SessionEntry, execId: string): ExecRecord {
    const exec = session.history.find((entry) => entry.execId === execId);
    if (!exec) throw new Error(`unknown exec ${execId}`);
    return exec;
  }

  /**
   * Persists the session's history and catalog entry, the state generation
   * moved on first, as every persisted change does: a StateGenerationNotMoved
   * thrown leaves the change unpersisted, and it must not be told.
   */
  private persist(session: SessionEntry): void {
    // One whose files cannot be read is persisted no more, but what is told
    // of it, as its close, is a change all the same.
    this.generation.bump();
    if (session.persistable === false) return;
    const runtimeId = session.record.runtimeId;
    if (!runtimeId) {
      throw new Error(`session ${session.record.sessionId} has no runtime`);
    }
    session.record.updatedAtMs = Math.max(
      session.record.updatedAtMs,
      session.record.createdAtMs,
      session.record.checkpointUpdatedAtMs ?? 0,
    );
    const metadata: SessionCatalogEntry = {
      schemaVersion: SESSION_CATALOG_SCHEMA_VERSION,
      sessionId: session.record.sessionId,
      runtimeId,
      title: session.record.title,
      cwd: session.record.cwd,
      status: session.record.status,
      durabilityMode: session.record.durabilityMode,
      bootstrapCode: session.record.bootstrapCode,
      checkpointRevision: session.record.checkpointRevision,
      checkpointUpdatedAtMs: session.record.checkpointUpdatedAtMs,
      runtimeGeneration: session.record.runtimeGeneration,
      quarantineReason: session.record.quarantineReason,
      createdAtMs: session.record.createdAtMs,
      updatedAtMs: session.record.updatedAtMs,
      closed: session.record.status === "closed",
      cols: session.runtime?.handle.cols ?? session.cols,
      rows: session.runtime?.handle.rows ?? session.rows,
      processSnapshot: session.record.processSnapshot,
    };
    // Durable history is the source for orphan reconciliation. Persist it first so a
    // catalog-write crash can only leave recoverable, already-terminal history behind.
    this.historyStore.write(session.record.sessionId, session.history);
    this.catalogStore.write(metadata);
  }

  private normalizeCatalogEntry(
    entry: SessionCatalogEntry,
    checkpoint: SessionCheckpoint | null,
  ): SessionCatalogEntry {
    const alignedEntry: SessionCatalogEntry = {
      ...entry,
      checkpointRevision: checkpoint?.revision,
      checkpointUpdatedAtMs: checkpoint?.updatedAtMs,
      updatedAtMs: Math.max(entry.updatedAtMs, checkpoint?.updatedAtMs ?? 0),
    };
    if (entry.durabilityMode === "ephemeral") {
      return {
        ...alignedEntry,
        status: "closed",
        closed: true,
      };
    }
    if (entry.status === "quarantined") {
      return {
        ...alignedEntry,
        closed: false,
      };
    }
    // A session comes back from its process snapshot, or from its checkpoint
    // if it cannot; one that never committed a checkpoint comes back as it
    // began.
    if (entry.processSnapshot) {
      return {
        ...alignedEntry,
        status: "suspended",
        quarantineReason: undefined,
        closed: false,
      };
    }
    if (checkpoint) {
      try {
        assertRuntimeCheckpointCompatible(
          this.registry.get(entry.runtimeId).adapter,
          checkpoint,
        );
      } catch (error) {
        return {
          ...alignedEntry,
          status: "quarantined",
          quarantineReason:
            error instanceof Error ? error.message : String(error),
          closed: false,
        };
      }
    }
    // A checkpoint the catalog records, and the store does not hold, is lost.
    const lost = !checkpoint && entry.checkpointRevision !== undefined;
    return {
      ...alignedEntry,
      status: lost ? "quarantined" : "suspended",
      quarantineReason: lost ? "checkpoint is missing" : undefined,
      closed: false,
    };
  }

  private buildRecoveryState(
    record: SessionRecord,
    checkpoint: SessionCheckpoint | null,
  ): RecoveryState {
    return {
      canRecover:
        record.durabilityMode === "checkpointed" &&
        record.status !== "quarantined",
      hasCheckpoint: checkpoint !== null,
      lastError: record.quarantineReason,
    };
  }

  /**
   * The session's checkpoint, or null if it has never committed one; one it
   * cannot read, or its runtime cannot restore, is an error.
   */
  private compatibleCheckpoint(sessionId: string): SessionCheckpoint | null {
    const session = this.requireSession(sessionId);
    const inspected = this.checkpointStore.inspect(sessionId);
    if (inspected.failure) throw new Error(inspected.failure);
    if (!inspected.checkpoint) {
      // One the session committed, and the store does not hold, is lost.
      if (session.record.checkpointRevision !== undefined)
        throw new Error("checkpoint is missing");
      return null;
    }
    assertRuntimeCheckpointCompatible(
      this.adapter(session),
      inspected.checkpoint,
    );
    return inspected.checkpoint;
  }

  private requireCompatibleCheckpoint(sessionId: string): SessionCheckpoint {
    const checkpoint = this.compatibleCheckpoint(sessionId);
    if (!checkpoint) throw new Error("checkpoint is missing");
    return checkpoint;
  }

  private async ensureRuntime(session: SessionEntry): Promise<void> {
    if (session.record.status === "quarantined") {
      throw new Error(
        session.record.quarantineReason ?? "session is quarantined",
      );
    }
    if (session.runtime) return;
    if (session.record.durabilityMode !== "checkpointed") {
      throw new Error(
        "ephemeral sessions do not support recovery after process restart",
      );
    }
    try {
      await traceRecovery(session.record, () => this.recoverRuntime(session));
    } catch (error) {
      await this.quarantineSession(session, failureDetail(error));
      throw error;
    }
  }

  /**
   * Bring a checkpointed session's runtime back after the server that ran it
   * stopped: whole from its process snapshot, or else from its checkpoint.
   * Returns which, as the session's next exec is told.
   */
  private async recoverRuntime(session: SessionEntry): Promise<RecoverySource> {
    const snapshot = session.record.processSnapshot;
    if (!snapshot) this.compatibleCheckpoint(session.record.sessionId);
    session.record.status = "recovering";
    this.touchSession(session);
    session.recovery.lastAttemptAtMs = session.record.updatedAtMs;
    this.persist(session);
    this.emitToActors(this.actorRecipients(session.record), {
      type: "session/recoveryStarted",
      sessionId: session.record.sessionId,
      runtimeGeneration: session.record.runtimeGeneration + 1,
    });
    this.emitToActors(this.actorRecipients(session.record), {
      type: "session/statusChanged",
      sessionId: session.record.sessionId,
      status: "recovering",
    });
    const snapshotFailure =
      snapshot && (await this.restoreRuntime(session, snapshot));
    if (!snapshot || snapshotFailure) {
      try {
        this.compatibleCheckpoint(session.record.sessionId);
      } catch (error) {
        throw snapshotFailure
          ? new Error(
              `the session came back from neither its process snapshot (${snapshotFailure}) nor its checkpoint (${failureMessage(error)})`,
            )
          : error;
      }
      await this.spawnRuntime(session, "recovery");
      await this.hydrateFromCheckpoint(session);
    }
    session.record.status = "live_idle";
    session.record.quarantineReason = undefined;
    session.recovery.lastError = undefined;
    this.touchSession(session);
    this.persist(session);
    this.emitToActors(this.actorRecipients(session.record), {
      type: "session/recoveryFinished",
      sessionId: session.record.sessionId,
      runtimeGeneration: session.record.runtimeGeneration,
    });
    this.emitToActors(this.actorRecipients(session.record), {
      type: "session/statusChanged",
      sessionId: session.record.sessionId,
      status: "live_idle",
    });
    const source =
      snapshot && !snapshotFailure ? "process_snapshot" : "checkpoint";
    session.notice = {
      returnedFrom: source,
      ...(source === "checkpoint" && session.unrestorable !== undefined
        ? { unrestorable: session.unrestorable }
        : {}),
    };
    session.unrestorable = undefined;
    return source;
  }

  private async spawnRuntime(
    session: SessionEntry,
    reason: "create" | "recovery" | "recycle",
  ): Promise<void> {
    await traceRuntimeStart(session.record, reason, () =>
      this.launchRuntime(session, reason),
    );
  }

  private async launchRuntime(
    session: SessionEntry,
    reason: "create" | "recovery" | "recycle",
  ): Promise<void> {
    // The payload's files of its runtime, looked at as the first of its
    // sessions starts, the server's start having looked at none.
    preparePayloadRuntime(this.adapter(session).runtimeId);
    // The host it starts writes in the session's scratch directory.
    this.generation.bump();
    const ended = session.runtime?.handle;
    const queued = await this.stopRuntime(
      session,
      "runtime_stopped",
      reason === "recycle",
    );
    const transport = this.transport(session);
    let runtime: LiveRuntimeSession | undefined;
    try {
      const handle = await transport.startSession(this.startInput(session));
      const startedRuntime: LiveRuntimeSession = {
        handle,
        queue: queued,
        unsubscribe: () => undefined,
      };
      runtime = startedRuntime;
      session.runtime = startedRuntime;
      await transport.waitForInitialPrompt(handle);
      session.record.runtimeGeneration += 1;
      const listener: TransportChunkListener = (chunk) =>
        this.onBrokerChunk(session, chunk);
      startedRuntime.unsubscribe = await transport.subscribe(
        handle,
        listener,
        (error) => this.onRuntimeExit(session, startedRuntime.handle, error),
      );
      if (
        session.runtime !== startedRuntime ||
        session.record.status === "quarantined"
      ) {
        throw new Error(
          `runtime ${session.record.sessionId} exited during subscription`,
        );
      }
      session.cols = handle.cols;
      session.rows = handle.rows;
      this.startCounting(session, startedRuntime);
    } catch (error) {
      const cleanupFailures: unknown[] = [];
      if (runtime) {
        try {
          runtime.unsubscribe();
        } catch (cleanupError) {
          cleanupFailures.push(cleanupError);
        }
        try {
          await this.transport(session).terminate(runtime.handle);
          if (session.runtime === runtime) session.runtime = undefined;
        } catch (cleanupError) {
          cleanupFailures.push(cleanupError);
        }
      }
      if (queued.length > 0) {
        session.history = reconcileOrphanedExecs(
          session.history,
          Date.now(),
          "runtime_stopped",
        ).history;
        if (runtime) runtime.queue.length = 0;
      }
      if (cleanupFailures.length > 0) {
        throw aggregateFailure(
          `runtime ${session.record.sessionId} failed to start and cleanup was incomplete`,
          [error, ...cleanupFailures],
        );
      }
      throw error;
    }
    if (reason === "recycle") {
      this.generation.bump();
      if (ended) await this.removeEndedHostFiles(session, ended);
      this.emitToActors(this.actorRecipients(session.record), {
        type: "session/runtimeRecycled",
        sessionId: session.record.sessionId,
        runtimeGeneration: session.record.runtimeGeneration,
        reason,
      });
    }
  }

  private startInput(session: SessionEntry): StartSessionInput {
    const scratchDir = this.scratchDir(session.record.sessionId);
    mkdirSync(scratchDir, { recursive: true, mode: 0o700 });
    return {
      sessionId: session.record.sessionId,
      title: session.record.title,
      cwd: session.record.cwd,
      cols: session.cols,
      rows: session.rows,
      scratchDir,
    };
  }

  /**
   * Dump an idle checkpointed session's runtime as the server stops, for the
   * session to come back whole. Returns whether it did; a runtime it did not
   * dump is stopped as ever, and its session comes back from its checkpoint.
   */
  private async snapshotRuntime(session: SessionEntry): Promise<boolean> {
    const runtime = session.runtime;
    const snapshots = runtime && this.transport(session).snapshots;
    if (
      !runtime ||
      !snapshots ||
      session.record.durabilityMode !== "checkpointed" ||
      session.record.status !== "live_idle" ||
      runtime.activeExec ||
      runtime.queue.length > 0
    ) {
      return false;
    }
    const unavailable = await snapshots.unavailableReason();
    if (unavailable) {
      if (!this.snapshotsUnavailableReported)
        report(
          `sessions will come back from their checkpoints, as no process snapshot can be taken here: ${unavailable}`,
        );
      this.snapshotsUnavailableReported = true;
      return false;
    }
    const { sessionId } = session.record;
    // The dump is written into the state directory.
    try {
      this.generation.bump();
    } catch (error) {
      report(
        `session ${sessionId}'s processes are not dumped: ${failureMessage(error)}`,
        session.record,
      );
      return false;
    }
    // The dump ends the runtime, which is no failure of it.
    runtime.unsubscribe();
    try {
      session.record.processSnapshot = await traceSnapshot(session.record, () =>
        snapshots.snapshot(runtime.handle, this.snapshotDir(sessionId)),
      );
      session.unrestorable = undefined;
      if (session.record.runtimeId)
        recordRuntimeDigest(
          this.snapshotDir(sessionId),
          payloadRuntimeDigest(session.record.runtimeId),
        );
    } catch (error) {
      report(
        `session ${sessionId} will come back from its checkpoint, not a process snapshot: ${failureMessage(error)}`,
        session.record,
      );
      return false;
    }
    session.runtime = undefined;
    return true;
  }

  /**
   * Bring a session's runtime back whole from its process snapshot, and check
   * that it answers. Returns why it could not, or undefined if it did. The
   * snapshot is spent either way: a session it could not restore comes back
   * from its checkpoint.
   */
  private async restoreRuntime(
    session: SessionEntry,
    snapshot: ProcessSnapshot,
  ): Promise<string | undefined> {
    return traceRestore(session.record, () =>
      this.restoreFromSnapshot(session, snapshot),
    );
  }

  private async restoreFromSnapshot(
    session: SessionEntry,
    snapshot: ProcessSnapshot,
  ): Promise<string | undefined> {
    const { sessionId } = session.record;
    const directory = this.snapshotDir(sessionId);
    const transport = this.transport(session);
    try {
      const snapshots = transport.snapshots;
      if (!snapshots) {
        throw new Error("this server cannot restore process snapshots");
      }
      if (session.unrestorable) throw new Error(session.unrestorable);
      const handle = await snapshots.restore(
        this.startInput(session),
        snapshot,
        directory,
      );
      const restored: LiveRuntimeSession = {
        handle,
        queue: [],
        unsubscribe: () => undefined,
      };
      session.runtime = restored;
      session.record.runtimeGeneration += 1;
      restored.unsubscribe = await transport.subscribe(
        handle,
        (chunk) => this.onBrokerChunk(session, chunk),
        (error) => this.onRuntimeExit(session, handle, error),
      );
      await this.probeRuntime(session);
      this.startCounting(session, restored);
      session.recovery = this.buildRecoveryState(
        session.record,
        this.checkpointStore.read(sessionId),
      );
      return undefined;
    } catch (error) {
      const failure = failureMessage(error);
      report(
        restoreLostPids(failure)
          ? `session ${sessionId}'s process snapshot did not restore, as a PID its tree needs is held by a process started since it was dumped: ${failure}`
          : `session ${sessionId}'s process snapshot did not restore: ${failure}`,
        session.record,
      );
      // A restored runtime that failed its probe quarantined its session on
      // the way out; its checkpoint is what decides now.
      await this.stopRuntime(session);
      session.record.status = "recovering";
      session.record.quarantineReason = undefined;
      return failure;
    } finally {
      session.record.processSnapshot = undefined;
      removeOrReport(
        directory,
        `session ${sessionId}'s spent process snapshot`,
        session.record,
      );
    }
  }

  /** Run the runtime's doctor probe in a live session, which must answer it. */
  private async probeRuntime(session: SessionEntry): Promise<void> {
    const runtime = session.runtime;
    if (!runtime || session.record.status === "quarantined") {
      throw new Error(
        session.record.quarantineReason ??
          `runtime ${session.record.sessionId} exited before its probe`,
      );
    }
    const { doctor } = this.adapter(session);
    const record: ExecRecord = {
      execId: `internal_probe_${session.record.runtimeGeneration}`,
      code: doctor.probeCode,
      status: "queued",
      submittedAtMs: Date.now(),
      messages: [],
    };
    let timer: RunningTimeout | undefined;
    try {
      await Promise.race([
        this.runExec(session, record, {
          emitActors: false,
          commitCheckpoint: false,
          checkpoint: this.checkpointStore.snapshot(session.record.sessionId),
        }),
        new Promise<never>((_, reject) => {
          timer = runningTimeout(
            () =>
              reject(
                new Error(
                  `runtime did not answer within ${PROBE_TIMEOUT_MS} ms`,
                ),
              ),
            PROBE_TIMEOUT_MS,
          );
        }),
      ]);
    } finally {
      timer?.clear();
    }
    doctor.assertSuccess(record);
  }

  private async stopRuntime(
    session: SessionEntry,
    interruptionReason: ExecInterruptionReason = "runtime_stopped",
    preserveQueued = false,
  ): Promise<ExecRecord[]> {
    const runtime = session.runtime;
    if (!runtime) return [];
    const queued = this.terminalizeRuntimeExecs(
      session,
      interruptionReason,
      preserveQueued,
    );
    const failures: unknown[] = [];
    try {
      this.persist(session);
    } catch (error) {
      failures.push(error);
    }
    try {
      runtime.unsubscribe();
    } catch (error) {
      failures.push(error);
    }
    try {
      await this.transport(session).terminate(runtime.handle);
      if (session.runtime === runtime) session.runtime = undefined;
    } catch (error) {
      if (queued.length > 0) {
        session.history = reconcileOrphanedExecs(
          session.history,
          Date.now(),
          "runtime_stopped",
        ).history;
        try {
          this.persist(session);
        } catch (persistError) {
          failures.push(persistError);
        }
      }
      failures.push(error);
    }
    if (failures.length > 0) {
      throw aggregateFailure(
        `failed to stop runtime for ${session.record.sessionId}`,
        failures,
      );
    }
    return queued;
  }

  private terminalizeRuntimeExecs(
    session: SessionEntry,
    interruptionReason: ExecInterruptionReason,
    preserveQueued: boolean,
  ): ExecRecord[] {
    const runtime = session.runtime;
    if (!runtime) return [];
    const queued = preserveQueued ? [...runtime.queue] : [];
    const queuedById = new Map(queued.map((record) => [record.execId, record]));
    runtime.queue.length = 0;
    const interruptedAtMs = Date.now();
    session.history = reconcileOrphanedExecs(
      session.history,
      interruptedAtMs,
      interruptionReason,
    ).history.map((record) => queuedById.get(record.execId) ?? record);
    const active = runtime.activeExec;
    runtime.activeExec = undefined;
    if (active) {
      this.disposeActive(active);
      active.resolveCompletion();
    }
    session.record.updatedAtMs = Math.max(
      session.record.updatedAtMs,
      interruptedAtMs,
    );
    return queued;
  }

  private removePersistedSession(
    sessionId: string,
    catalogFailure?: SessionEntry["catalogFailure"],
  ): void {
    // Remove the catalog authority first. A later cleanup failure may strand
    // inert payloads, but it cannot leave a discoverable session that a new
    // process would recover.
    if (catalogFailure) {
      this.catalogStore.removeCatalogFile(catalogFailure.fileName);
      if (!catalogFailure.persistedSessionId) return;
      sessionId = catalogFailure.persistedSessionId;
    } else {
      this.catalogStore.remove(sessionId);
    }
    // The rest is a cleanup, which says what it could not do and goes on.
    for (const [what, remove] of [
      ["history", () => this.historyStore.remove(sessionId)],
      ["checkpoint", () => this.checkpointStore.remove(sessionId)],
    ] as const) {
      try {
        remove();
      } catch (error) {
        report(
          `could not remove the ${what} of session ${sessionId}: ${failureMessage(error)}`,
        );
      }
    }
    removeOrReport(
      this.scratchDir(sessionId),
      `the scratch directory of session ${sessionId}`,
    );
    removeOrReport(
      this.snapshotDir(sessionId),
      `the snapshot directory of session ${sessionId}`,
    );
  }

  /**
   * Removes a closed session the catalog still holds, as a start finds one:
   * one whose catalog entry cannot be removed stays for the next start, said
   * so, and stops nothing.
   */
  private removeClosedSession(sessionId: string): void {
    try {
      this.removePersistedSession(sessionId);
    } catch (error) {
      report(
        `could not remove closed session ${sessionId}'s catalog entry, which the next start removes: ${failureMessage(error)}`,
      );
    }
  }

  private finalizeSessionRemoval(
    session: SessionEntry,
    reason: "closed" | "evicted",
  ): SessionSummary {
    if (session.runtime) {
      throw new Error(
        `cannot remove session ${session.record.sessionId} with a live runtime`,
      );
    }
    session.record.status = "closed";
    this.touchSession(session);

    // The tombstone lets this process reject every operation except a close
    // retry when multi-file cleanup fails. Cleanup is still attempted if the
    // tombstone write fails: catalog-first deletion is the stronger fail-closed
    // boundary because orphaned history/checkpoints are not discoverable.
    let tombstoneFailure: unknown;
    try {
      this.persist(session);
    } catch (error) {
      // Its files stay, and it is not told closed, until the generation moves
      // on: a save the generation still matches maps them.
      if (error instanceof StateGenerationNotMoved) throw error;
      tombstoneFailure = error;
    }
    try {
      this.removePersistedSession(
        session.record.sessionId,
        session.catalogFailure,
      );
    } catch (error) {
      throw aggregateFailure(
        `failed to remove persisted session ${session.record.sessionId}`,
        tombstoneFailure === undefined ? [error] : [tombstoneFailure, error],
      );
    }

    this.sessions.delete(session.record.sessionId);
    this.removedSessionsIdleSinceMs = Math.max(
      this.removedSessionsIdleSinceMs,
      session.history.at(-1)?.finishedAtMs ?? 0,
    );
    this.emitToActors(this.actorRecipients(session.record), {
      type: "session/closed",
      sessionId: session.record.sessionId,
      reason,
    });
    return this.toSummary(session);
  }

  /**
   * Bring a fresh runtime to the session's checkpointed state: its bootstrap
   * run with its checkpoint, if it has either.
   */
  private async hydrateFromCheckpoint(session: SessionEntry): Promise<void> {
    const checkpoint = this.compatibleCheckpoint(session.record.sessionId);
    if (!session.record.bootstrapCode) {
      session.recovery = this.buildRecoveryState(session.record, checkpoint);
      return;
    }
    const record: ExecRecord = {
      execId: `internal_recover_${session.record.runtimeGeneration}`,
      code: session.record.bootstrapCode,
      status: "queued",
      submittedAtMs: Date.now(),
      messages: [],
    };
    await this.runExec(session, record, {
      emitActors: false,
      commitCheckpoint: false,
      checkpoint: this.checkpointStore.snapshot(session.record.sessionId),
    });
    if (record.status !== "ok") {
      const message =
        record.messages.find((entry) => entry.kind === "error")?.text ??
        "bootstrap failed";
      throw new Error(message);
    }
    session.recovery = this.buildRecoveryState(session.record, checkpoint);
  }

  private async recycleRuntime(
    session: SessionEntry,
    reason: string,
    options: { allowFresh?: boolean } = {},
  ): Promise<void> {
    try {
      const checkpointed = session.record.durabilityMode === "checkpointed";
      if (checkpointed) this.compatibleCheckpoint(session.record.sessionId);
      else if (!options.allowFresh) {
        throw new Error(
          "soft interrupt failed and no committed checkpoint is available for recycle",
        );
      }
      await this.spawnRuntime(session, "recycle");
      if (checkpointed) await this.hydrateFromCheckpoint(session);
      else session.recovery = this.buildRecoveryState(session.record, null);
      session.record.status = "live_idle";
      session.record.quarantineReason = undefined;
      session.recovery.lastError = undefined;
      this.touchSession(session);
      this.persist(session);
      this.emitToActors(this.actorRecipients(session.record), {
        type: "session/statusChanged",
        sessionId: session.record.sessionId,
        status: "live_idle",
        reason,
      });
      void this.drainExecQueue(session);
    } catch (error) {
      await this.quarantineSession(session, failureDetail(error));
      throw error;
    }
  }

  private async quarantineSession(
    session: SessionEntry,
    reason: string,
  ): Promise<void> {
    this.setQuarantinedState(session, reason);
    let tellable = true;
    try {
      this.persist(session);
    } catch (error) {
      tellable = !(error instanceof StateGenerationNotMoved);
      this.appendQuarantineReason(
        session,
        "quarantine persistence failed",
        error,
      );
    }
    const actorIds = this.actorRecipients(session.record);
    if (tellable) {
      this.emitToActors(actorIds, {
        type: "session/quarantined",
        sessionId: session.record.sessionId,
        reason: session.record.quarantineReason ?? reason,
      });
      this.emitToActors(actorIds, {
        type: "session/statusChanged",
        sessionId: session.record.sessionId,
        status: "quarantined",
        reason: session.record.quarantineReason ?? reason,
      });
    }
    const ended = session.runtime?.handle;
    try {
      await this.stopRuntime(session);
    } catch (error) {
      this.appendQuarantineReason(session, "runtime termination failed", error);
    }
    if (tellable && ended && !session.runtime)
      await this.removeEndedHostFiles(session, ended);
  }

  private markQuarantined(session: SessionEntry, reason: string): void {
    this.setQuarantinedState(session, reason);
    this.persist(session);
    this.emitToActors(this.actorRecipients(session.record), {
      type: "session/quarantined",
      sessionId: session.record.sessionId,
      reason,
    });
    this.emitToActors(this.actorRecipients(session.record), {
      type: "session/statusChanged",
      sessionId: session.record.sessionId,
      status: "quarantined",
      reason,
    });
  }

  private setQuarantinedState(session: SessionEntry, reason: string): void {
    session.record.status = "quarantined";
    session.record.quarantineReason = reason;
    this.touchSession(session);
    session.recovery = this.buildRecoveryState(
      session.record,
      this.checkpointStore.read(session.record.sessionId),
    );
  }

  private appendQuarantineReason(
    session: SessionEntry,
    context: string,
    error: unknown,
  ): void {
    const detail = failureDetail(error);
    session.record.quarantineReason = `${session.record.quarantineReason ?? "session quarantined"}\n${context}: ${detail}`;
    this.touchSession(session);
    session.recovery.lastError = session.record.quarantineReason;
    try {
      this.persist(session);
    } catch (persistError) {
      session.record.quarantineReason += `\nquarantine persistence failed: ${failureDetail(
        persistError,
      )}`;
      session.recovery.lastError = session.record.quarantineReason;
    }
  }

  private async drainExecQueue(session: SessionEntry): Promise<void> {
    const runtime = session.runtime;
    if (!runtime || runtime.activeExec || runtime.queue.length === 0) return;
    while (
      session.runtime &&
      !session.runtime.activeExec &&
      !session.runtime.ended &&
      session.runtime.queue.length > 0
    ) {
      if (sandboxSaved()) {
        // None starts while the server is saved: the save said what ran.
        await sandboxRunsOn();
        continue;
      }
      const next = session.runtime.queue.shift();
      if (!next) return;
      try {
        await this.runExec(session, next, {
          emitActors: true,
          commitCheckpoint: session.record.durabilityMode === "checkpointed",
          checkpoint: this.checkpointStore.snapshot(session.record.sessionId),
        });
      } catch (error) {
        await this.failExecStartup(session, next, error);
        return;
      }
      // A recycle drains the queue again itself.
      if (await this.keepWithinMemoryBudget(session)) return;
    }
  }

  /** The runtime memory budget of the session's runtime, in bytes, 0 for none. */
  private memoryBudgetOf(session: SessionEntry): number {
    return runtimeMemoryBudgetOf(
      this.options.runtimeMemoryBudget,
      this.adapter(session),
    );
  }

  /** What the session's host `handle` holds of its own, where its runtime has a budget to count it against. */
  private holdingOf(
    session: SessionEntry,
    handle: TransportSessionHandle,
  ): number | undefined {
    if (this.memoryBudgetOf(session) === 0) return undefined;
    return (this.options.hostMemoryBytes ?? hostAnonymousBytes)(handle.pid);
  }

  /** Has the runtime memory budget count the host's growth from what it holds now, as it has started or been restored. */
  private startCounting(
    session: SessionEntry,
    runtime: LiveRuntimeSession,
  ): void {
    runtime.startedHolding = this.holdingOf(session, runtime.handle);
    if (runtime.startedHolding === undefined)
      this.reportUntold(session, runtime);
  }

  /**
   * Tells the server, once for each host, that what the host holds of its
   * own cannot be told, where the runtime memory budget would count it: the
   * budget cannot hold it, rather than holding it silently to nothing.
   */
  private reportUntold(
    session: SessionEntry,
    runtime: LiveRuntimeSession,
  ): void {
    if (this.memoryBudgetOf(session) === 0 || runtime.untoldReported) return;
    runtime.untoldReported = true;
    report(
      `session ${session.record.sessionId}'s ${this.adapter(session).runtimeId} host, pid ${runtime.handle.pid}, says nothing of its memory the runtime memory budget can count, in its /proc smaps_rollup, status or smaps: the budget does not hold it`,
      session.record,
    );
  }

  /**
   * Starts the session's host again where it has come to hold more of its
   * own than the runtime memory budget past what it held as it started, once
   * an exec has ended, as SessionManagerOptions says, its next exec, queued
   * or not yet submitted, told why: whether it did. None is started again
   * while the sandbox is saved, nor once the budget stands down for the
   * session, as it does where the host restored from the session's checkpoint
   * already holds more than the budget past what it started with, which would
   * otherwise be started again after every exec.
   */
  private async keepWithinMemoryBudget(
    session: SessionEntry,
  ): Promise<boolean> {
    const budgetBytes = this.memoryBudgetOf(session);
    const runtime = session.runtime;
    if (
      budgetBytes === 0 ||
      session.budgetStoodDown ||
      !runtime ||
      runtime.activeExec ||
      runtime.ended ||
      runtime.startedHolding === undefined ||
      session.record.status === "quarantined"
    )
      return false;
    const holding = this.holdingOf(session, runtime.handle);
    if (holding === undefined) {
      this.reportUntold(session, runtime);
      return false;
    }
    const grewBytes = holding - runtime.startedHolding;
    if (grewBytes <= budgetBytes) return false;
    const { sessionId } = session.record;
    try {
      return await this.withSessionMutation(sessionId, async (entry) => {
        if (entry.runtime !== runtime || runtime.activeExec || sandboxSaved())
          return false;
        const keepsOfEachCell = this.adapter(entry).keepsOfEachCell;
        let from: "checkpoint" | "fresh" = "fresh";
        try {
          if (
            entry.record.durabilityMode === "checkpointed" &&
            this.compatibleCheckpoint(sessionId) !== null
          )
            from = "checkpoint";
        } catch {
          // The recycle fails as it reads it, and quarantines the session.
        }
        const memory: NonNullable<ExecNotice["memory"]> = {
          grewBytes,
          budgetBytes,
          ...(keepsOfEachCell === undefined ? {} : { keepsOfEachCell }),
          from,
        };
        const notice: ExecNotice = { returnedFrom: "memory_budget", memory };
        this.tellNextExec(entry, notice);
        report(
          `session ${sessionId}'s ${this.adapter(entry).runtimeId} host has come to hold ${mebibytes(grewBytes)} more than it started with, past the runtime memory budget of ${mebibytes(budgetBytes)}${keepsOfEachCell === undefined ? "" : `, as it keeps ${keepsOfEachCell}`}: it is started again ${from === "checkpoint" ? "from the session's checkpoint" : "afresh, the session having no checkpoint"}`,
          entry.record,
        );
        await this.recycleRuntime(entry, "memory budget", {
          allowFresh: true,
        });
        const restored = entry.runtime;
        const restoredHolding =
          restored?.startedHolding === undefined
            ? undefined
            : this.holdingOf(entry, restored.handle);
        if (
          restored?.startedHolding !== undefined &&
          restoredHolding !== undefined &&
          restoredHolding - restored.startedHolding > budgetBytes
        ) {
          entry.budgetStoodDown = true;
          memory.stoodDownBytes = restoredHolding - restored.startedHolding;
          this.persist(entry);
          report(
            `session ${sessionId}'s host, restored from its checkpoint, already holds ${mebibytes(memory.stoodDownBytes)} more than it started with, past the runtime memory budget: the budget stands down for the session until it is closed`,
            entry.record,
          );
        }
        return true;
      });
    } catch (error) {
      // A recycle that failed quarantined the session; a server stopping
      // starts nothing again.
      report(
        `session ${sessionId}'s host was not started again within the runtime memory budget: ${failureDetail(error)}`,
        session.record,
      );
      return true;
    }
  }

  private async runExec(
    session: SessionEntry,
    record: ExecRecord,
    options: InternalExecOptions,
  ): Promise<void> {
    await traceExec(session.record, record, !options.emitActors, () =>
      this.performExec(session, record, options),
    );
  }

  private async performExec(
    session: SessionEntry,
    record: ExecRecord,
    options: InternalExecOptions,
  ): Promise<void> {
    const runtime = session.runtime;
    if (!runtime) {
      throw new Error(`session ${session.record.sessionId} is not live`);
    }
    session.record.status = "live_busy";
    this.touchSession(session);

    const startedAtMs = Math.max(Date.now(), record.submittedAtMs);
    record.status = "running";
    record.startedAtMs = startedAtMs;
    record.finishedAtMs = undefined;
    record.durationMs = undefined;

    const prepared = this.adapter(session).prepareExec({
      rootDir: this.historyStore.execBundlesDir,
      sessionId: session.record.sessionId,
      execId: record.execId,
      code: record.code,
      durabilityMode: session.record.durabilityMode,
      checkpoint: options.checkpoint,
      checkpointReuse: this.options.checkpointReuse ?? false,
    });
    const active: ActiveExec = {
      record,
      emitActors: options.emitActors,
      commitCheckpoint: options.commitCheckpoint,
      seq: 0,
      collector: prepared.collector,
      decoder: new TextDecoder(),
      capture: new ExecOutputCapture(
        record,
        this.adapter(session).runtimeId,
        (messageId, bytes) => {
          // The exec's record names it: it is of the session's state, which
          // nothing writes before the generation moves on.
          this.generation.bump();
          this.historyStore.writeImage(
            session.record.sessionId,
            messageId,
            bytes,
          );
        },
      ),
      completion: Promise.resolve(),
      resolveCompletion: () => undefined,
      dispose: prepared.dispose,
    };
    active.completion = new Promise<void>((resolve) => {
      active.resolveCompletion = resolve;
    });
    runtime.activeExec = active;
    this.persist(session);

    if (options.emitActors) {
      this.emitToActors(this.actorRecipients(session.record), {
        type: "exec/started",
        sessionId: session.record.sessionId,
        execId: record.execId,
        startedAtMs,
      });
      this.emitToActors(this.actorRecipients(session.record), {
        type: "session/statusChanged",
        sessionId: session.record.sessionId,
        status: "live_busy",
      });
    }

    await this.transport(session).write(runtime.handle, prepared.submitText);
    await active.completion;
    this.disposeActive(active);
    if (!options.emitActors && execFailed(record)) {
      const message =
        record.messages.find((entry) => entry.kind === "error")?.text ??
        "internal exec failed";
      throw new Error(message);
    }
  }

  private onBrokerChunk(session: SessionEntry, chunk: Uint8Array): void {
    const active = session.runtime?.activeExec;
    try {
      this.processBrokerChunk(session, chunk);
    } catch (error) {
      this.containRuntimeFailure(
        session,
        active,
        `runtime output processing failed: ${failureDetail(error)}`,
      );
    }
  }

  private onRuntimeExit(
    session: SessionEntry,
    handle: TransportSessionHandle,
    error: Error,
  ): void {
    if (session.runtime?.handle !== handle) return;
    const runtime = session.runtime;
    const reason = `runtime process exited: ${failureMessage(error)}`;
    const kill = error instanceof RuntimeMemoryKilled ? error.kill : undefined;
    if (kill || !runtime.activeExec) {
      const which = kill ? "memoryKilledAtMs" : "endedIdleAtMs";
      const lastEndedAtMs = session[which];
      // The monotonic clock, as the wall clock may be set back or forth.
      const endedAtMs = performance.now();
      session[which] = endedAtMs;
      if (
        lastEndedAtMs !== undefined &&
        endedAtMs - lastEndedAtMs < RUNTIME_ENDS_APART_MS
      ) {
        const again = kill
          ? "the kernel killed it for its memory again"
          : "it ended with no exec running again";
        this.containRuntimeFailure(
          session,
          runtime.activeExec,
          `${reason}\n${again} within ${RUNTIME_ENDS_APART_MS / 1_000} s of the last time, so it is not started again`,
        );
        return;
      }
    }
    this.comeBackFromEnd(session, runtime, kill, reason);
  }

  /**
   * What a session's runtime started again comes back from: the session's
   * checkpoint, or nothing where it committed none.
   */
  private restartOf(session: SessionEntry): NonNullable<ExecNotice["restart"]> {
    try {
      const checkpoint =
        session.record.durabilityMode === "checkpointed"
          ? this.compatibleCheckpoint(session.record.sessionId)
          : null;
      if (checkpoint !== null)
        return { from: "checkpoint", checkpointAtMs: checkpoint.updatedAtMs };
    } catch {
      // The recycle fails as it reads it, and quarantines the session.
    }
    return { from: "fresh" };
  }

  /** Tells the session's next exec, queued or not yet submitted, how the session came back. */
  private tellNextExec(session: SessionEntry, notice: ExecNotice): void {
    const pending = session.history.find(isPendingExec);
    if (pending) pending.notice = notice;
    else session.notice = notice;
  }

  /**
   * Has a session whose runtime ended, a cell having exited or crashed it, or
   * the kernel killed it for its memory (`kill`), come back from its
   * checkpoint, or afresh where it committed none, as a host past the runtime
   * memory budget is started again: the exec it ran ends with `reason`, its
   * queued execs wait for the runtime started again, and the next exec, queued
   * or not yet submitted, is told.
   */
  private comeBackFromEnd(
    session: SessionEntry,
    runtime: LiveRuntimeSession,
    kill: MemoryKill | undefined,
    reason: string,
  ): void {
    const { sessionId } = session.record;
    runtime.ended = true;
    const restart = this.restartOf(session);
    const restarted =
      restart.from === "fresh"
        ? "afresh, the session having no checkpoint"
        : "from the session's checkpoint";
    const active = runtime.activeExec;
    let message: ExecMessageRecord | undefined;
    if (active) {
      active.capture.completionStatus = "error";
      finishExec(
        active.record,
        "error",
        execTimestampAtOrAfterHistory(active.record, Date.now()),
      );
      message = appendExecMessage(
        active.record,
        "error",
        `${reason}\nThe session's live state was lost: its runtime is started again ${restarted}.`,
      );
      runtime.activeExec = undefined;
    }
    this.tellNextExec(
      session,
      kill
        ? {
            returnedFrom: "memory_kill",
            memoryKill: { limit: Option.getOrNull(kill.limit), ...restart },
          }
        : { returnedFrom: "runtime_exit", restart },
    );
    session.record.status = "recovering";
    this.touchSession(session);
    // Told only once the state generation has moved on.
    let tellable = true;
    try {
      this.persist(session);
    } catch (error) {
      tellable = !(error instanceof StateGenerationNotMoved);
      report(
        `session ${sessionId}'s exec its runtime ended in was not persisted: ${failureDetail(error)}`,
        session.record,
      );
    }
    if (tellable) {
      const actorIds = this.actorRecipients(session.record);
      if (active?.emitActors && message) {
        this.emitToActors(
          actorIds,
          execMessageEvent(sessionId, active.record.execId, message),
        );
        this.emitToActors(
          actorIds,
          execFinishedEvent(sessionId, active.record),
        );
      }
      this.emitToActors(actorIds, {
        type: "session/statusChanged",
        sessionId,
        status: "recovering",
        reason,
      });
    }
    if (active) {
      this.disposeActive(active);
      active.resolveCompletion();
    }
    report(
      `session ${sessionId}'s ${this.adapter(session).runtimeId} runtime ${kill ? `${ranOutOf(kill)} and was killed by the kernel` : `ended (${reason})`}: it is started again ${restarted}`,
      session.record,
    );
    void this.withSessionMutation(
      sessionId,
      async (entry) => {
        if (entry.runtime !== runtime) return;
        // None is started again while the sandbox is saved.
        if (sandboxSaved()) await sandboxRunsOn();
        await this.recycleRuntime(
          entry,
          kill ? "memory kill" : "runtime exit",
          { allowFresh: true },
        );
      },
      { admittedBeforeShutdown: true },
    ).catch((error) => {
      // A recycle that failed quarantined the session; a server stopping
      // starts nothing again.
      report(
        `session ${sessionId}'s runtime was not started again after it ended: ${failureDetail(error)}`,
        session.record,
      );
    });
  }

  private processBrokerChunk(session: SessionEntry, chunk: Uint8Array): void {
    const active = session.runtime?.activeExec;
    if (!active || !session.runtime || active.endHeld) return;

    const actorIds = this.actorRecipients(session.record);
    if (active.emitActors && actorIds.length > 0) {
      for (
        let offset = 0;
        offset < chunk.byteLength;
        offset += PTY_DELTA_MAX_BYTES
      ) {
        active.seq += 1;
        this.emitToActors(actorIds, {
          type: "exec/ptyDelta",
          sessionId: session.record.sessionId,
          execId: active.record.execId,
          seq: active.seq,
          channel: "pty",
          dataBase64: Buffer.from(
            chunk.subarray(offset, offset + PTY_DELTA_MAX_BYTES),
          ).toString("base64"),
        });
      }
    }

    const text = active.decoder.decode(chunk, { stream: true });
    const parsed = active.collector.push(text);
    const messages = active.capture.consume(parsed.envelopes);
    if (active.emitActors) {
      for (const message of messages) {
        this.emitToActors(
          actorIds,
          execMessageEvent(
            session.record.sessionId,
            active.record.execId,
            message,
          ),
        );
      }
    }

    if (!parsed.done) return;
    if (sandboxSaved()) {
      // None ends while the server is saved, as none starts: the save caught it
      // running, and a restore tells it how it came back, which the restored
      // server hears of only after it runs on, as gVisor tells it once the
      // sandbox runs; a resume, that it ran on.
      active.endHeld = true;
      void sandboxRunsOn().then(() => {
        if (session.runtime?.activeExec === active)
          this.endExec(session, active);
      });
      return;
    }
    this.endExec(session, active);
  }

  /** Ends the session's active exec, which its runtime has ended. */
  private endExec(session: SessionEntry, active: ActiveExec): void {
    const actorIds = this.actorRecipients(session.record);
    const { capture } = active;
    const finishedAtMs = execTimestampAtOrAfterHistory(
      active.record,
      Date.now(),
    );
    finishExec(active.record, capture.completionStatus, finishedAtMs);
    if (capture.completionStatus === "interrupted") {
      active.record.interruptionReason = "controller_request";
    }
    if (active.commitCheckpoint && capture.completionStatus !== "interrupted") {
      const checkpointFailure = this.settleCheckpointOutcome(session, active);
      if (checkpointFailure) {
        capture.completionStatus = "error";
        active.record.status = "error";
        const message = appendExecMessage(
          active.record,
          "error",
          checkpointFailure,
        );
        if (active.emitActors) {
          this.emitToActors(
            actorIds,
            execMessageEvent(
              session.record.sessionId,
              active.record.execId,
              message,
            ),
          );
        }
      }
    }
    this.touchSession(session, finishedAtMs);
    if (session.runtime?.activeExec?.record.execId === active.record.execId) {
      session.runtime.activeExec = undefined;
    }
    if (session.record.status !== "quarantined") {
      session.record.status = session.runtime
        ? "live_idle"
        : session.record.status;
    }
    this.persist(session);
    if (active.emitActors) {
      this.emitToActors(
        actorIds,
        execFinishedEvent(session.record.sessionId, active.record),
      );
      this.emitToActors(actorIds, {
        type: "session/statusChanged",
        sessionId: session.record.sessionId,
        status: session.record.status,
      });
    }
    this.disposeActive(active);
    if (session.record.status === "quarantined") {
      void this.stopRuntime(session).catch((error) => {
        this.appendQuarantineReason(
          session,
          "runtime termination failed",
          error,
        );
      });
    }
    active.resolveCompletion();
  }

  private containRuntimeFailure(
    session: SessionEntry,
    active: ActiveExec | undefined,
    reason: string,
  ): void {
    if (!session.runtime) return;
    let message: ExecMessageRecord | undefined;
    if (active) {
      active.capture.completionStatus = "error";
      finishExec(
        active.record,
        "error",
        execTimestampAtOrAfterHistory(active.record, Date.now()),
      );
      message = appendExecMessage(active.record, "error", reason);
      session.runtime.activeExec = undefined;
    }
    this.terminalizeRuntimeExecs(session, "runtime_stopped", false);
    this.setQuarantinedState(session, reason);
    // Quarantined whatever comes of its persisting; told only once the state
    // generation has moved on.
    let tellable = true;
    try {
      this.persist(session);
    } catch (persistError) {
      tellable = !(persistError instanceof StateGenerationNotMoved);
      session.record.quarantineReason = `${reason}\nquarantine persistence failed: ${failureDetail(
        persistError,
      )}`;
      session.recovery.lastError = session.record.quarantineReason;
      if (!tellable)
        report(
          `session ${session.record.sessionId} is quarantined untold: ${failureMessage(persistError)}`,
          session.record,
        );
    }
    const runtime = session.runtime;
    try {
      runtime.unsubscribe();
    } catch (unsubscribeError) {
      this.appendQuarantineReason(
        session,
        "runtime unsubscribe failed",
        unsubscribeError,
      );
    }
    void this.transport(session)
      .terminate(runtime.handle)
      .then(
        () => {
          if (session.runtime === runtime) session.runtime = undefined;
          if (tellable)
            return this.removeEndedHostFiles(session, runtime.handle);
        },
        (terminateError) => {
          this.appendQuarantineReason(
            session,
            "runtime termination failed",
            terminateError,
          );
        },
      );
    const actorIds = this.actorRecipients(session.record);
    if (!tellable) {
      if (active) {
        this.disposeActive(active);
        active.resolveCompletion();
      }
      return;
    }
    if (active?.emitActors && message) {
      this.emitToActors(
        actorIds,
        execMessageEvent(
          session.record.sessionId,
          active.record.execId,
          message,
        ),
      );
      this.emitToActors(
        actorIds,
        execFinishedEvent(session.record.sessionId, active.record),
      );
    }
    this.emitToActors(actorIds, {
      type: "session/quarantined",
      sessionId: session.record.sessionId,
      reason: session.record.quarantineReason ?? reason,
    });
    this.emitToActors(actorIds, {
      type: "session/statusChanged",
      sessionId: session.record.sessionId,
      status: "quarantined",
      reason: session.record.quarantineReason ?? reason,
    });
    if (active) {
      this.disposeActive(active);
      active.resolveCompletion();
    }
  }

  /**
   * A checkpointed exec must end with exactly one valid commit, or one
   * preservation after an error. Returns the failure reason, if any, after
   * quarantining the session.
   */
  private settleCheckpointOutcome(
    session: SessionEntry,
    active: ActiveExec,
  ): string | undefined {
    const { capture } = active;
    const runtimeId = this.adapter(session).runtimeId;
    if (capture.checkpointOutcome === "invalid") {
      return this.failCheckpointCommit(
        session,
        `runtime ${runtimeId} emitted conflicting checkpoint outcomes for one exec`,
        active.record.execId,
      );
    }
    if (capture.checkpointOutcome === "preserved") {
      return capture.completionStatus === "error"
        ? undefined
        : this.failCheckpointCommit(
            session,
            `runtime ${runtimeId} preserved a checkpoint after a successful exec`,
            active.record.execId,
          );
    }
    // The exec left the committed checkpoint as it was, which stays, as the
    // runtime said, having been told it was committed.
    if (capture.checkpointOutcome === "unchanged") {
      return this.options.checkpointReuse &&
        this.checkpointStore.inspect(session.record.sessionId).checkpoint
        ? undefined
        : this.failCheckpointCommit(
            session,
            `runtime ${runtimeId} said an exec left the session's checkpoint unchanged, where it was told of none to keep`,
            active.record.execId,
          );
    }
    if (capture.checkpointOutcome !== "commit" || !capture.checkpointCommit) {
      return this.failCheckpointCommit(
        session,
        `runtime ${runtimeId} completed a checkpointed exec without emitting a checkpoint outcome; exactly one valid commit or error preservation is required`,
        active.record.execId,
      );
    }
    return this.commitCheckpointCommit(
      session,
      capture.checkpointCommit,
      active.record.execId,
    );
  }

  private commitCheckpointCommit(
    session: SessionEntry,
    checkpointCommit: RuntimeCheckpointCommit,
    execId?: string,
  ): string | undefined {
    let checkpoint: SessionCheckpoint;
    try {
      const adapter = this.adapter(session);
      if (checkpointCommit.runtimeId !== adapter.runtimeId) {
        throw new Error(
          `runtime ${adapter.runtimeId} emitted a ${checkpointCommit.runtimeId} checkpoint`,
        );
      }
      assertRuntimeCheckpointCompatible(adapter, checkpointCommit);
    } catch (error) {
      return this.failCheckpointCommit(session, failureDetail(error), execId);
    }
    // Before the checkpoint is written: a server whose generation is stale, as
    // one restored from a save the state directory moved on from, writes
    // nothing over what is newer.
    this.generation.bump();
    try {
      checkpoint = this.checkpointStore.writeCommit(
        session.record.sessionId,
        checkpointCommit,
      );
    } catch (error) {
      const message = failureDetail(error);
      return this.failCheckpointCommit(session, message, execId);
    }

    try {
      this.afterCheckpointCommitted(session, checkpoint);
      return undefined;
    } catch (error) {
      const detail = failureDetail(error);
      const reason = `checkpoint ${checkpoint.revision} committed, but its session metadata could not be persisted: ${detail}`;
      this.markQuarantined(session, reason);
      return reason;
    }
  }

  private failCheckpointCommit(
    session: SessionEntry,
    reason: string,
    execId?: string,
  ): string {
    this.generation.bump();
    this.emitToActors(this.actorRecipients(session.record), {
      type: "session/checkpointFailed",
      sessionId: session.record.sessionId,
      execId,
      reason,
    });
    this.markQuarantined(session, reason);
    return reason;
  }

  private commitCheckpointValue(
    session: SessionEntry,
    checkpointValue: unknown,
    runtimeId = this.adapter(session).runtimeId,
  ): void {
    this.generation.bump();
    const checkpoint = this.checkpointStore.writeCommit(
      session.record.sessionId,
      {
        runtimeId,
        codecId: "json-v1",
        codecVersion: 1,
        payloadKind: "json-inline",
        inlineJson: checkpointValue,
        compatibility: {},
      },
    );
    this.afterCheckpointCommitted(session, checkpoint);
  }

  private afterCheckpointCommitted(
    session: SessionEntry,
    checkpoint: SessionCheckpoint,
  ): void {
    session.record.checkpointRevision = checkpoint.revision;
    session.record.checkpointUpdatedAtMs = checkpoint.updatedAtMs;
    session.recovery = this.buildRecoveryState(session.record, checkpoint);
    this.touchSession(session, checkpoint.updatedAtMs);
    try {
      this.persist(session);
    } catch (error) {
      // Nothing of it is told before the state generation moves on.
      if (error instanceof StateGenerationNotMoved) throw error;
      // The checkpoint manifest is authoritative before catalog/history are
      // projected. Even if that projection fails, observers must not be told
      // that an already-committed checkpoint failed.
      this.tellCheckpointCommitted(session, checkpoint);
      throw error;
    }
    this.tellCheckpointCommitted(session, checkpoint);
  }

  private tellCheckpointCommitted(
    session: SessionEntry,
    checkpoint: SessionCheckpoint,
  ): void {
    this.emitToActors(this.actorRecipients(session.record), {
      type: "session/checkpointCommitted",
      sessionId: session.record.sessionId,
      checkpointRevision: checkpoint.revision,
      codecId: checkpoint.codecId,
      byteLength: checkpoint.byteLength,
    });
  }

  private finalizeInterruptedExec(session: SessionEntry, execId: string): void {
    const active = session.runtime?.activeExec;
    if (!active || active.record.execId !== execId || !session.runtime) return;
    const finishedAtMs = execTimestampAtOrAfterHistory(
      active.record,
      Date.now(),
    );
    active.capture.completionStatus = "interrupted";
    finishExec(active.record, "interrupted", finishedAtMs);
    active.record.interruptionReason = "controller_request";
    session.runtime.activeExec = undefined;
    this.touchSession(session, finishedAtMs);
    // Its exec ends for whoever waits on it however its end is persisted; one
    // that cannot be is the interrupt's to quarantine.
    try {
      this.persist(session);
      if (active.emitActors) {
        this.emitToActors(
          this.actorRecipients(session.record),
          execFinishedEvent(session.record.sessionId, active.record),
        );
      }
    } finally {
      this.disposeActive(active);
      active.resolveCompletion();
    }
  }

  private recordEvent(event: SessionEvent): void {
    observeSessionEvent(
      event,
      "sessionId" in event
        ? this.sessions.get(event.sessionId)?.record
        : undefined,
    );
    const occurredAtMs = Date.now();
    this.serverEventLog.append(event, occurredAtMs);
    if ("sessionId" in event) {
      this.sessions.get(event.sessionId)?.eventLog.append(event, occurredAtMs);
    }
  }

  private async failExecStartup(
    session: SessionEntry,
    record: ExecRecord,
    error: unknown,
  ): Promise<void> {
    if (!isPendingExec(record)) return;
    const observedAtMs = Date.now();
    const messageText = failureDetail(error);
    if (session.runtime?.activeExec?.record.execId === record.execId) {
      this.disposeActive(session.runtime.activeExec);
      session.runtime.activeExec.resolveCompletion();
      session.runtime.activeExec = undefined;
    }
    record.startedAtMs ??= Math.max(observedAtMs, record.submittedAtMs);
    const finishedAtMs = execTimestampAtOrAfterHistory(record, observedAtMs);
    this.touchSession(session, finishedAtMs);
    finishExec(record, "error", finishedAtMs);
    const message = appendExecMessage(record, "error", messageText);
    // Its end is on the disk before any client hears of it; one that cannot
    // be is what the quarantine below says, and is told only with the state
    // generation moved on.
    let tellable = true;
    try {
      this.persist(session);
    } catch (error) {
      tellable = !(error instanceof StateGenerationNotMoved);
    }
    if (tellable) {
      const actorIds = this.actorRecipients(session.record);
      this.emitToActors(
        actorIds,
        execMessageEvent(session.record.sessionId, record.execId, message),
      );
      this.emitToActors(
        actorIds,
        execFinishedEvent(session.record.sessionId, record),
      );
    }
    await this.quarantineSession(
      session,
      `exec startup failed: ${messageText}`,
    );
  }

  private disposeActive(active: ActiveExec): void {
    const dispose = active.dispose;
    active.dispose = undefined;
    dispose?.();
  }

  private touchSession(session: SessionEntry, observedAtMs = Date.now()): void {
    session.record.updatedAtMs = Math.max(
      observedAtMs,
      session.record.createdAtMs,
      session.record.updatedAtMs,
      session.record.checkpointUpdatedAtMs ?? 0,
    );
  }
}

function cloneExecRecord(record: ExecRecord): ExecRecord {
  return {
    ...record,
    messages: record.messages.map((message) => ({ ...message })),
  };
}
