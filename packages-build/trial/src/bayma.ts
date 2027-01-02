/** A server started for one test, in a home of its own. */
import { Config, Effect, FileSystem, Path, type Scope } from "effect";
import { type HttpClientError, type HttpMethod } from "effect/http";
import { ChildProcess, type ChildProcessSpawner } from "effect/process";

import { answers, type Asking, clientOf, type Reply, request } from "./http.ts";
import { payload, program } from "./program.ts";
import {
  type Asked,
  type Running,
  serve,
  type Server,
  ServerFailed,
  signal,
} from "./server.ts";
import { call, createSession, type Session, sessionOf } from "./session.ts";

/** A home a bayma is tried in: what one server leaves there, the next finds. */
export interface Home {
  /** Where the home is, the folder its sessions work in unless told otherwise. */
  readonly directory: string;
  readonly state: string;
  /** Starts bayma with `args`, and `env` besides what it has. */
  readonly command: (
    args: ReadonlyArray<string>,
    env?: Readonly<Record<string, string>>,
  ) => ChildProcess.StandardCommand;
  /** Serves MCP on its standard streams until the scope closes, already greeted. */
  readonly serve: (options?: {
    readonly args?: ReadonlyArray<string>;
    readonly env?: Readonly<Record<string, string>>;
  }) => Effect.Effect<
    Bayma,
    ServerFailed,
    ChildProcessSpawner.ChildProcessSpawner | Scope.Scope
  >;
  /** Serves MCP over HTTP, on a port of its own, until the scope closes. */
  readonly listen: (options?: {
    readonly args?: ReadonlyArray<string>;
    readonly env?: Readonly<Record<string, string>>;
  }) => Effect.Effect<
    Listening,
    ServerFailed,
    ChildProcessSpawner.ChildProcessSpawner | Scope.Scope
  >;
}

/** What a client that has greeted its server does there. */
export interface Client extends Asked {
  /** Creates a session of `runtime`, in the home unless another `cwd` is given. */
  readonly create: (
    runtime: string,
    cwd?: string,
  ) => Effect.Effect<Session, ServerFailed>;
  /** Takes control of a session that is there. */
  readonly takeUp: (id: string) => Effect.Effect<Session, ServerFailed>;
}

/** A server that runs. */
export interface Bayma extends Client, Server {
  /** What it has started that runs, and what that did, each by its PID. */
  readonly started: Effect.Effect<ReadonlyArray<number>>;
  /** Kills the server and all it started at once, as its container's end does. */
  readonly killed: Effect.Effect<void>;
}

/** A server that runs, for whoever reaches its port. */
export interface Listening extends Running {
  readonly port: number;
  /** A client whose every request carries what `headers` are then, which has greeted the server. */
  readonly client: (
    headers?: Effect.Effect<Readonly<Record<string, string>>>,
  ) => Effect.Effect<Client, ServerFailed, Scope.Scope>;
  /** Asks `path` of it. */
  readonly request: (
    method: HttpMethod.HttpMethod,
    path: string,
    asking?: Asking,
  ) => Effect.Effect<Reply, HttpClientError.HttpClientError>;
}

/** Greets `server` as a client does. */
export const greet = Effect.fn("greet")(function* (server: Asked) {
  const answered = yield* server.ask("initialize", {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo: { name: "trial", version: "1" },
  });
  yield* server.tell("notifications/initialized");
  return answered;
});

/** What a client of `server` does with sessions, which work in `directory` unless told otherwise. */
export const clientWith = (server: Asked, directory: string): Client => ({
  ...server,
  create: (runtime, cwd = directory) => createSession(server, runtime, cwd),
  takeUp: (id) =>
    Effect.as(
      call(server, "session.acquire_controller", { session_id: id }),
      sessionOf(server, id),
    ),
});

