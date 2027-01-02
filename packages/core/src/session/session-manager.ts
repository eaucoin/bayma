import { failureMessage } from "@bayma/core/failure";
import { Criu } from "@bayma/criu";
import {
  Cache,
  type Language,
  layer as languagesLayer,
} from "@bayma/languages";
import { Payload } from "@bayma/payload";
import type { layer } from "@bayma/persistence";
import { layer as cgroupLayer } from "@bayma/process";
import { layer as hostLayer } from "@bayma/runtime-host";
import {
  Clients,
  DEFAULT_MEMORY_BUDGET_BYTES,
  ENDS_APART,
  hostMemoryLayer,
  make,
  Measures,
  type MemoryBudget,
  Runtimes,
  Sessions,
  type SessionRuntime,
} from "@bayma/sessions";
import { Context, Duration, Effect, Layer, Predicate, Scope } from "effect";
import { run, runNow } from "../effect.ts";
import { cacheRoot } from "../paths.ts";
import type { RuntimeId } from "../runtime/id.ts";
import {
  processSnapshotter,
  type ProcessSnapshotter,
} from "../runtime/process-snapshots.ts";
import { appliedPayload } from "../runtime/payload-environment.ts";
import { SandboxSaveOutlived } from "../sandbox.ts";
import type { SessionEventRecord, SessionEventSink } from "./events.ts";
import type { ExecImage, ExecMessageRecord, ExecRecord } from "./exec-types.ts";
import type {
  DurabilityMode,
  ExecActivity,
  SandboxSave,
  SessionDetail,
  SessionRole,
  SessionSummary,
} from "./model.ts";
import { measures } from "./telemetry.ts";

export interface SessionCreatePolicy {
  durabilityMode: DurabilityMode;
}

/** The runtime memory budget, as @bayma/sessions has it, for what makes one piece by piece. */
export type RuntimeMemoryBudget = {
  -readonly [Key in keyof MemoryBudget]: MemoryBudget[Key];
};

export const RUNTIME_ENDS_APART_MS = Duration.toMillis(ENDS_APART);

/** The runtime memory budget of a server that is told none: 2 GiB. */
export const DEFAULT_RUNTIME_MEMORY_BUDGET_BYTES = DEFAULT_MEMORY_BUDGET_BYTES;

export interface SessionManagerOptions {
  maxSessions: number;
  /** How full, in percent of `maxSessions`, it warns from. */
  warnUsagePercent: number;
  defaultCols: number;
  defaultRows: number;
  /** The environment's snapshotter unless given; null for none. */
  processSnapshotter?: ProcessSnapshotter | null;
  /** Whether an actor's client is still there; every actor is unless given. */
  isActorLive?: (actorId: string) => boolean;
  /** How long a live actor whose client has no connection open may yet come back. */
  actorReconnectWindowMs?: (actorId: string) => number;
  runtimeMemoryBudget?: RuntimeMemoryBudget;
  /** Whether a runtime that can reads a checkpoint only as an exec does, and commits none left as it was. */
  checkpointReuse?: boolean;
  /** How durable the sessions it creates are: they come back from their checkpoints unless given. */
  resolveCreatePolicy?: () => SessionCreatePolicy;
  /** What runs its languages: the runtimes each has of its own unless given. */
  runtimes?: ReadonlyMap<RuntimeId, SessionRuntime>;
}

function validateTerminalDimension(name: string, value: number): void {
  if (!Number.isSafeInteger(value) || value < 1 || value > 65_535) {
    throw new Error(`${name} must be an integer between 1 and 65535`);
  }
}

export function validateSessionManagerOptions(
  options: SessionManagerOptions,
): void {
  if (!Number.isSafeInteger(options.maxSessions) || options.maxSessions < 1) {
    throw new Error("maxSessions must be a positive safe integer");
  }
  if (
    !Number.isFinite(options.warnUsagePercent) ||
    options.warnUsagePercent < 0 ||
    options.warnUsagePercent > 100
  ) {
    throw new Error("warnUsagePercent must be between 0 and 100");
  }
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
  validateTerminalDimension("defaultCols", options.defaultCols);
  validateTerminalDimension("defaultRows", options.defaultRows);
}

/** The server holds its stop for a save of its sandbox, and takes no new session and no new exec. */
export class ServerStopping extends Error {
  override readonly name = "ServerStopping";
}

/** What `error` is to what asks a manager, which knows some failures by their class. */
function asThrown(error: unknown): unknown {
  if (Predicate.isTagged(error, "ServerStopping"))
    return new ServerStopping(failureMessage(error));
  return Predicate.isTagged(error, "SaveOutlived")
    ? new SandboxSaveOutlived(failureMessage(error))
    : error;
}

