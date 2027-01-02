/**
 * The command as its users have it: packed by npm of what `bun run build` made, installed as npx
 * installs it, and run in a home of its own against the image BAYMA_IMAGE names.
 */
import { BAYMA_VERSION } from "@bayma/core/version";
import { expect, slow } from "@bayma/testing";
import {
  clientWith,
  greet,
  ran,
  serve,
  ServerFailed,
  told,
} from "@bayma/trial";
import { Config, Effect, FileSystem, Path, Schedule, Schema } from "effect";
import { ChildProcess } from "effect/process";

const WHY = "bayma is run in its image";
const IN_IMAGE = { millis: 900_000, needs: "BAYMA_IMAGE" } as const;

/** The package, as it was built. */
const built = Effect.flatMap(Path.Path, (path) =>
  path.fromFileUrl(new URL("../../../dist/bayma-repl", import.meta.url)),
);

/** What a program, which must succeed, says. */
const says = Effect.fnUntraced(function* (
  command: string,
  args: ReadonlyArray<string>,
  options: ChildProcess.CommandOptions = {},
) {
  const { code, out, err } = yield* ran(
    ChildProcess.make(command, args, options),
  );
  if (code !== 0) {
    return yield* new ServerFailed({
      doing: [command, ...args].join(" "),
      said: out + err,
    });
  }
  return out;
});

const Packed = Schema.fromJsonString(
  Schema.NonEmptyArray(Schema.Struct({ filename: Schema.String })),
);

/** Waits for every container given `home` to be gone, as it is once its server has ended. */
const nothingRunsIn = (home: string) =>
  says("docker", ["ps", "--all", "--quiet", `--filter=volume=${home}`]).pipe(
    Effect.repeat({
      until: (containers) => containers.trim() === "",
      schedule: Schedule.spaced("250 millis"),
      times: 240,
    }),
    Effect.map((containers) => {
      expect(containers.trim()).toBe("");
    }),
  );

slow(
  "installed by npm, it sets bayma up, launches its server, checks it, and takes it off again",
  WHY,
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const image = yield* Config.String("BAYMA_IMAGE");
    const home = yield* fs.makeTempDirectoryScoped({ prefix: "bayma-home-" });
    const env = {
      PATH: [
        path.join(import.meta.dirname, "clients"),
        yield* Config.String("PATH"),
      ].join(":"),
      HOME: home,
      CODEX_HOME: home,
      BAYMA_IMAGE: image,
    };
    const options = { cwd: home, env, extendEnv: false };

    const [{ filename }] = yield* Effect.flatMap(
      says("npm", ["pack", "--json", `--pack-destination=${home}`], {
        ...options,
        cwd: yield* built,
      }),
      Schema.decodeEffect(Packed),
    );
    const prefix = path.join(home, "npm");
    yield* says(
      "npm",
      ["install", "--global", `--prefix=${prefix}`, path.join(home, filename)],
      options,
    );
    const installed = path.join(prefix, "bin/bayma");
    const bayma = (...args: ReadonlyArray<string>) =>
      says(installed, args, options);

    yield* bayma("init");
    const share = path.join(home, ".local/share/bayma");
    const command = path.join(share, "cli", BAYMA_VERSION, "bayma");
    const runs = Effect.map(
      fs.readFileString(path.join(home, "clients.log")),
      (log) => log.trim().split("\n"),
    );
    expect(yield* runs).toEqual([
      "claude mcp remove --scope user bayma",
      `claude mcp add --scope user bayma -- ${command} mcp-stdio`,
      "codex mcp remove bayma",
      `codex mcp add bayma -- ${command} mcp-stdio`,
    ]);

    // As an MCP client launches it: closing its stdin ends it, its server and the container.
    yield* Effect.scoped(
      Effect.gen(function* () {
        const server = yield* serve(
          ChildProcess.make(command, ["mcp-stdio"], options),
        );
        yield* greet(server);
        const session = yield* clientWith(server, home).create("bun");
        expect(told(yield* session.run("20 + 22"))).toBe("ok; 42");
      }),
    );
    yield* nothingRunsIn(home);
    // So it does where nothing was ever asked of it, with its server's status.
    yield* says(command, ["mcp-stdio"], options);
    yield* nothingRunsIn(home);

    expect(yield* bayma("doctor", "--runtime", "bun", "--format", "json")).toBe(
      '{"schemaVersion":1,"status":"passed","runtimes":["bun"],"processSnapshots":{"available":true}}\n',
    );
    const status = yield* bayma("status");
    for (const line of [
      `bayma ${BAYMA_VERSION}`,
      `image: ${image}`,
      `toolbelt: ${BAYMA_VERSION} at ${path.join(share, "toolbelt")}`,
      `installed for MCP clients: ${BAYMA_VERSION}`,
    ]) {
      expect(status).toContain(`${line}\n`);
    }

    yield* bayma("uninstall", "--purge");
    expect((yield* runs).slice(4)).toEqual([
      "claude mcp remove --scope user bayma",
      "codex mcp remove bayma",
    ]);
    for (const gone of [share, path.join(home, ".local/state/bayma")]) {
      expect(yield* fs.exists(gone)).toBe(false);
    }
    // The image BAYMA_IMAGE names was never pulled, so it stays.
    yield* says("docker", ["image", "inspect", image]);
  }),
  IN_IMAGE,
);

slow(
  "it runs where the C library is musl",
  WHY,
  Effect.gen(function* () {
    const said = yield* says("docker", [
      "run",
      "--rm",
      "--quiet",
      `--volume=${yield* built}:/bayma-repl:ro`,
      "node:24-alpine",
      "/bayma-repl/bin/bayma",
      "version",
    ]);
    expect(said).toBe(`${BAYMA_VERSION}\n`);
  }),
  IN_IMAGE,
);
