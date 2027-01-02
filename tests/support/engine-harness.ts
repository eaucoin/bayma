import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { Cache } from "@bayma/languages";
import type {
  DurabilityMode,
  Exec,
  SessionEvent,
  SessionRole,
  SessionSummary,
} from "@bayma/model";
import { layer as cgroupLayer } from "@bayma/process";
import { bun } from "@bayma/runtime-bun";
import { layer as sandboxLayer } from "@bayma/sandbox";
import { type Engine, openEngine, snapshotterOn } from "@bayma/server";
import { Clients, type Sessions } from "@bayma/sessions";
import { layer as telemetryLayer } from "@bayma/telemetry";
import { BunServices } from "@effect/platform-bun";
import { Effect, Layer, Option, Scope } from "effect";
import { cacheDirectory, payloadLayer } from "./payload.ts";

// An in-process engine of Bun's sessions, driven the way the MCP layer
// drives it, with one actor id per connected client.

const DEFAULT_EVENT_TIMEOUT_MS = 5_000;
const EXEC_STATUSES_SETTLED = new Set(["ok", "error", "interrupted"]);

export interface EngineHarnessOptions {
  maxSessions?: number;
  warnUsagePercent?: number;
  stateDir?: string;
  /** How durable its sessions are: checkpointed unless given. */
  durabilityMode?: DurabilityMode;
}

interface EventWaiter {
  predicate: (event: SessionEvent) => boolean;
  resolve: (event: SessionEvent) => void;
  timeout: ReturnType<typeof setTimeout>;
}

/** One connected client: an actor id plus the events delivered to it. */
export class EngineActor {
  readonly actorId = `actor_${randomUUID().slice(0, 8)}`;
  readonly events: SessionEvent[] = [];
  private readonly waiters = new Set<EventWaiter>();
  private readonly harness: EngineHarness;

  constructor(harness: EngineHarness) {
    this.harness = harness;
  }

  create(
    title: string,
    cwd = process.cwd(),
    role: SessionRole = "controller",
  ): Promise<SessionSummary> {
    return this.harness.ask(({ create }) =>
      create({
        actorId: this.actorId,
        title,
        cwd,
        role,
        runtimeId: "bun",
        durabilityMode: this.harness.durabilityMode,
      }),
    );
  }

  attach(sessionId: string, role: SessionRole): Promise<SessionSummary> {
    return this.harness.ask(({ attach }) =>
      attach(sessionId, this.actorId, role),
    );
  }

  detach(sessionId: string): Promise<SessionSummary> {
    return this.harness.ask(({ detach }) => detach(sessionId, this.actorId));
  }

  submit(sessionId: string, code: string): Promise<{ execId: string }> {
    return this.harness.ask(({ submit }) =>
      submit(sessionId, this.actorId, code),
    );
  }

  interrupt(sessionId: string): Promise<SessionSummary> {
    return this.harness.ask(({ interrupt }) =>
      interrupt(sessionId, this.actorId),
    );
  }

  resize(
    sessionId: string,
    cols: number,
    rows: number,
  ): Promise<SessionSummary> {
    return this.harness.ask(({ resize }) =>
      resize(sessionId, this.actorId, cols, rows),
    );
  }

  close(sessionId: string): Promise<SessionSummary> {
    return this.harness.ask(({ close }) => close(sessionId, this.actorId));
  }

  /** Submit code and wait for its `exec/finished` event. */
  async run(
    sessionId: string,
    code: string,
    timeoutMs = DEFAULT_EVENT_TIMEOUT_MS,
  ): Promise<Exec> {
    const { execId } = await this.submit(sessionId, code);
    return this.waitForExec(sessionId, execId, timeoutMs);
  }

  async waitForExec(
    sessionId: string,
    execId: string,
    timeoutMs = DEFAULT_EVENT_TIMEOUT_MS,
  ): Promise<Exec> {
    await this.waitForEvent(
      (event) => event.type === "exec/finished" && event.execId === execId,
      timeoutMs,
    );
    const exec = await this.harness.ask((sessions) =>
      sessions.exec(sessionId, execId),
    );
    if (!EXEC_STATUSES_SETTLED.has(exec.status)) {
      throw new Error(`exec ${execId} finished with status ${exec.status}`);
    }
    return exec;
  }

