/** A server, from its start to the status it ends with. */
import { type Ending, endings } from "@bayma/core";
import { aggregateFailure, failureDetail } from "@bayma/core/failure";
import {
  actorOf,
  type HttpClients,
  clientsOf,
  definitionOf,
  makeStdioClient,
  serveHttp as listen,
  STDIO_ACTOR,
} from "@bayma/mcp-surface";
import { makeHeldStop, serveHook } from "@bayma/sandbox-hook";
import { type Clients } from "@bayma/sessions";
import { report } from "@bayma/telemetry";
import { installInBackground } from "@bayma/toolbelt";
import {
  Cause,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Option,
  Queue,
  Scope,
} from "effect";

import { type Engine, openEngine, snapshotterOn } from "./engine.ts";
import { LANGUAGES } from "./languages.ts";
import { Own } from "./own.ts";
import { placesOf } from "./places.ts";
import { type HttpSettings, type ServerSettings } from "./settings.ts";

/** What a server serves on, once it does. */
interface Surface {
  /** What a signal does to it. */
  readonly signalled: (signal: Ending) => Effect.Effect<void>;
  /** Serves its clients no more. */
  readonly close: Effect.Effect<void>;
}

/** Ends the server with a status, once. */
type Stop = (status: number) => Effect.Effect<void>;

/**
 * Serves the sessions of a server on what `serve` makes, until that, a signal or the sandbox's host
 * stops it: the status it ends with. The toolbelt is installed meanwhile, as `bayma install-toolbelt`
 * run by this same program installs it, in the environment the server was started with: a server
 * answers its clients at once, however long the copy takes.
 */
const serving = Effect.fnUntraced(function* <E extends Error, R>(
  settings: ServerSettings,
  clients: (typeof Clients)["Service"],
  {
    serve,
    unopened,
    unended,
  }: {
    readonly serve: (
      engine: Engine,
      stop: Stop,
    ) => Effect.Effect<Surface, E, R | Scope.Scope>;
    /** What is said where it could not be served, nor its sessions shut down after that. */
    readonly unopened: string;
    /** What is said of a shutdown that failed, before why. */
    readonly unended: Option.Option<string>;
  },
) {
  const own = yield* Own;
  const places = yield* placesOf(own.env, own.home);
  const toolbelt = yield* installInBackground(
    { file: own.program, args: ["install-toolbelt"] },
    own.env,
  );
  const engine = yield* openEngine({
    stateDir: Option.getOrElse(settings.stateDir, () => places.state(own.cwd)),
    settings,
    languages: LANGUAGES,
    clients,
    snapshotter: yield* snapshotterOn(own.env["PATH"] ?? ""),
  });
  const stopping = yield* Deferred.make<number>();
  const surfaces = yield* Scope.make();
  const surface = yield* serve(engine, (status) =>
    Effect.asVoid(Deferred.succeed(stopping, status)),
  ).pipe(
    Scope.provide(surfaces),
    Effect.catch((error) =>
      Effect.gen(function* () {
        yield* Scope.close(surfaces, Exit.void);
        yield* Effect.mapError(engine.shutdown, (unshut) =>
          aggregateFailure(unopened, [error, unshut]),
        );
        return yield* Effect.fail(error);
      }),
    ),
  );
  const signals = yield* endings;
  yield* Effect.forkScoped(
    Effect.forever(Effect.flatMap(Queue.take(signals), surface.signalled)),
  );

  const status = yield* Deferred.await(stopping);
  const installed = yield* Effect.forkChild(toolbelt.stop, {
    startImmediately: true,
  });
  yield* surface.close;
  yield* Scope.close(surfaces, Exit.void);
  const ended = yield* Effect.exit(engine.shutdown);
  yield* Fiber.join(installed);
  if (Exit.isSuccess(ended)) {
    return status;
  }
  const error = Cause.squash(ended.cause);
  const why = Option.match(unended, {
    onNone: () => error,
    onSome: (said) => aggregateFailure(said, [error]),
  });
  yield* report(`Bayma shutdown failed: ${failureDetail(why)}`, {}, "Error");
  return 1;
});

/** What a client is told of the server, and may ask of it. */
const definition = (
  { tokens, durabilityMode }: ServerSettings,
  { sessions }: Engine,
  actor: Parameters<typeof definitionOf>[0]["actorOf"],
) =>
  definitionOf({
    languages: LANGUAGES,
    sessions,
    tokens,
    durabilityMode,
    actorOf: actor,
  });

/**
 * Serves over stdin and stdout, until its client closes them, or a signal comes, as `docker stop`
 * sends one: either way it shuts down once, which is when it snapshots its sessions.
 */
export const serveStdio = Effect.fnUntraced(function* (
  settings: ServerSettings,
) {
  const client = yield* makeStdioClient;
  return yield* serving(settings, client.clients, {
    unopened: "MCP stdio connection failed and cleanup was incomplete",
    unended: Option.none(),
    serve: Effect.fnUntraced(function* (engine, stop) {
      // Its client is in the sandbox with it, so a restore leaves the server nothing to start again
      // but its sessions to tell.
      yield* serveHook({
        stateDir: engine.stateDir,
        sessions: engine.sessions,
        endIdle: Effect.void,
        restored: Effect.void,
        stop: Option.none(),
      });
      const { closed } = yield* client.serve(
        definition(settings, engine, () => STDIO_ACTOR),
      );
      yield* Effect.forkScoped(Effect.andThen(closed, stop(0)));
      return { signalled: () => stop(0), close: Effect.void };
    }),
  });
});

/** Serves over HTTP, until a signal comes: SIGTERM's stop is held for a save of the sandbox, where it is told to. */
export const serveHttp = Effect.fnUntraced(function* ({
  server: settings,
  http: options,
  stopWait,
}: HttpSettings) {
  const clients: HttpClients = new Map();
  return yield* serving(settings, clientsOf(clients), {
    unopened: "MCP HTTP listen failed and engine cleanup was incomplete",
    unended: Option.some("HTTP MCP shutdown failed"),
    serve: Effect.fnUntraced(function* (engine, stop) {
      const { sessions, stateDir } = engine;
      const http = yield* listen(options, {
        definition: definition(settings, engine, ({ sessionId }) =>
          // Every call is of a session, which is its client's.
          actorOf(Option.getOrElse(sessionId, () => "")),
        ),
        sessions,
        clients,
      });
      const held = yield* makeHeldStop({
        wait: stopWait,
        sessions,
        stop: stop(0),
      });
      yield* serveHook({
        stateDir,
        sessions,
        endIdle: http.endIdle,
        restored: http.restored,
        stop: Option.some(held),
      });
      yield* http.failed.pipe(
        Effect.flatMap((error) =>
          report(
            `MCP HTTP server failed: ${failureDetail(error)}`,
            {},
            "Error",
          ),
        ),
        Effect.andThen(stop(1)),
        Effect.forkScoped,
      );
      return {
        signalled: (signal) => (signal === "SIGTERM" ? held.begin : stop(0)),
        close: http.close,
      };
    }),
  });
});