type Service = Sessions["Service"];

/** What a server keeps in its state directory, as @bayma/persistence opened it. */
export type Stores = Layer.Success<ReturnType<typeof layer>>;

/**
 * The sessions @bayma/sessions runs, as what is not yet written in Effect asks
 * for them: by promises, and by calls that answer at once.
 */
export class SessionManager {
  private readonly languages: readonly Language[];
  private readonly sessions: Service;
  private readonly options: SessionManagerOptions;
  private loaded = false;
  private stopped: Promise<void> | undefined;

  private constructor(
    languages: readonly Language[],
    options: SessionManagerOptions,
    sessions: Service,
  ) {
    this.languages = languages;
    this.options = options;
    this.sessions = sessions;
  }

  /** The sessions of `kept`, until `scope` ends, in `languages`. */
  static async open(
    languages: readonly Language[],
    kept: Context.Context<Stores>,
    options: SessionManagerOptions,
    emit: SessionEventSink,
    scope: Scope.Scope,
  ): Promise<SessionManager> {
    const snapshotter =
      options.processSnapshotter === undefined
        ? processSnapshotter()
        : options.processSnapshotter;
    const criu = snapshotter ? Layer.succeed(Criu, snapshotter) : Layer.empty;
    const runtimes = options.runtimes
      ? Layer.succeed(Runtimes, options.runtimes)
      : languagesLayer(languages).pipe(
          Layer.provide([
            hostLayer.pipe(Layer.provide([cgroupLayer(), criu])),
            criu,
            Layer.succeed(Payload, appliedPayload()),
            Layer.succeed(Cache, { directory: cacheRoot() }),
            Layer.succeedContext(kept),
          ]),
        );
    const given = Layer.mergeAll(
      Layer.succeedContext(kept),
      runtimes,
      Layer.succeed(Clients, {
        tell: (actorIds, event) =>
          Effect.sync(() => {
            try {
              emit({ actorIds: [...actorIds], event: event as never });
            } catch {
              // Notifications project authoritative state and never control it.
            }
          }),
        isLive: (actorId) =>
          Effect.sync(() => options.isActorLive?.(actorId) ?? true),
        returnsWithin: (actorId) =>
          Effect.sync(() =>
            Duration.millis(options.actorReconnectWindowMs?.(actorId) ?? 0),
          ),
      }),
      Layer.succeed(Measures, measures),
      hostMemoryLayer(),
      criu,
    );
    const sessions = await run(
      Effect.flatMap(Layer.build(given), (context) =>
        Effect.provideContext(
          make({
            maxSessions: options.maxSessions,
            warnUsagePercent: options.warnUsagePercent,
            cols: options.defaultCols,
            rows: options.defaultRows,
            memoryBudget: options.runtimeMemoryBudget ?? {},
            checkpointReuse: options.checkpointReuse ?? false,
          }),
          context as Context.Context<Layer.Success<typeof given>>,
        ),
      ).pipe(Scope.provide(scope)),
    );
    return new SessionManager(languages, options, sessions);
  }

  private async ask<A, E>(
    use: (sessions: Service) => Effect.Effect<A, E>,
  ): Promise<A> {
    return run(Effect.mapError(use(this.sessions), asThrown));
  }

  private askNow<A, E>(use: (sessions: Service) => Effect.Effect<A, E>): A {
    return runNow(Effect.mapError(use(this.sessions), asThrown));
  }

  async loadCatalog(): Promise<void> {
    if (this.loaded) {
      throw new Error("session catalog may only be loaded once");
    }
    this.loaded = true;
    await this.ask(({ load }) => load);
  }

  /** The runtimes this engine hosts, in canonical order. */
  runtimeIds(): RuntimeId[] {
    return this.languages.map(({ runtimeId }) => runtimeId);
  }

  /** The runtime of a session that names none: only valid with exactly one. */
  private onlyRuntimeId(): RuntimeId {
    const [only, another] = this.runtimeIds();
    if (!only || another)
      throw new Error(
        "runtime must be selected when multiple runtimes are available",
      );
    return only;
  }

  list(): SessionSummary[] {
    return this.askNow(({ list }) => list) as SessionSummary[];
  }

  detail(sessionId: string): SessionDetail {
    return this.askNow(({ detail }) => detail(sessionId)) as SessionDetail;
  }

  execs(sessionId: string): ExecRecord[] {
    return this.askNow(({ execs }) => execs(sessionId)) as ExecRecord[];
  }

