/**
 * bayma's image, run as its servers and commands are: as whoever invokes it, with their home
 * mounted at its own path and the directory they launched from as its working directory, on the
 * machine's network, with the capabilities and seccomp profile CRIU needs to snapshot REPL sessions
 * within the container, and removed once it exits.
 */
import { Effect } from "effect";

import { type Environment, Invocation } from "./invocation.ts";
import { places } from "./paths.ts";

/** The image's commands this one runs. */
export type ImageCommand =
  "mcp-stdio" | "mcp-http" | "doctor" | "install-toolbelt";

/**
 * OpenTelemetry's standard variables, those set: bayma exports its own telemetry where they say
 * (packages-core/telemetry/src/settings.ts).
 */
const telemetry = (env: Environment): ReadonlyArray<string> =>
  Object.entries(env)
    .flatMap(([name, value]) =>
      name.startsWith("OTEL_") && value !== undefined && value !== ""
        ? [`${name}=${value}`]
        : [],
    )
    .toSorted();

/** The container that runs `command` of `image` with `args`. */
export const containerOf = Effect.fnUntraced(function* (
  image: string,
  command: ImageCommand,
  args: ReadonlyArray<string>,
) {
  const { uid, gid, home, cwd, env } = yield* Invocation;
  const { environment } = yield* places;
  // A stdio server reads its client on stdin, and shuts down when it ends.
  const stdin = command === "mcp-stdio";
  return {
    Image: image,
    Cmd: [command, ...args],
    User: `${uid}:${gid}`,
    Env: [
      ...Object.entries(environment).map(([name, value]) => `${name}=${value}`),
      ...telemetry(env),
    ],
    WorkingDir: cwd,
    AttachStdin: stdin,
    AttachStdout: true,
    AttachStderr: true,
    OpenStdin: stdin,
    StdinOnce: stdin,
    Tty: false,
    HostConfig: {
      AutoRemove: true,
      Binds: [`${home}:${home}`],
      CapAdd: ["CHECKPOINT_RESTORE", "SYS_PTRACE"],
      SecurityOpt: ["seccomp=unconfined"],
      // bayma runs as the user with their home mounted, so a network of its own would isolate
      // nothing; on the machine's, localhost is this machine to REPL sessions and OTLP endpoints,
      // and an HTTP server's 127.0.0.1, its default, is this machine's loopback, with no port to
      // publish.
      NetworkMode: "host",
    },
  };
});
