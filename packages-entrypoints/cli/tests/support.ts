/** What the command is run in by a test: a home, MCP clients on PATH, and a Docker. */
import { fakeDocker, type FakeDockerOptions } from "@bayma/docker/testing";
import { Effect, FileSystem, Path, Stream } from "effect";
import { ChildProcess } from "effect/process";

export const IMAGE = "bayma:0.0.0";

/** Images Docker may have, `references`. */
export const having = (
  ...references: ReadonlyArray<string>
): NonNullable<FakeDockerOptions["images"]> =>
  Object.fromEntries(
    references.map((reference) => [
      reference,
      {
        Id: `sha256:${reference.length}`,
        RepoDigests: reference.includes("@") ? [reference] : null,
      },
    ]),
  );

/** A home with nothing in it, both clients, and a Docker. */
export const surroundings = Effect.fn("surroundings")(function* (
  options: FakeDockerOptions = { images: having(IMAGE) },
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* fs.makeTempDirectoryScoped({ prefix: "bayma-home-" });
  const docker = yield* fakeDocker(options);
  return {
    home,
    docker,
    env: {
      HOME: home,
      CODEX_HOME: home,
      PATH: path.join(import.meta.dirname, "clients"),
      DOCKER_HOST: `unix://${docker.socketPath}`,
      BAYMA_IMAGE: IMAGE,
    },
    /** The runs of the clients there were, a line each. */
    clientRuns: fs.readFileString(path.join(home, "clients.log")).pipe(
      Effect.orElseSucceed(() => ""),
      Effect.map((log) => log.split("\n").filter((line) => line !== "")),
    ),
  };
});

/** Starts the command as a program, with `args`. */
export const start = Effect.fnUntraced(function* (
  args: ReadonlyArray<string>,
  env: Readonly<Record<string, string>>,
  stdin: Stream.Stream<Uint8Array> = Stream.empty,
) {
  const child = yield* ChildProcess.make(
    Bun.which("bun") ?? "bun",
    [
      new URL("../../../packages/cli/src/main.ts", import.meta.url).pathname,
      ...args,
    ],
    { env: { ...env }, cwd: env["HOME"], stdin },
  );
  return {
    child,
    /** Its status and what it wrote, once it has ended. */
    ended: Effect.all(
      {
        status: Effect.map(child.exitCode, Number),
        stdout: Stream.mkString(Stream.decodeText(child.stdout)),
        stderr: Stream.mkString(Stream.decodeText(child.stderr)),
      },
      { concurrency: 3 },
    ),
  };
});

/** Runs the command as a program, to its end. */
export const run = (...given: Parameters<typeof start>) =>
  Effect.flatMap(start(...given), ({ ended }) => ended);
