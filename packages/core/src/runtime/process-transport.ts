import { aggregateFailure } from "@bayma/core/failure";
import { Criu } from "@bayma/criu";
import { CGROUP_DIRECTORY, layer as cgroupLayer } from "@bayma/process";
import {
  layer as hostLayer,
  type Probe,
  type Runtime,
  RuntimeHost,
  type RuntimeProfile,
} from "@bayma/runtime-host";
import {
  Cause,
  Duration,
  Effect,
  Exit,
  Layer,
  ManagedRuntime,
  Predicate,
  PubSub,
  Scope,
} from "effect";
import { run, services } from "../effect.ts";
import { RuntimeMemoryKilled } from "./memory-kills.ts";
import {
  processSnapshotter,
  snapshotsUnavailable,
  unrestorable,
  type ProcessSnapshot,
  type ProcessSnapshotter,
} from "./process-snapshots.ts";
import type {
  RuntimeTransport,
  StartSessionInput,
  TransportChunkListener,
  TransportExitListener,
  TransportSessionHandle,
  TransportSnapshots,
} from "./transport.ts";

export type PromptProbe = Probe;

export interface ProcessTransportConfig {
  platformId: string;
  promptRe: RegExp;
  /** Runs before every spawn; a runtime that must build something does it here. */
  prepare?(): Promise<void>;
  command(input: StartSessionInput): {
    file: string;
    args: string[];
    env?: NodeJS.ProcessEnv;
  };
  interruptStrategy?: "write_ctrl_c" | "sigint" | "recycle";
  interruptProbe?(nonce: string): PromptProbe;
  /**
   * The line that has the runtime collect its garbage whole, where a
   * collection takes much off what a save of the sandbox holds of it
   * (RuntimeTransport.collectGarbage).
   */
  garbageCollectionProbe?(nonce: string): PromptProbe;
  /**
   * How long the runtime may take from its start to its first prompt, for a
   * runtime that builds or compiles something first.
   */
  startupTimeoutMs?: number;
  lineSubmitDelayMs?: number;
  /** False for a runtime whose processes CRIU cannot dump. */
  snapshots?: boolean;
  /** The environment's snapshotter unless given; null for none. */
  snapshotter?: ProcessSnapshotter | null;
  /**
   * What a host of `pid` that ended leaves in `scratchDir`
   * (RuntimeTransport.endedHostFiles).
   */
  endedHostFiles?(scratchDir: string, pid: number): string[];
  /** Where the cgroup the server runs in is: its own unless given. */
  cgroupDir?: string;
}

interface Session {
  handle: TransportSessionHandle;
  runtime: Runtime;
  /** What the runtime ends with. */
  scope: Scope.Closeable;
}

type Host = ManagedRuntime.ManagedRuntime<RuntimeHost, never>;

/** What runs runtimes, of a snapshotter and a cgroup. */
function hostOf(
  snapshotter: ProcessSnapshotter | null,
  cgroupDir: string,
): Host {
  const criu = snapshotter ? Layer.succeed(Criu, snapshotter) : Layer.empty;
  return ManagedRuntime.make(
    hostLayer.pipe(
      Layer.provide([cgroupLayer(cgroupDir), criu]),
      Layer.provide(services),
      Layer.orDie,
    ),
  );
}

// One host runs the runtimes of every transport of a snapshotter, so that
// one that starts while another moves the PID counter for both waits for it.
const hosts = new WeakMap<object, Host>();
const NO_SNAPSHOTTER = {};

function sharedHost(
  snapshotter: ProcessSnapshotter | null,
  cgroupDir: string | undefined,
): Host {
  if (cgroupDir !== undefined) return hostOf(snapshotter, cgroupDir);
  const key = snapshotter ?? NO_SNAPSHOTTER;
  const host = hosts.get(key) ?? hostOf(snapshotter, CGROUP_DIRECTORY);
  hosts.set(key, host);
  return host;
}

