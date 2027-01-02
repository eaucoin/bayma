/**
 * bayma in its image, in a gVisor sandbox under Docker, as a host that saves whole sandboxes runs it:
 * saved by runsc beside Docker's shim, as a node's agent saves a pod's, and restored into a container
 * of its own. It needs root through sudo, runsc registered with Docker as the runtime BAYMA_SANDBOXED_BY
 * names, and Docker's experimental features, which restore a container from a checkpoint.
 */
import {
  answers,
  clientOf,
  clientWith,
  greet,
  ran,
  request,
  ServerFailed,
} from "@bayma/trial";
import {
  Config,
  Console,
  Effect,
  Exit,
  FileSystem,
  Path,
  Schedule,
  Schema,
} from "effect";
import { ChildProcess } from "effect/process";

import { docker, dockerSays, image, mounted } from "./container.ts";

/** How long a test of the sandbox may take, and what it needs: Docker's name of runsc. */
export const IN_SANDBOX = {
  millis: 900_000,
  needs: "BAYMA_SANDBOXED_BY",
} as const;

/** Where runsc keeps the state of the sandboxes Docker's containerd starts through gVisor's shim. */
const STATE = "/run/containerd/runsc/moby";
const PORT = 7290;
/** How long a client that asks nothing is kept. */
export const IDLE_TIMEOUT_MS = 30_000;

/** What a command run as root, which must succeed, says. */
export const rootSays = Effect.fnUntraced(function* (
  ...command: ReadonlyArray<string>
) {
  const { code, out, err } = yield* ran(ChildProcess.make("sudo", command));
  if (code !== 0) {
    return yield* new ServerFailed({ doing: command.join(" "), said: err });
  }
  return out.trim();
});

const runsc = (...args: ReadonlyArray<string>) =>
  rootSays("runsc", "--root", STATE, ...args);

const Status = Schema.fromJsonString(
  Schema.Struct({
    execsRunning: Schema.Number,
    execsQueued: Schema.Number,
    running: Schema.Array(
      Schema.Struct({ sessionId: Schema.String, execId: Schema.String }),
    ),
    idleSinceMs: Schema.NullOr(Schema.Number),
    generation: Schema.Number,
  }),
);

/** How a save leaves its sandbox, and by which of bayma's hooks it is told of it. */
interface Saving {
  /** Left running, its hook the server's own program; otherwise ended, and the image's program of C. */
  readonly leavesRunning?: true;
}

/** What `container` has said to its operator. */
const logs = (container: string) =>
  Effect.map(docker("logs", container), ({ out, err }) => out + err);

