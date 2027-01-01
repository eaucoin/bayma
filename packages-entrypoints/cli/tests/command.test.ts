/** What the command does where things are not as they should be, and what it says of a pull. */
import { expect, live, slow, test } from "@bayma/testing";
import {
  Effect,
  FileSystem,
  Layer,
  Path,
  Predicate,
  Result,
  Sink,
  Stdio,
  Stream,
} from "effect";

import { command, Invocation, pullingSaid } from "../src/index.ts";
import { having, IMAGE, surroundings } from "./support.ts";

/** Runs the command in this process, as whoever `env` says: what it came to. */
const run = Effect.fnUntraced(function* (
  args: ReadonlyArray<string>,
  env: Readonly<Record<string, string>> & { readonly HOME: string },
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const program = path.join(env.HOME, "program");
  yield* fs.writeFileString(program, "the bayma command");
  const wrote = { stdout: "", stderr: "" };
  const keep = (to: keyof typeof wrote) => () =>
    Sink.forEach((data: string | Uint8Array) =>
      Effect.sync(() => {
        wrote[to] +=
          typeof data === "string" ? data : new TextDecoder().decode(data);
      }),
    );
  const ended = yield* Effect.result(
    Effect.provide(
      command(args),
      Layer.mergeAll(
        Stdio.layerTest({ stdout: keep("stdout"), stderr: keep("stderr") }),
        Layer.succeed(Invocation, {
          uid: 1000,
          gid: 1001,
          home: env.HOME,
          cwd: path.join(env.HOME, "project"),
          env,
          program,
        }),
      ),
    ),
  );
  return {
    ...wrote,
    status: Result.match(ended, {
      onSuccess: () => 0,
      onFailure: (failure) =>
        Predicate.isTagged(failure, "Exited") ? failure.status : undefined,
    }),
  };
});

/** What status says of Codex, where it has `launched` registered, which would not start. */
const broken = (launched: string, why: string): string =>
  `Codex: ${launched}, which is broken: ${why}; npx bayma-repl init registers bayma again`;
const lastLine = (text: string): string | undefined =>
  text.trimEnd().split("\n").at(-1);

live(
  "a container is its user's, in their home, able to snapshot, with OpenTelemetry's variables",
  Effect.gen(function* () {
    const { docker, env, home } = yield* surroundings();
    yield* run(["mcp-stdio", "--max-sessions", "4"], {
      ...env,
      OTEL_SERVICE_NAME: "bayma-ada",
      OTEL_EXPORTER_OTLP_ENDPOINT: "http://collector:4318",
      OTEL_EXPORTER_OTLP_HEADERS: "",
      XDG_STATE_HOME: `${home}/.state`,
      XDG_CACHE_HOME: "",
    });
    yield* run(["mcp-http", "--port", "7300"], env);
    const [stdio, http] = (yield* docker.containers).map(({ spec }) => spec);
    expect(stdio).toEqual({
      Image: IMAGE,
      Cmd: ["mcp-stdio", "--max-sessions", "4"],
      User: "1000:1001",
      Env: [
        `HOME=${home}`,
        `XDG_STATE_HOME=${home}/.state`,
        "OTEL_EXPORTER_OTLP_ENDPOINT=http://collector:4318",
        "OTEL_SERVICE_NAME=bayma-ada",
      ],
      WorkingDir: `${home}/project`,
      AttachStdin: true,
      AttachStdout: true,
      AttachStderr: true,
      OpenStdin: true,
      StdinOnce: true,
      Tty: false,
      HostConfig: {
        AutoRemove: true,
        Binds: [`${home}:${home}`],
        CapAdd: ["CHECKPOINT_RESTORE", "SYS_PTRACE"],
        SecurityOpt: ["seccomp=unconfined"],
        NetworkMode: "host",
      },
    });
    // Only a stdio server reads stdin.
    expect(http).toMatchObject({
      Cmd: ["mcp-http", "--port", "7300"],
      AttachStdin: false,
      OpenStdin: false,
      StdinOnce: false,
      HostConfig: { NetworkMode: "host" },
    });
  }),
);

