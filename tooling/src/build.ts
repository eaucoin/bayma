import { existsSync, mkdirSync, rmSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { readJson } from "./shared/files.ts";
import { runOrThrow } from "./shared/process.ts";
import { assertShipsOwnTelemetry } from "./telemetry/boundary.ts";
import { recordArtifact } from "./telemetry/index.ts";

// The server is packages-entrypoints/server; its manifest is the one source of the
// product version, which the image is tagged with.
export const PACKAGE_DIR = "packages-entrypoints/server";
const ENTRYPOINT = join(PACKAGE_DIR, "src", "main.ts");
/** The server, a program by itself, in a directory of its own, the image's /opt/bayma. */
export const PROGRAM_DIR = "bayma";
export const PROGRAM = join(PROGRAM_DIR, "bayma");

/**
 * The Bun a program carries unless another is asked for: the one that asks no
 * more of a processor than x86-64 does, as bayma runs wherever its image does.
 */
const TARGET = "bun-linux-x64-baseline";

export interface PackageManifest {
  name: string;
  version: string;
  [field: string]: unknown;
}

export function packageManifest(repoRoot: string): PackageManifest {
  const manifest = readJson<PackageManifest>(
    join(repoRoot, PACKAGE_DIR, "package.json"),
  );
  // The engine reports BAYMA_VERSION from its own manifest, and the image and
  // its payload are tagged with the server's; a divergence would ship an
  // image that reports a version other than its tag.
  const engine = readJson<PackageManifest>(
    join(repoRoot, "packages-core", "core", "package.json"),
  );
  if (manifest.version !== engine.version) {
    throw new Error(
      `the server's version ${manifest.version} does not match the engine's ${engine.version}`,
    );
  }
  return manifest;
}

export interface BuildResult {
  version: string;
  program: string;
}

/**
 * Compiles `entrypoint` ahead of time to a program that runs by itself, at
 * `program`, and returns the modules it holds. What it is compiled with is
 * pinned by the lock file, the Bun it carries among it. To `trim` it leaves out
 * of that Bun what the program never calls. Without `aot` the program carries
 * its JavaScript, and compiles it as it runs.
 */
export async function compile(
  repoRoot: string,
  entrypoint: string,
  program: string,
  {
    target = TARGET,
    aot = true,
    trim = false,
  }: { target?: string; aot?: boolean; trim?: boolean } = {},
): Promise<string[]> {
  const metafile = `${program}.meta.json`;
  await runOrThrow(
    [
      "bun",
      "compile",
      "--no-script",
      join(repoRoot, entrypoint),
      ...(aot ? [] : ["--no-aot"]),
      ...(trim ? ["--trim"] : []),
      "--target",
      target,
      "--compile-executable-path",
      createRequire(import.meta.url).resolve(`@oven/${target}/bin/bun`),
      "--outfile",
      program,
      `--metafile=${metafile}`,
    ],
    { cwd: repoRoot },
  );
  const { inputs } = readJson<{ inputs: Record<string, unknown> }>(metafile);
  rmSync(metafile);
  return Object.keys(inputs);
}

/** Compile the server; the program must report the version. */
export async function build(
  repoRoot: string,
  outDir: string,
): Promise<BuildResult> {
  const { version } = packageManifest(repoRoot);
  const program = join(outDir, PROGRAM);
  rmSync(join(outDir, PROGRAM_DIR), { recursive: true, force: true });
  mkdirSync(join(outDir, PROGRAM_DIR), { recursive: true });
  assertShipsOwnTelemetry(await compile(repoRoot, ENTRYPOINT, program));
  if (!existsSync(program))
    throw new Error(`bun compile produced no program at ${program}`);
  recordArtifact(PROGRAM_DIR, statSync(program).size);
  const reported = (await runOrThrow([program, "version"])).stdout.trim();
  if (reported !== version) {
    throw new Error(
      `${PROGRAM} reports version ${reported}, expected ${version}`,
    );
  }
  return { version, program };
}
