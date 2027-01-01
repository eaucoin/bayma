/** The command as a program: what it says, writes and exits with, to the letter. */
import { expect, slow } from "@bayma/testing";
import { Effect, FileSystem, Path, Stream } from "effect";

import { having, IMAGE, run, start, surroundings } from "./support.ts";

const WHY = "starts programs";
const PULLED = "ghcr.io/eaucoin/bayma@sha256:aaaa";

slow(
  "init sets bayma up, status says so, and uninstall takes it off again",
  WHY,
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { home, docker, env, clientRuns } = yield* surroundings({
      images: having(IMAGE, PULLED),
    });
    const version = (yield* run(["version"], env)).stdout.trim();

    const before = yield* run(["status"], env);
    expect(before).toEqual({
      status: 0,
      stderr: "",
      stdout: `bayma ${version}
Docker: 29.0.0 at ${docker.socketPath}
image: bayma:0.0.0
toolbelt: not installed at ${home}/.local/share/bayma/toolbelt
installed for MCP clients: none
Claude Code: bayma is not registered
Codex: bayma is not registered
`,
    });

    const set = yield* run(["init"], env);
    const installed = /^installed bayma .* at (?<at>.*)$/mu.exec(set.stdout)
      ?.groups?.["at"];
    const registered =
      /^Codex: registered bayma, with .* -- (?<with>.*)$/mu.exec(set.stdout)
        ?.groups?.["with"];
    expect(registered).toEndWith(`${installed} mcp-stdio`);
    const [command, ...args] = (registered ?? "").split(" ");
    expect(set).toEqual({
      status: 0,
      stderr: "started\nstarted\n",
      stdout: `Docker 29.0.0 answers at ${docker.socketPath}
image bayma:0.0.0: present
installing the toolbelt bundled with bayma
checking each runtime with bayma doctor
installed bayma ${version} at ${installed}
Claude Code: registered bayma, with claude mcp add --scope user bayma -- ${registered}
Codex: registered bayma, with codex mcp add bayma -- ${registered}
For any other MCP client:
${JSON.stringify({ mcpServers: { bayma: { command, args } } }, null, 2)}
`,
    });
    expect(yield* clientRuns).toEqual([
      "claude mcp remove --scope user bayma",
      `claude mcp add --scope user bayma -- ${registered}`,
      "codex mcp remove bayma",
      `codex mcp add bayma -- ${registered}`,
    ]);
    expect((yield* docker.containers).map(({ spec }) => spec.Cmd)).toEqual([
      ["install-toolbelt"],
      ["doctor"],
    ]);

    const toolbelt = path.join(home, ".local/share/bayma/toolbelt");
    yield* fs.makeDirectory(toolbelt);
    yield* fs.writeFileString(
      path.join(toolbelt, ".bayma-toolbelt-version"),
      "0.0.0\n",
    );
    expect((yield* run(["status"], env)).stdout).toBe(`bayma ${version}
Docker: 29.0.0 at ${docker.socketPath}
image: bayma:0.0.0
toolbelt: 0.0.0 at ${toolbelt}
installed for MCP clients: ${version}
Claude Code: ${registered}
Codex: ${registered}
`);

    yield* fs.makeDirectory(path.join(home, ".cache/bayma"), {
      recursive: true,
    });
    const state = path.join(home, ".local/state/bayma");
    yield* fs.makeDirectory(path.join(state, "0123456789abcdef"), {
      recursive: true,
    });
    expect(yield* run(["uninstall"], env)).toEqual({
      status: 0,
      stderr: "",
      stdout: `Claude Code: removed bayma
Codex: removed bayma
removed the image ${PULLED}
removed the toolbelt bundled with bayma and bayma's commands for MCP clients, ${home}/.local/share/bayma
removed bayma's cache, ${home}/.cache/bayma
kept REPL sessions' state, in ${state}; uninstall --purge removes it
`,
    });
    // What BAYMA_IMAGE names was never pulled, so it stays.
    expect(docker.removedImages).toEqual([PULLED]);
    expect((yield* run(["uninstall", "--purge"], env)).stdout).toBe(
      `Claude Code: removed bayma
Codex: removed bayma
removed the image ${PULLED}
removing REPL sessions' state, of the 1 directory MCP clients launched bayma from: every REPL session's catalog entry, execution history, checkpoints, and process snapshots
removed REPL sessions' state, ${state}
`,
    );
    expect(yield* fs.exists(state)).toBe(false);
  }),
);