live(
  "an XDG base directory outside HOME is refused, before anything is asked of Docker",
  Effect.gen(function* () {
    const { docker, env, home } = yield* surroundings();
    for (const value of ["/data", `${home}2/data`, "data", `${home}/../b`]) {
      expect(yield* run(["init"], { ...env, XDG_STATE_HOME: value })).toEqual({
        status: 1,
        stdout: "",
        stderr: `bayma: XDG_STATE_HOME is ${value}, outside HOME (${home}), the one directory bayma's container is given: unset it, or set it to a directory under HOME\n`,
      });
    }
    expect(docker.asked).toEqual([]);
  }),
);

slow(
  "a runtime the doctor finds broken leaves bayma registered, with a warning last",
  "starts programs",
  Effect.gen(function* () {
    const { env, home, clientRuns } = yield* surroundings({
      images: having(IMAGE),
      exitStatus: (asked) => (asked === "doctor" ? 1 : 0),
    });
    const { status, stdout } = yield* run(["init"], {
      ...env,
      XDG_DATA_HOME: `${home}/data`,
    });
    expect(status).toBe(0);
    expect(stdout).toContain(` at ${home}/data/bayma/cli/`);
    expect(yield* clientRuns).toHaveLength(4);
    expect(lastLine(stdout)).toBe(
      "warning: bayma doctor failed with status 1, so a runtime its report above names as failing does not work here; bayma is registered all the same, for the runtimes that do. npx bayma-repl doctor checks them again.",
    );
  }),
);

live(
  "without a toolbelt, nothing is installed or registered",
  Effect.gen(function* () {
    const { env, home, clientRuns } = yield* surroundings({
      images: having(IMAGE),
      exitStatus: (asked) => (asked === "install-toolbelt" ? 1 : 0),
    });
    const { status, stderr } = yield* run(["init"], env);
    expect([status, lastLine(stderr)]).toEqual([
      1,
      "bayma: bayma install-toolbelt failed with status 1, as it says above; bayma is not registered",
    ]);
    const fs = yield* FileSystem.FileSystem;
    expect(yield* fs.exists(`${home}/.local/share/bayma`)).toBe(false);
    expect(yield* clientRuns).toEqual([]);
  }),
);

slow(
  "a client that will not register bayma fails init, and one that is not here does not",
  "starts programs",
  Effect.gen(function* () {
    const { env } = yield* surroundings();
    const refused = yield* run(["init"], { ...env, FAKE_STATUS: "3" });
    expect(refused.status).toBe(1);
    expect(refused.stdout).toMatch(
      /^Claude Code: claude mcp add .* failed with status 3: $/mu,
    );
    const alone = yield* run(["init"], { ...env, PATH: "/nowhere" });
    expect(alone.status).toBe(0);
    expect(alone.stdout).toContain(
      "Codex: no codex on PATH, so not registered\n",
    );
  }),
);

slow(
  "upgrade says what it is from, and installs beside it",
  "starts programs",
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const { env, home } = yield* surroundings();
    const commands = `${home}/.local/share/bayma/cli`;
    yield* fs.makeDirectory(`${commands}/0.0.1`, { recursive: true });
    const { stdout } = yield* run(["upgrade"], env);
    expect(stdout).toMatch(
      /^Upgrading to bayma \S+ from 0\.0\.1\. MCP clients running now keep/u,
    );
    const [, now] = (yield* fs.readDirectory(commands)).toSorted();
    expect(yield* fs.readDirectory(`${commands}/${now}`)).toEqual(["bayma"]);
    expect(yield* fs.readFileString(`${commands}/${now}/bayma`)).toBe(
      "the bayma command",
    );
  }),
);

