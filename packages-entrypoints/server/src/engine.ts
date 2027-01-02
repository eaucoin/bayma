/** The sessions a server runs, and what they are made of. */
import { Criu, layer as criuLayer, programsOn } from "@bayma/criu";
import { layer as languagesLayer } from "@bayma/languages";
import { layer as stateLayer, StateDirectory } from "@bayma/persistence";
import { layer as hostLayer } from "@bayma/runtime-host";
import {
  Clients,
  hostMemoryLayer,
  make,
  Measures,
  Runtimes,
  Sessions,
  type Settings,
} from "@bayma/sessions";
import { Context, Effect, Exit, Layer, Option, Path, Scope } from "effect";

import { type Languages } from "./languages.ts";
import { measures, observeSessions } from "./measures.ts";

/** What takes process snapshots, where bayma's image puts it: on the PATH `searched`, or nothing. */
export const snapshotterOn = Effect.fnUntraced(function* (searched: string) {
  const programs = yield* programsOn(searched);
  return Option.isSome(programs)
    ? Option.some(
        Context.get(yield* Layer.build(criuLayer(programs.value)), Criu),
      )
    : Option.none();
});

export interface EngineOptions {
  /** Where it keeps its state, made where there is none. */
  readonly stateDir: string;
  readonly settings: Settings;
  readonly languages: Languages;
  /** Whom its sessions' clients are. */
  readonly clients: (typeof Clients)["Service"];
  readonly snapshotter: Option.Option<Criu["Service"]>;
  /** What runs its languages: the runtimes each has of its own unless given. */
  readonly runtimes?: Runtimes["Service"];
}

/**
 * The sessions of `stateDir`, those the server before kept taken up, as the span `bayma.start`, until
 * they are shut down, as the span `bayma.shutdown`. Where its runtimes cannot be shown to have
 * stopped, the state directory is the server's own until the process ends: another server would else
 * change the same state beside a runtime that may still be live.
 */
export const openEngine = Effect.fnUntraced(function* ({
  stateDir,
  settings,
  languages,
  clients,
  snapshotter,
  runtimes,
}: EngineOptions) {
  const path = yield* Path.Path;
  const scope = yield* Scope.make();
  const criu = Option.match(snapshotter, {
    onNone: () => Layer.empty,
    onSome: (there) => Layer.succeed(Criu, there),
  });
  const layer = Layer.effect(
    Sessions,
    Effect.gen(function* () {
      const sessions = yield* make(settings);
      yield* sessions.load;
      yield* observeSessions(sessions);
      return sessions;
    }),
  ).pipe(
    Layer.provide([
      runtimes === undefined
        ? languagesLayer(languages).pipe(Layer.provide(hostLayer))
        : Layer.succeed(Runtimes, runtimes),
      hostMemoryLayer(),
      Layer.succeed(Clients, clients),
      Layer.succeed(Measures, measures),
    ]),
    Layer.provide(criu),
    Layer.provideMerge(stateLayer(path.resolve(stateDir))),
  );
  const engine = yield* Layer.build(layer).pipe(
    Scope.provide(scope),
    Effect.onError(() => Scope.close(scope, Exit.void)),
    Effect.withSpan("bayma.start"),
  );
  const sessions = Context.get(engine, Sessions);
  return {
    sessions,
    /** As it physically is. */
    stateDir: Context.get(engine, StateDirectory).directory,
    shutdown: Effect.andThen(
      sessions.shutdown,
      Scope.close(scope, Exit.void),
    ).pipe(Effect.withSpan("bayma.shutdown")),
  };
});
export type Engine = Effect.Success<ReturnType<typeof openEngine>>;