  waitForEvent(
    predicate: (event: SessionEvent) => boolean,
    timeoutMs = DEFAULT_EVENT_TIMEOUT_MS,
  ): Promise<SessionEvent> {
    const existing = this.events.find(predicate);
    if (existing) return Promise.resolve(existing);
    return new Promise<SessionEvent>((resolve, reject) => {
      const waiter: EventWaiter = {
        predicate,
        resolve,
        timeout: setTimeout(() => {
          this.waiters.delete(waiter);
          reject(new Error("timed out waiting for session event"));
        }, timeoutMs),
      };
      this.waiters.add(waiter);
    });
  }

  deliver(event: SessionEvent): void {
    this.events.push(event);
    for (const waiter of [...this.waiters]) {
      if (waiter.predicate(event)) {
        clearTimeout(waiter.timeout);
        this.waiters.delete(waiter);
        waiter.resolve(event);
      }
    }
  }

  release(): Promise<void> {
    return this.harness.releaseActor(this);
  }
}

/** What an engine is run on, as the server has it, exporting nothing. */
const MACHINE = Layer.mergeAll(
  cgroupLayer(),
  sandboxLayer,
  payloadLayer,
  Layer.succeed(Cache, { directory: cacheDirectory }),
  telemetryLayer({
    environment: {},
    attributes: {},
    bearerTokenFile: Option.none(),
  }),
).pipe(Layer.provideMerge(BunServices.layer));

export class EngineHarness {
  private readonly actors: Map<string, EngineActor>;
  private stopped = false;

  readonly stateDir: string;
  readonly durabilityMode: DurabilityMode;
  private readonly engine: Engine;
  private readonly root: string;

  private constructor(
    engine: Engine,
    actors: Map<string, EngineActor>,
    durabilityMode: DurabilityMode,
    root: string,
  ) {
    this.engine = engine;
    this.actors = actors;
    this.stateDir = engine.stateDir;
    this.durabilityMode = durabilityMode;
    this.root = root;
  }

  static async launch(
    options: EngineHarnessOptions = {},
  ): Promise<EngineHarness> {
    const root = mkdtempSync(join(tmpdir(), "bayma-engine-"));
    const actors = new Map<string, EngineActor>();
    const engine = await Effect.runPromise(
      Effect.gen(function* () {
        return yield* openEngine({
          stateDir: resolve(options.stateDir ?? join(root, "state")),
          settings: {
            maxSessions: options.maxSessions ?? 8,
            warnUsagePercent: options.warnUsagePercent ?? 75,
            cols: 120,
            rows: 40,
            memoryBudget: {},
            checkpointReuse: false,
          },
          languages: [bun],
          clients: {
            ...Clients.defaultValue(),
            tell: (actorIds, event) =>
              Effect.sync(() => {
                for (const actorId of actorIds)
                  actors.get(actorId)?.deliver(event);
              }),
          },
          snapshotter: yield* snapshotterOn(process.env.PATH ?? ""),
        });
      }).pipe(
        Effect.provide(MACHINE),
        // What it runs on lasts as long as the tests do.
        Scope.provide(Scope.makeUnsafe()),
      ),
    );
    return new EngineHarness(
      engine,
      actors,
      options.durabilityMode ?? "checkpointed",
      root,
    );
  }

  ask<A, E>(
    use: (sessions: Sessions["Service"]) => Effect.Effect<A, E>,
  ): Promise<A> {
    return Effect.runPromise(use(this.engine.sessions));
  }

  list(): Promise<ReadonlyArray<SessionSummary>> {
    return this.ask(({ list }) => list);
  }

  actor(): EngineActor {
    const actor = new EngineActor(this);
    this.actors.set(actor.actorId, actor);
    return actor;
  }

  async releaseActor({ actorId }: EngineActor): Promise<void> {
    if (this.actors.delete(actorId))
      await this.ask(({ releaseActor }) => releaseActor(actorId));
  }

  /** Shut the engine down but keep the state directory (restart scenarios). */
  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    for (const actor of [...this.actors.values()]) await actor.release();
    await Effect.runPromise(this.engine.shutdown);
  }

  async close(): Promise<void> {
    await this.stop();
    rmSync(this.root, { recursive: true, force: true });
  }
}

export async function withEngine<T>(
  fn: (context: { harness: EngineHarness; actor: EngineActor }) => Promise<T>,
  options: EngineHarnessOptions = {},
): Promise<T> {
  const harness = await EngineHarness.launch(options);
  try {
    return await fn({ harness, actor: harness.actor() });
  } finally {
    await harness.close();
  }
}
