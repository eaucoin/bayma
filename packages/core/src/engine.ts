import { resolve } from "node:path";
import { aggregateFailure } from "@bayma/core/failure";
import type { Language } from "@bayma/languages";
import { layer, StateDirectory } from "@bayma/persistence";
import { Context, Exit, Layer, Scope } from "effect";
import { run } from "./effect.ts";
import { RUNTIME_IDS } from "./runtime/id.ts";
import type { SessionEventSink } from "./session/events.ts";
import {
  SessionManager,
  validateSessionManagerOptions,
  type SessionManagerOptions,
} from "./session/session-manager.ts";
import { observeSessions } from "./session/telemetry.ts";
import { inSpan } from "./telemetry/record.ts";

// If initialization cannot prove that its runtimes stopped, retaining the
// state directory until process exit is safer than allowing another server
// to change the same state beside a runtime that may still be live.
const heldUntilExit = new Set<Scope.Scope>();

export interface EngineConfig extends SessionManagerOptions {
  stateDir: string;
}

export interface Engine {
  /** The languages it runs, in the product's order. */
  languages: readonly Language[];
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
  languages: readonly Language[],
  config: EngineConfig,
  emit: SessionEventSink,
): Promise<Engine> {
  return inSpan("bayma.start", {}, () => openEngine(languages, config, emit));
}

/** `languages`, each once and at least one, in the product's order. */
function hostedOf(languages: readonly Language[]): readonly Language[] {
  const hosted = RUNTIME_IDS.flatMap((runtimeId) =>
    languages.filter((language) => language.runtimeId === runtimeId),
  );
  if (hosted.length === 0)
    throw new Error("an engine runs at least one language");
  const twice = hosted.find(
    ({ runtimeId }, index) => hosted[index + 1]?.runtimeId === runtimeId,
  );
  if (twice) throw new Error(`language given twice: ${twice.runtimeId}`);
  return hosted;
}

async function openEngine(
  languages: readonly Language[],
  config: EngineConfig,
  emit: SessionEventSink,
): Promise<Engine> {
  validateSessionManagerOptions(config);
  const hosted = hostedOf(languages);
  // The state directory is its own until this ends.
  const scope = Scope.makeUnsafe();
  const release = () => run(Scope.close(scope, Exit.void));
  let manager: SessionManager;
  let stateDir: string;
  try {
    const kept = await run(
      Layer.buildWithScope(layer(resolve(config.stateDir)), scope),
    );
    stateDir = Context.get(kept, StateDirectory).directory;
    manager = await SessionManager.open(hosted, kept, config, emit, scope);
    await manager.loadCatalog();
  } catch (error) {
    try {
      await release();
    } catch (cleanupError) {
      heldUntilExit.add(scope);
      throw aggregateFailure(
        "Bayma catalog load failed and runtime cleanup was incomplete",
        [error, cleanupError],
      );
    }
    throw error;
  }
  const stopObservingSessions = observeSessions(() => manager.list());
  return {
    languages: hosted,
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