  exec(sessionId: string, execId: string): ExecRecord {
    return this.askNow(({ exec }) => exec(sessionId, execId)) as ExecRecord;
  }

  execMessages(
    sessionId: string,
    execId: string,
    fromSeq = 1,
  ): ExecMessageRecord[] {
    return this.exec(sessionId, execId).messages.filter(
      ({ seq }) => seq >= fromSeq,
    );
  }

  /** The image an exec's message `seq` showed, with its bytes. */
  async execImage(
    sessionId: string,
    execId: string,
    seq: number,
  ): Promise<ExecImage & { bytes: Uint8Array }> {
    return this.ask(({ image }) => image(sessionId, execId, seq)) as Promise<
      ExecImage & { bytes: Uint8Array }
    >;
  }

  events(sessionId: string, fromSeq = 1): SessionEventRecord[] {
    return this.askNow(({ events }) =>
      events(fromSeq, sessionId),
    ) as SessionEventRecord[];
  }

  serverEvents(fromSeq = 1): SessionEventRecord[] {
    return this.askNow(({ events }) => events(fromSeq)) as SessionEventRecord[];
  }

  execActivity(): ExecActivity {
    return this.askNow(({ activity }) => activity) as ExecActivity;
  }

  async create(
    actorId: string,
    title: string,
    cwd: string,
    role: SessionRole = "controller",
    runtimeId: RuntimeId = this.onlyRuntimeId(),
  ): Promise<SessionSummary> {
    const { durabilityMode } = this.options.resolveCreatePolicy?.() ?? {
      durabilityMode: "checkpointed",
    };
    return this.ask(({ create }) =>
      create({ actorId, title, cwd, role, runtimeId, durabilityMode }),
    ) as Promise<SessionSummary>;
  }

  async attach(
    sessionId: string,
    actorId: string,
    role: SessionRole,
  ): Promise<SessionSummary> {
    return this.ask(({ attach }) =>
      attach(sessionId, actorId, role),
    ) as Promise<SessionSummary>;
  }

  async detach(sessionId: string, actorId: string): Promise<SessionSummary> {
    return this.ask(({ detach }) =>
      detach(sessionId, actorId),
    ) as Promise<SessionSummary>;
  }

  async resize(
    sessionId: string,
    actorId: string,
    cols: number,
    rows: number,
  ): Promise<SessionSummary> {
    validateTerminalDimension("cols", cols);
    validateTerminalDimension("rows", rows);
    return this.ask(({ resize }) =>
      resize(sessionId, actorId, cols, rows),
    ) as Promise<SessionSummary>;
  }

  async submitExec(
    sessionId: string,
    actorId: string,
    code: string,
  ): Promise<{ sessionId: string; execId: string }> {
    return this.ask(({ submit }) => submit(sessionId, actorId, code));
  }

  async interrupt(sessionId: string, actorId: string): Promise<SessionSummary> {
    return this.ask(({ interrupt }) =>
      interrupt(sessionId, actorId),
    ) as Promise<SessionSummary>;
  }

  async close(sessionId: string, actorId: string): Promise<SessionSummary> {
    return this.ask(({ close }) =>
      close(sessionId, actorId),
    ) as Promise<SessionSummary>;
  }

  async releaseActor(actorId: string): Promise<void> {
    await this.ask(({ releaseActor }) => releaseActor(actorId));
  }

  async syncToStorage(): Promise<void> {
    await this.ask(({ sync }) => sync);
  }

  async collectGarbage(): Promise<number> {
    return this.ask(({ collectGarbage }) => collectGarbage);
  }

  async sandboxSaving(): Promise<SandboxSave> {
    return this.ask(({ saving }) => saving) as Promise<SandboxSave>;
  }

  async assertSandboxRestorable(): Promise<void> {
    await this.ask(({ assertRestorable }) => assertRestorable);
  }

  async sandboxRestored(
    snapshotAtMs: number,
    stopReason?: string,
  ): Promise<void> {
    await this.ask(({ restoredWithin }) =>
      restoredWithin(snapshotAtMs, stopReason),
    );
  }

  /** The server holds its stop, for `reason`, until releaseStop. */
  holdStop(reason: string): void {
    this.askNow(({ holdStop }) => holdStop(reason));
  }

  releaseStop(): void {
    this.askNow(({ releaseStop }) => releaseStop);
  }

  shutdown(): Promise<void> {
    this.stopped ??= this.ask(({ shutdown }) => shutdown);
    return this.stopped;
  }
}
