import { resolve } from "node:path";
import { aggregateFailure, failureMessage } from "@bayma/core/failure";
import { Histories, layer, StateDirectory } from "@bayma/persistence";
import { Context, Exit, Layer, Scope } from "effect";
import { run } from "./effect.ts";
import type { RuntimeAdapter } from "./runtime/adapter.ts";
import { RuntimeRegistry, type RuntimeBinding } from "./runtime/registry.ts";
import type { SessionEventSink } from "./session/events.ts";
import {
  SessionManager,
  validateSessionManagerOptions,
  type SessionManagerOptions,
} from "./session/session-manager.ts";
import { removeAllExecFileWorkspaces } from "./runtime/exec-files.ts";
import { observeSessions } from "./session/telemetry.ts";
import { inSpan, report } from "./telemetry/record.ts";

// If initialization cannot prove that its transport stopped, retaining the
// state directory until process exit is safer than allowing another runtime
// to mutate the same state beside a potentially live transport.
const heldUntilExit = new Set<Scope.Scope>();

export interface EngineConfig extends SessionManagerOptions {
  stateDir: string;
}

export interface Engine {
  registry: RuntimeRegistry;
  manager: SessionManager;
  /** Where it keeps its state, which it alone writes until its shutdown. */
  stateDir: string;
  shutdown: () => Promise<void>;
}

/**
 * Opens the engine on its state directory, as the span `bayma.start`; its
 * shutdown is `bayma.shutdown`.
 */
export async function createEngine(
  runtimes: readonly (RuntimeAdapter | RuntimeBinding)[],
  config: EngineConfig,
  emit: SessionEventSink,
): Promise<Engine> {
  return inSpan("bayma.start", {}, () => openEngine(runtimes, config, emit));
}

async function openEngine(
  runtimes: readonly (RuntimeAdapter | RuntimeBinding)[],
  config: EngineConfig,
  emit: SessionEventSink,
): Promise<Engine> {
  validateSessionManagerOptions(config);
  // The state directory is its own until this ends.
  const scope = Scope.makeUnsafe();
  const release = () => run(Scope.close(scope, Exit.void));
  let registry: RuntimeRegistry | undefined;
  let manager: SessionManager;
  let stateDir: string;
  try {
    const kept = await run(
      Layer.buildWithScope(layer(resolve(config.stateDir)), scope),
    );
    stateDir = Context.get(kept, StateDirectory).directory;
    registry = new RuntimeRegistry(runtimes);
    // A cleanup, which says what it could not do and never stops the start.
    const leftWorkspaces = removeAllExecFileWorkspaces(
      Context.get(kept, Histories).bundles,
    );
    if (leftWorkspaces)
      report(
        `bayma: could not remove the execs' file workspaces the server before left: ${failureMessage(leftWorkspaces)}`,
      );
    manager = new SessionManager(registry, kept, config, emit, scope);
    await manager.loadCatalog();
  } catch (error) {
    try {
      await registry?.shutdown();
      await release();
    } catch (cleanupError) {
      heldUntilExit.add(scope);
      throw aggregateFailure(
        "Bayma catalog load failed and transport cleanup was incomplete",
        [error, cleanupError],
      );
    }
    throw error;
  }
  const stopObservingSessions = observeSessions(() => manager.list());
  return {
    registry,
    manager,
    stateDir,
    shutdown: () =>
      inSpan("bayma.shutdown", {}, async () => {
        stopObservingSessions();
        await manager.shutdown();
        await release();
      }),
  };
}