/** `failure` as a session takes it: an error, and its own for a kill for memory. */
function asError(failure: unknown): unknown {
  if (Predicate.isTagged(failure, "RuntimeKilledForMemory")) {
    const killed = failure as unknown as Extract<
      Effect.Error<Runtime["ended"]>,
      { _tag: "RuntimeKilledForMemory" }
    >;
    return new RuntimeMemoryKilled(killed.message, { limit: killed.limit });
  }
  if (Predicate.isTagged(failure, "RuntimeNeverPrompted")) {
    const never = failure as unknown as Error & { said: string; gone: unknown };
    return never.said === "" ? asError(never.gone) : new Error(never.message);
  }
  return Predicate.hasProperty(failure, "_tag") && failure instanceof Error
    ? new Error(failure.message)
    : failure;
}

/** Runs `effect`, what it fails with thrown as a session takes it. */
function asked<A, E>(effect: Effect.Effect<A, E>): Promise<A> {
  return run(Effect.mapError(effect, asError));
}

/**
 * Runtimes as sessions have them so far, by promises and listeners, each one
 * of @bayma/runtime-host's.
 */
export class ProcessTransport implements RuntimeTransport {
  private readonly sessions = new Map<string, Session>();
  private readonly config: ProcessTransportConfig;
  private readonly profile: RuntimeProfile<unknown>;
  private readonly host: Host;

  readonly snapshots?: TransportSnapshots;

  readonly collectGarbage?: (
    handle: TransportSessionHandle,
    timeoutMs: number,
  ) => Promise<void>;

  constructor(config: ProcessTransportConfig) {
    this.config = config;
    const { lineSubmitDelayMs, startupTimeoutMs, prepare } = config;
    if (
      lineSubmitDelayMs !== undefined &&
      (!Number.isSafeInteger(lineSubmitDelayMs) || lineSubmitDelayMs < 0)
    ) {
      throw new Error("line submit delay must be a non-negative integer");
    }
    const snapshotter =
      config.snapshots === false
        ? null
        : config.snapshotter !== undefined
          ? config.snapshotter
          : processSnapshotter();
    this.host = sharedHost(snapshotter, config.cgroupDir);
    this.profile = {
      command: (starting) => config.command(starting as StartSessionInput),
      prepare:
        prepare &&
        Effect.tryPromise({
          try: () => prepare.call(config),
          catch: (error) => error,
        }),
      prompt: new RegExp(
        config.promptRe.source,
        config.promptRe.flags.includes("g")
          ? config.promptRe.flags
          : `${config.promptRe.flags}g`,
      ),
      startup:
        startupTimeoutMs === undefined
          ? undefined
          : Duration.millis(startupTimeoutMs),
      interrupt: config.interruptStrategy ?? "write_ctrl_c",
      interruptProbe: config.interruptProbe,
      garbageProbe: config.garbageCollectionProbe,
      lineSubmitDelay: lineSubmitDelayMs
        ? Duration.millis(lineSubmitDelayMs)
        : undefined,
      snapshots: snapshotter !== null,
    };
    if (snapshotter) {
      this.snapshots = {
        snapshot: (handle, directory) => this.snapshot(handle, directory),
        restore: (input, snapshot, directory) =>
          this.open(input, (host) =>
            host.restore(this.profile, input, snapshot, directory),
          ),
        unrestorable,
        unavailableReason: () => snapshotsUnavailable(snapshotter),
      };
    }
    if (config.garbageCollectionProbe) {
      this.collectGarbage = (handle, timeoutMs) =>
        asked(
          this.require(handle).runtime.collectGarbage(
            Duration.millis(timeoutMs),
          ),
        );
    }
  }

  endedHostFiles(scratchDir: string, handle: TransportSessionHandle): string[] {
    return this.config.endedHostFiles?.(scratchDir, handle.pid) ?? [];
  }

  startSession(input: StartSessionInput): Promise<TransportSessionHandle> {
    return this.open(input, (host) => host.start(this.profile, input));
  }