live(
  "status says which registration would not start bayma, and why",
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const { env, home } = yield* surroundings();
    const registered = Effect.fnUntraced(function* (
      launched: string,
      args: ReadonlyArray<string>,
    ) {
      yield* fs.writeFileString(
        `${home}/config.toml`,
        `[mcp_servers.bayma]\ncommand = "${launched}"\nargs = ${JSON.stringify(args)}\n`,
      );
      return lastLine((yield* run(["status"], env)).stdout);
    });
    expect(yield* registered("/gone/bayma", ["mcp-stdio"])).toBe(
      broken("/gone/bayma mcp-stdio", "/gone/bayma is not there to run"),
    );
    expect(yield* registered("gone", ["mcp-stdio"])).toBe(
      broken("gone mcp-stdio", "gone is not on PATH"),
    );
    expect(yield* registered("codex", ["/gone.js", "mcp-stdio"])).toBe(
      broken("codex /gone.js mcp-stdio", "/gone.js is not there"),
    );
    expect(yield* registered("codex", ["dance"])).toBe(
      broken("codex dance", "it does not run mcp-stdio"),
    );
    yield* fs.writeFileString(`${home}/config.toml`, "= nonsense");
    expect((yield* run(["status"], env)).stderr).toStartWith(
      `bayma: ${home}/config.toml cannot be read: `,
    );
  }),
);

live(
  "without Docker, status says why, and uninstall leaves the images",
  Effect.gen(function* () {
    const { env, home } = yield* surroundings();
    const without = { ...env, DOCKER_HOST: `unix://${home}/no.sock` };
    const status = yield* run(["status"], without);
    expect(status.status).toBe(0);
    expect(status.stdout).toContain(
      `Docker: No Docker Engine runs here (${home}/no.sock is missing): `,
    );
    expect(status.stdout).toContain(
      `image: ${IMAGE}, not known to be here without Docker\n`,
    );
    const { stdout } = yield* run(["uninstall"], without);
    expect(stdout.split("\n")[0]).toEndWith(
      "; bayma's images are left as they are",
    );
  }),
);

live(
  "nothing is taken off while a server runs",
  Effect.gen(function* () {
    const { docker, env, clientRuns } = yield* surroundings({
      images: having(IMAGE),
      running: [IMAGE],
    });
    expect((yield* run(["uninstall"], env)).stderr).toBe(
      "bayma: bayma runs in 1 container now, serving MCP clients: close them, then uninstall\n",
    );
    expect(docker.removedImages).toEqual([]);
    expect(yield* clientRuns).toEqual([]);
  }),
);

const EVENTS = [
  { status: "Pulling fs layer", id: "a" },
  { status: "Pulling fs layer", id: "b" },
  {
    status: "Downloading",
    id: "a",
    progressDetail: { current: 1_000_000, total: 4_000_000 },
  },
  {
    status: "Downloading",
    id: "b",
    progressDetail: { current: 0, total: 2_000_000 },
  },
  { status: "Digest: sha256:1234" },
  { status: "Download complete", id: "a" },
  { status: "Pull complete", id: "a" },
  { status: "Pull complete", id: "a" },
];

const said = (terminal: boolean) =>
  Stream.mkString(Stream.fromIterable(EVENTS).pipe(pullingSaid(terminal)));

test(
  "a pull is a line written again on a terminal, and a line a layer elsewhere",
  Effect.gen(function* () {
    expect(yield* said(false)).toBe(
      "pulled 1 of 2 layers, 4 of 6 MB downloaded\n",
    );
    const lines = (yield* said(true)).split("\r\u001B[K");
    expect(lines).toHaveLength(8);
    expect(lines.at(3)).toBe("pulled 0 of 2 layers, 1 of 4 MB downloaded");
    expect(lines.at(-1)).toBe("pulled 1 of 2 layers, 4 of 6 MB downloaded\n");
  }),
);
