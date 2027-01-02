/**
 * The bayma command as npm has it: a program for each C library Linux has, and the shell script that
 * runs the one for this machine, with nothing installed beside them. It runs bayma's image of its own
 * version, so its version is the server's.
 */
import { BAYMA_VERSION } from "@bayma/core/version";
import { produced, repository } from "@bayma/development";
import { Effect, FileSystem, Path } from "effect";

import {
  compile,
  type Compiled,
  isOfVersion,
  shipsNoneOfDevelopment,
} from "./compile.ts";

/** The command's own package in this repository. */
export const COMMAND_SOURCE = "packages-entrypoints/cli";
/** Its package's name, and its directory in what is built. */
export const COMMAND_PACKAGE = "bayma-repl";

/** The package's programs, by the directory of each. */
const PROGRAMS: Readonly<Record<string, Compiled>> = {
  "linux-x64": { target: "bun-linux-x64-baseline" },
  // Ahead of time it is compiled for the C library of where it is compiled alone.
  "linux-x64-musl": { target: "bun-linux-x64-musl-baseline", aot: false },
};

export const COMMAND_MANIFEST = {
  name: COMMAND_PACKAGE,
  version: BAYMA_VERSION,
  description:
    "Set up bayma, a durable engine for REPL sessions, and launch its MCP servers in Docker: npx bayma-repl init",
  license: "MIT",
  bin: { bayma: "bin/bayma" },
  repository: {
    type: "git",
    url: "git+https://github.com/eaucoin/bayma.git",
    directory: COMMAND_SOURCE,
  },
  homepage: "https://github.com/eaucoin/bayma",
} as const;

/** Makes the package in `dist`: where it is. */
export const buildCommand = Effect.fn("buildCommand")(function* (dist: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const source = path.join(yield* repository, COMMAND_SOURCE);
  const directory = path.join(dist, COMMAND_PACKAGE);
  const script = path.join("bin", "bayma");
  yield* fs.remove(directory, { recursive: true, force: true });
  yield* fs.makeDirectory(path.join(directory, "bin"), { recursive: true });
  yield* fs.writeFileString(
    path.join(directory, "package.json"),
    `${JSON.stringify(COMMAND_MANIFEST, null, 2)}\n`,
  );
  yield* fs.copyFile(path.join(source, script), path.join(directory, script));
  yield* fs.chmod(path.join(directory, script), 0o755);
  for (const [name, compiled] of Object.entries(PROGRAMS)) {
    const program = path.join(directory, name, "bayma");
    const modules = yield* compile(path.join(source, "src/main.ts"), program, {
      ...compiled,
      trim: true,
    });
    yield* shipsNoneOfDevelopment(modules);
    const { size } = yield* fs.stat(program);
    yield* produced(`${COMMAND_PACKAGE}-${name}`, Number(size));
  }
  yield* isOfVersion(path.join(directory, script), BAYMA_VERSION);
  return directory;
});