/** What a test of the sandbox has: a home, and what it runs in containers of their own. */
export const sandboxes = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const tried = yield* image;
  const runtime = yield* Config.String("BAYMA_SANDBOXED_BY");
  const { directory, state, options } = yield* mounted;
  const images = yield* fs.makeTempDirectoryScoped({ prefix: "bayma-saved-" });
  // What runsc leaves is root's, which nobody else removes.
  yield* Effect.addFinalizer(() =>
    Effect.ignore(rootSays("rm", "-rf", directory, images)),
  );
  const tokenFile = path.join(directory, "token");
  const saved = path.join(images, "checkpoint");
  const token = (text: string) => fs.writeFileString(tokenFile, `${text}\n`);

  /** A container of bayma's, made by docker's `how` and gone with the scope: what of it a test asks. */
  const contained = Effect.fnUntraced(function* (
    how: ReadonlyArray<string>,
    args: ReadonlyArray<string>,
  ) {
    const name = `bayma-trial-${crypto.randomUUID()}`;
    // What it said is what there is to find a failure by.
    yield* Effect.addFinalizer((exit) =>
      Effect.gen(function* () {
        if (Exit.isFailure(exit)) {
          yield* Console.error(`${name}:\n${yield* logs(name)}`);
        }
        yield* docker("rm", "--force", name);
      }).pipe(Effect.ignore),
    );
    const id = yield* dockerSays(
      ...how,
      `--runtime=${runtime}`,
      `--name=${name}`,
      "--hostname=bayma",
      `--publish=127.0.0.1::${PORT}`,
      ...options,
      tried,
      "mcp-http",
      "--host",
      "0.0.0.0",
      "--port",
      String(PORT),
      "--state-dir",
      state,
      "--default-durability",
      "checkpointed",
      "--client-idle-timeout-ms",
      String(IDLE_TIMEOUT_MS),
      "--token-file",
      tokenFile,
      ...args,
    );
    return {
      id,
      name,
      logs: logs(name),
      /** Waits for its end. */
      ended: dockerSays("wait", name),
      kill: dockerSays("kill", name),
      /** Waits until it has said `text`, for two minutes at most. */
      says: (text: string) =>
        logs(name).pipe(
          Effect.repeat({
            until: (said) => said.includes(text),
            schedule: Schedule.spaced("250 millis"),
            times: 480,
          }),
          Effect.filterOrFail(
            (said) => said.includes(text),
            (said) => new ServerFailed({ doing: `saying "${text}"`, said }),
          ),
          Effect.asVoid,
        ),
      address: dockerSays(
        "inspect",
        "--format={{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}",
        name,
      ),
      /** The port of this machine it answers on, once it does. */
      port: Effect.gen(function* () {
        const published = yield* dockerSays("port", name, String(PORT));
        const port = Number(published.split("\n")[0]?.split(":").at(-1));
        yield* answers(port);
        return port;
      }),
    };
  });

  return {
    directory,
    state,
    token,
    /** Runs bayma in a sandbox, with `args` besides. */
    run: (...args: ReadonlyArray<string>) =>
      contained(["run", "--detach"], args),
    /** Makes a container without starting it, what was saved its checkpoint. */
    restorable: Effect.gen(function* () {
      const made = yield* contained(["create"], []);
      const among = `/var/lib/docker/containers/${made.id}/checkpoints`;
      yield* rootSays("mkdir", "-p", among);
      yield* rootSays("cp", "-a", saved, `${among}/checkpoint`);
      return {
        ...made,
        restore: dockerSays("start", "--checkpoint=checkpoint", made.name),
        start: dockerSays("start", made.name),
      };
    }),
    /** Saves the sandbox of the container `id`, bayma's hook run in it first, as a node's agent does. */
    save: (id: string, { leavesRunning }: Saving = {}) => {
      // gVisor splits it at spaces, and runs its first word as a path.
      const hook =
        leavesRunning === undefined
          ? "/usr/local/bin/bayma-sandbox-hook"
          : "/opt/bayma/bayma sandbox-hook --leave-running";
      return runsc(
        "checkpoint",
        `--image-path=${saved}`,
        ...(leavesRunning === undefined ? [] : ["--leave-running"]),
        `--save-restore-exec-argv=${hook} --state-dir ${state}`,
        id,
      );
    },
    /** How many bytes the state of what was saved is, without its memory. */
    stateBytes: Effect.map(
      rootSays("stat", "--format=%s", `${saved}/checkpoint.img`),
      Number,
    ),
  };
});

/** Asks the server at `port` what it does. */
export const statusOf = (port: number, token: string) =>
  request(port, "GET", "/status", {
    headers: { authorization: `Bearer ${token}` },
  });

/** What it does. */
export const doingAt = (port: number, token: string) =>
  Effect.flatMap(statusOf(port, token), ({ text }) =>
    Schema.decodeEffect(Status)(text),
  );

/** A client that goes on with the server wherever `moveTo` last said it is. */
export const movingClient = Effect.fnUntraced(function* (
  port: number,
  token: string,
  directory: string,
) {
  const reached = yield* Effect.sync(() => ({ port, token }));
  const server = yield* clientOf(
    Effect.sync(() => ({
      port: reached.port,
      headers: { authorization: `Bearer ${reached.token}` },
    })),
  );
  yield* greet(server);
  return {
    ...clientWith(server, directory),
    stream: server.stream,
    /** Asks the server nothing, and hears that it answers. */
    ping: server.ask("ping", {}),
    moveTo: (next: number, with_: string) =>
      Effect.sync(() => {
        Object.assign(reached, { port: next, token: with_ });
      }),
  };
});
