/** bayma in its image, started as the bayma command starts it, in a home of its own. */
import {
  type Client,
  clientWith,
  greet,
  ran,
  serve as serveOn,
  type Server,
  ServerFailed,
} from "@bayma/trial";
import {
  Config,
  Effect,
  FileSystem,
  Option,
  Path,
  Schema,
  type Scope,
} from "effect";
import { ChildProcess, type ChildProcessSpawner } from "effect/process";

/** How long a test of the image may take, and what it needs: the image's name. */
export const IN_IMAGE = { millis: 900_000, needs: "BAYMA_IMAGE" } as const;

/** The image tried. */
export const image = Config.String("BAYMA_IMAGE").pipe(Effect.orDie);

/** What lets bayma snapshot its sessions' processes within its own container. */
export const SNAPSHOTTING = [
  "--cap-add=CHECKPOINT_RESTORE",
  "--cap-add=SYS_PTRACE",
  "--security-opt=seccomp=unconfined",
] as const;

/**
 * What lets the image's PID helper set the PID counter at once, as root in a container whose
 * /proc/sys is writable and which no AppArmor profile keeps from writing it, as Docker's own does,
 * rather than climb to it.
 */
export const SETTING_PIDS = [
  "--user=0:0",
  "--security-opt=systempaths=unconfined",
  "--security-opt=apparmor=unconfined",
] as const;

export const docker = (...args: ReadonlyArray<string>) =>
  ran(ChildProcess.make("docker", args));

/** What docker, which must succeed, says. */
export const dockerSays = Effect.fnUntraced(function* (
  ...args: ReadonlyArray<string>
) {
  const { code, out, err } = yield* docker(...args);
  if (code !== 0) {
    return yield* new ServerFailed({
      doing: `docker ${args.join(" ")}`,
      said: err,
    });
  }
  return out.trim();
});

/** A home, and the options that mount it at its own path for whoever owns it. */
export const mounted = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "bayma-" });
  // Whoever runs the tests, as the bayma command runs the image as whoever runs it.
  const { uid, gid } = yield* fs.stat(directory);
  const owner = [uid, gid].map(Option.getOrThrow).join(":");
  return {
    directory,
    state: path.join(directory, "state"),
    owner,
    options: [
      `--user=${owner}`,
      `--env=HOME=${directory}`,
      `--volume=${directory}:${directory}`,
      `--workdir=${directory}`,
    ],
  };
});

const Entrypoint = Schema.fromJsonString(Schema.Array(Schema.String));

/** What the image runs, as its users start it. */
export const entrypoint = Effect.gen(function* () {
  return yield* Effect.flatMap(
    dockerSays(
      "image",
      "inspect",
      "--format={{json .Config.Entrypoint}}",
      yield* image,
    ),
    Schema.decodeEffect(Entrypoint),
  );
});

/** How a container is started, where it is not as the bayma command starts one. */
export interface Started {
  /** More of docker's options. */
  readonly options?: ReadonlyArray<string>;
  /** Another image than the one tried. */
  readonly of?: string;
  /** The PID its server starts with, as if as many processes had started before it. */
  readonly firstPid?: number;
  /** Whether the PID counter is set there at once, as root, rather than climbed to. */
  readonly setsPids?: true;
}

/** A server in a container of its own. */
export interface Contained extends Client, Server {
  /** The container's name. */
  readonly container: string;
}

/** A home servers are started in, each in a container of its own. */
export interface Home {
  readonly directory: string;
  readonly state: string;
  /** Runs the image with `args` to its end, docker given `options` besides. */
  readonly run: (
    args: ReadonlyArray<string>,
    options?: ReadonlyArray<string>,
  ) => ReturnType<typeof docker>;
  /** Serves until the scope closes, which its container is gone by. */
  readonly serve: (
    started?: Started,
  ) => Effect.Effect<
    Contained,
    ServerFailed | Schema.SchemaError,
    ChildProcessSpawner.ChildProcessSpawner | Scope.Scope
  >;
}

/** A home for a test, every server in it a container of its own, as on a user's machine. */
export const home = Effect.gen(function* () {
  const tried = yield* image;
  const { directory, state, owner, options: mounts } = yield* mounted;
  return {
    directory,
    state,
    run: (args, options = []) =>
      docker("run", "--rm", ...mounts, ...options, tried, ...args),
    serve: Effect.fn("serve")(function* ({
      options = [],
      of = tried,
      firstPid,
      setsPids,
    } = {}) {
      const container = `bayma-trial-${crypto.randomUUID()}`;
      const serving = ["mcp-stdio", "--state-dir", state];
      const asOwner = [
        "setpriv",
        `--reuid=${owner.split(":")[0]}`,
        `--regid=${owner.split(":")[1]}`,
        "--clear-groups",
      ];
      const started =
        firstPid === undefined
          ? [of, ...serving]
          : [
              "--entrypoint=sh",
              of,
              "-c",
              'bayma-advance-pids "$0" && exec "$@"',
              String(firstPid - 1),
              ...(setsPids === undefined ? [] : asOwner),
              ...(yield* entrypoint),
              ...serving,
            ];
      const server = yield* serveOn(
        ChildProcess.make("docker", [
          "run",
          "--interactive",
          "--rm",
          `--name=${container}`,
          ...mounts,
          ...SNAPSHOTTING,
          ...(setsPids === undefined ? [] : SETTING_PIDS),
          ...options,
          ...started,
          "--default-durability",
          "checkpointed",
        ]),
      );
      yield* greet(server);
      return { ...server, ...clientWith(server, directory), container };
    }),
  } satisfies Home;
});
