import {
  copyFileSync,
  mkdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { compile, type PackageManifest, packageManifest } from "./build.ts";
import { runOrThrow } from "./shared/process.ts";
import { recordArtifact } from "./telemetry/index.ts";

// The bayma command, packages-entrypoints/cli, published to npm as
// `bayma-repl`: a program compiled ahead of time for each C library Linux has,
// and the shell script that runs the one for this machine, with nothing
// installed beside them. It runs bayma's image of its own version, so its
// version is the server's.

export const CLI_SOURCE_DIR = "packages-entrypoints/cli";
/** The package as it is published, in the build's output. */
export const CLI_PACKAGE = "bayma-repl";

/** The programs of the package, by the directory each is in, and the Bun it carries. */
const PROGRAMS = {
  "linux-x64": { target: "bun-linux-x64-baseline", aot: true },
  // Ahead of time it compiles for the C library of where it runs alone.
  "linux-x64-musl": { target: "bun-linux-x64-musl-baseline", aot: false },
};

export function cliManifest(repoRoot: string): PackageManifest {
  return {
    name: CLI_PACKAGE,
    version: packageManifest(repoRoot).version,
    description:
      "Set up bayma, a durable engine for REPL sessions, and launch its MCP servers in Docker: npx bayma-repl init",
    license: "MIT",
    bin: { bayma: "bin/bayma" },
    repository: {
      type: "git",
      url: "git+https://github.com/eaucoin/bayma.git",
      directory: CLI_SOURCE_DIR,
    },
    homepage: "https://github.com/eaucoin/bayma",
  };
}

/** Makes the package in `outDir`: where it is. */
export async function buildCli(
  repoRoot: string,
  outDir: string,
): Promise<string> {
  const manifest = cliManifest(repoRoot);
  const directory = join(outDir, CLI_PACKAGE);
  rmSync(directory, { recursive: true, force: true });
  mkdirSync(join(directory, "bin"), { recursive: true });
  writeFileSync(
    join(directory, "package.json"),
    `${JSON.stringify(manifest, null, 2)}\n`,
  );
  // Copied with its mode, which is a program's.
  copyFileSync(
    join(repoRoot, CLI_SOURCE_DIR, "bin", "bayma"),
    join(directory, "bin", "bayma"),
  );
  for (const [name, built] of Object.entries(PROGRAMS)) {
    const program = join(directory, name, "bayma");
    await compile(repoRoot, join(CLI_SOURCE_DIR, "src", "main.ts"), program, {
      ...built,
      trim: true,
    });
    recordArtifact(`${CLI_PACKAGE}-${name}`, statSync(program).size);
  }
  const reported = (
    await runOrThrow([join(directory, "bin", "bayma"), "version"])
  ).stdout.trim();
  if (reported !== manifest.version)
    throw new Error(
      `the bayma command reports version ${reported}, expected ${manifest.version}`,
    );
  return directory;
}