/** The processes that `pid` started, and those they did, however far down. */
const startedBy = (
  pid: number,
): Effect.Effect<ReadonlyArray<number>, never, FileSystem.FileSystem> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const tasks = `/proc/${pid}/task`;
    // One that has ended meanwhile has none.
    const threads = yield* Effect.orElseSucceed(
      fs.readDirectory(tasks),
      () => [],
    );
    const children = yield* Effect.forEach(threads, (thread) =>
      Effect.orElseSucceed(
        fs.readFileString(`${tasks}/${thread}/children`),
        () => "",
      ),
    );
    const own = children.flatMap((each) =>
      each.split(" ").flatMap((text) => (text === "" ? [] : [Number(text)])),
    );
    const theirs = yield* Effect.forEach(own, startedBy);
    return [...own, ...theirs.flat()];
  });

/** A port of this machine that nothing listens on. */
const freePort = Effect.acquireUseRelease(
  Effect.sync(() => Bun.serve({ port: 0, fetch: () => new Response() })),
  ({ port = 0 }) => Effect.succeed(port),
  (server) => Effect.promise(() => server.stop(true)),
);

const temporary = Config.String("TMPDIR").pipe(
  Config.withDefault("/tmp"),
  Effect.orDie,
);

/**
 * A home for a test. The toolbelt servers install, and what runtimes build once for every session,
 * are kept beside it from one test to the next, as on a user's machine.
 */
export const home = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* temporary;
  const shared = path.join(root, "bayma-trial");
  const directory = yield* fs.makeTempDirectoryScoped({
    directory: root,
    prefix: "trial-",
  });
  const [bayma, runsFrom] = yield* Effect.all([program, payload]);
  const state = path.join(directory, "state");
  const command: Home["command"] = (args, env = {}) =>
    ChildProcess.make(bayma, args, {
      cwd: directory,
      extendEnv: false,
      env: {
        HOME: directory,
        PATH: "/usr/local/bin:/usr/bin:/bin",
        LANG: "C.UTF-8",
        TMPDIR: root,
        XDG_DATA_HOME: path.join(shared, "data"),
        XDG_CACHE_HOME: path.join(shared, "cache"),
        BAYMA_PAYLOAD_DIR: runsFrom,
        BUN_IDLE_GC_SECONDS: "0",
        ...env,
      },
    });
  return {
    directory,
    state,
    command,
    serve: Effect.fn("serve")(function* ({ args = [], env } = {}) {
      const server = yield* serve(
        command(["mcp-stdio", "--state-dir", state, ...args], env),
      );
      yield* greet(server);
      const started = Effect.provideService(
        startedBy(server.pid),
        FileSystem.FileSystem,
        fs,
      );
      const killed = Effect.gen(function* () {
        // Stopped first, it starts none while they are found.
        yield* server.signal("SIGSTOP");
        const pids = yield* started;
        yield* server.signal("SIGKILL");
        yield* Effect.forEach(pids, (pid) => signal(pid, "SIGKILL"), {
          discard: true,
        });
        yield* server.ended;
      });
      return {
        ...server,
        ...clientWith(server, directory),
        started,
        killed,
      } satisfies Bayma;
    }),
    listen: Effect.fn("listen")(function* ({ args = [], env } = {}) {
      const port = yield* freePort;
      const {
        pid,
        said,
        signal: send,
        ended,
      } = yield* serve(
        command(
          ["mcp-http", "--port", String(port), "--state-dir", state, ...args],
          env,
        ),
      );
      yield* Effect.addFinalizer(() => send("SIGINT"));
      yield* Effect.raceFirst(
        answers(port),
        Effect.flatMap(Effect.andThen(ended, said), (why) =>
          Effect.fail(new ServerFailed({ doing: "starting", said: why })),
        ),
      );
      return {
        pid,
        said,
        signal: send,
        ended,
        port,
        client: Effect.fnUntraced(function* (headers) {
          const server = yield* clientOf(
            Effect.map(headers ?? Effect.succeed({}), (carried) => ({
              port,
              headers: carried,
            })),
          );
          yield* greet(server);
          yield* server.stream;
          return clientWith(server, directory);
        }),
        request: (method, asked, asking) =>
          request(port, method, asked, asking),
      } satisfies Listening;
    }),
  } satisfies Home;
}).pipe(Effect.orDie);