  /** Keeps the runtime that `begin` begins as the session's. */
  private async open<E>(
    input: StartSessionInput,
    begin: (
      host: RuntimeHost["Service"],
    ) => Effect.Effect<Runtime, E, Scope.Scope>,
  ): Promise<TransportSessionHandle> {
    this.assertNewSession(input.sessionId);
    const scope = Scope.makeUnsafe();
    try {
      const runtime = await this.host.runPromise(
        Effect.flatMap(RuntimeHost, begin).pipe(
          Scope.provide(scope),
          Effect.mapError(asError),
        ),
      );
      this.assertNewSession(input.sessionId);
      const handle: TransportSessionHandle = {
        sessionId: input.sessionId,
        platformId: this.config.platformId,
        pid: await run(runtime.pid),
        cols: input.cols,
        rows: input.rows,
      };
      this.sessions.set(input.sessionId, { handle, runtime, scope });
      return handle;
    } catch (error) {
      await run(Scope.close(scope, Exit.void));
      throw error;
    }
  }

  private assertNewSession(sessionId: string): void {
    if (this.sessions.has(sessionId)) {
      throw new Error(`transport session ${sessionId} already exists`);
    }
  }

  private require(handle: TransportSessionHandle): Session {
    const session = this.sessions.get(handle.sessionId);
    if (!session || session.handle !== handle) {
      throw new Error(`unknown or stale transport session ${handle.sessionId}`);
    }
    return session;
  }

  private async snapshot(
    handle: TransportSessionHandle,
    directory: string,
  ): Promise<ProcessSnapshot> {
    const session = this.require(handle);
    const snapshot = await asked(session.runtime.snapshot(directory));
    this.sessions.delete(handle.sessionId);
    await run(Scope.close(session.scope, Exit.void));
    return snapshot;
  }

  async write(
    handle: TransportSessionHandle,
    data: Uint8Array | string,
  ): Promise<void> {
    await asked(this.require(handle).runtime.write(data));
  }

  async resize(
    handle: TransportSessionHandle,
    size: { cols: number; rows: number },
  ): Promise<void> {
    Object.assign(this.require(handle).handle, size);
  }

  async subscribe(
    handle: TransportSessionHandle,
    onChunk: TransportChunkListener,
    onExit?: TransportExitListener,
  ): Promise<() => void> {
    const { runtime } = this.require(handle);
    if (await run(runtime.isGone)) await asked(runtime.ended);
    const scope = Scope.makeUnsafe();
    const events = await run(Scope.provide(runtime.events, scope));
    let listening = true;
    await run(
      PubSub.take(events).pipe(
        Effect.flatMap((event) =>
          Effect.sync(() => {
            if (!listening) return;
            if (event._tag === "Output") onChunk(event.bytes);
            else onExit?.(asError(event.gone) as Error);
          }),
        ),
        // What a listener throws is the listener's.
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.failCause(cause)
            : Effect.void,
        ),
        Effect.forever,
        Effect.forkIn(scope),
      ),
    );
    return () => {
      listening = false;
      void run(Scope.close(scope, Exit.void));
    };
  }

  promptCount(handle: TransportSessionHandle): number {
    return Effect.runSync(this.require(handle).runtime.prompts);
  }

  async waitForInitialPrompt(
    handle: TransportSessionHandle,
    timeoutMs?: number,
  ): Promise<void> {
    await asked(
      this.require(handle).runtime.prompted(
        timeoutMs === undefined ? undefined : Duration.millis(timeoutMs),
      ),
    );
  }

  async interrupt(
    handle: TransportSessionHandle,
    timeoutMs?: number,
  ): Promise<"soft" | "recycle"> {
    const session = this.sessions.get(handle.sessionId);
    if (session?.handle !== handle) return "recycle";
    return run(
      session.runtime.interrupt(
        timeoutMs === undefined ? undefined : Duration.millis(timeoutMs),
      ),
    );
  }

  async terminate(handle: TransportSessionHandle): Promise<void> {
    const session = this.sessions.get(handle.sessionId);
    if (session?.handle !== handle) return;
    await asked(session.runtime.terminate);
    if (this.sessions.get(handle.sessionId) === session)
      this.sessions.delete(handle.sessionId);
    // Its end is told once what it printed before it has been read.
    void run(
      Effect.andThen(
        Effect.exit(session.runtime.ended),
        Scope.close(session.scope, Exit.void),
      ),
    );
  }

  async shutdown(): Promise<void> {
    const failures: unknown[] = [];
    for (const { handle } of [...this.sessions.values()]) {
      try {
        await this.terminate(handle);
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length > 0) {
      throw aggregateFailure("transport shutdown failed", failures);
    }
  }
}