slow(
  "a launched server has the command's streams, its stdin's end, and its status",
  WHY,
  Effect.gen(function* () {
    const { docker, env } = yield* surroundings({
      images: having(IMAGE),
      exitStatus: () => 7,
    });
    const request = '{"jsonrpc":"2.0"}\n';
    expect(
      yield* run(
        ["mcp-stdio", "--max-sessions", "4"],
        env,
        Stream.make(new TextEncoder().encode(request)),
      ),
    ).toEqual({ status: 7, stdout: request, stderr: "started\n" });
    expect(yield* docker.containers).toMatchObject([
      {
        spec: { Cmd: ["mcp-stdio", "--max-sessions", "4"] },
        stdin: request,
        removed: true,
      },
    ]);
    // Attached and watched before it started, so that nothing it did was missed.
    expect(docker.asked.map(({ path }) => path.split("/").at(-1))).toEqual([
      "create",
      "attach",
      "wait",
      "start",
    ]);
  }),
);

slow(
  "a signal is the server's, and its status what it died of",
  WHY,
  Effect.gen(function* () {
    for (const [signal, status] of [
      ["SIGTERM", 143],
      ["SIGINT", 130],
      ["SIGHUP", 129],
    ] as const) {
      const { docker, env } = yield* surroundings();
      const { child, ended } = yield* start(["mcp-stdio"], env, Stream.never);
      yield* docker.started;
      yield* Effect.forkScoped(child.kill({ killSignal: signal }));
      expect((yield* ended).status).toBe(status);
      expect((yield* docker.containers).map((each) => each.signals)).toEqual([
        [signal],
      ]);
    }
  }),
);

slow(
  "what it cannot do, it says why, and exits with 1; what it is not asked right, with its usage, and 2",
  WHY,
  Effect.gen(function* () {
    const { docker, env } = yield* surroundings({});
    for (const [args, with_, stderr] of [
      [
        ["init"],
        {},
        "BAYMA_IMAGE names bayma:0.0.0, which Docker does not have",
      ],
      [
        ["doctor"],
        {},
        "BAYMA_IMAGE names bayma:0.0.0, which Docker does not have",
      ],
      [
        ["status", "--all"],
        {},
        "status takes no --all; see npx bayma-repl help",
      ],
      [
        ["mcp-stdio"],
        { XDG_DATA_HOME: "/srv/data" },
        `XDG_DATA_HOME is /srv/data, outside HOME (${env.HOME}), the one directory bayma's container is given: unset it, or set it to a directory under HOME`,
      ],
      [
        ["mcp-http"],
        { DOCKER_HOST: "tcp://10.0.0.1:2376" },
        "DOCKER_HOST is tcp://10.0.0.1:2376, but bayma reaches Docker only over a Unix socket: set it to unix://PATH, or unset it for /var/run/docker.sock",
      ],
    ] as const) {
      const { status, stderr: said } = yield* run(args, { ...env, ...with_ });
      expect([status, said]).toEqual([1, `bayma: ${stderr}\n`]);
    }
    expect(yield* docker.containers).toEqual([]);
    const help = yield* run(["help"], env);
    expect(help.stdout).toStartWith("Usage: npx bayma-repl <command>\n");
    expect(yield* run([], env)).toEqual(help);
    expect(yield* run(["dance"], env)).toEqual({
      status: 2,
      stdout: "",
      stderr: help.stdout,
    });
  }),
);
