import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { basename, join } from "node:path";
import { writeBundleOneByte } from "./one-byte-source.ts";
import { readJson } from "./shared/files.ts";
import { runOrThrow } from "./shared/process.ts";
import { assertBundleShipsOwnTelemetry } from "./telemetry/boundary.ts";
import { recordArtifact } from "./telemetry/index.ts";

// The server is packages/server; its manifest is the one source of the
// product version, which the image is tagged with.
export const PACKAGE_DIR = "packages/server";
const ENTRYPOINT = join(PACKAGE_DIR, "src", "main.ts");
/**
 * The server, bundled for Node into a directory of its own, the image's
 * /opt/bayma: its entry, bayma.js, and its chunks beside it, which every
 * command imports but the sandbox hook, which runs on the path of a sandbox's
 * every save and restore, the entry and the few KB it shares alone loaded.
 */
export const BUNDLE_DIR = "bayma";
export const BUNDLE = join(BUNDLE_DIR, "bayma.js");

// Node prints an ExperimentalWarning for node:sqlite on every start; the
// state-directory lease is the one thing bayma uses it for, and the warning
// would otherwise land in every MCP client's log.
const SHEBANG = "#!/usr/bin/env -S node --disable-warning=ExperimentalWarning";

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
    join(repoRoot, "packages", "core", "package.json"),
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
  bundle: string;
}

/**
 * The server bundled for Node by bun build into `bundleDir`, as it writes it:
 * its entry, bayma.js, and its chunks.
 */
export async function bundleServer(
  repoRoot: string,
  bundleDir: string,
): Promise<void> {
  // A build's chunks are named by their content: those of one before go.
  rmSync(bundleDir, { recursive: true, force: true });
  mkdirSync(bundleDir, { recursive: true });
  await runOrThrow(
    [
      "bun",
      "build",
      join(repoRoot, ENTRYPOINT),
      "--target",
      "node",
      "--format",
      "esm",
      "--splitting",
      "--external",
      "bun:sqlite",
      "--banner",
      SHEBANG,
      "--entry-naming",
      basename(BUNDLE),
      "--outdir",
      bundleDir,
    ],
    { cwd: repoRoot },
  );
}

/**
 * Bundle the server for Node, its source one byte a character in V8's heap;
 * the bundle must report the version.
 */
export async function build(
  repoRoot: string,
  outDir: string,
): Promise<BuildResult> {
  const { version } = packageManifest(repoRoot);
  const bundleDir = join(outDir, BUNDLE_DIR);
  const bundle = join(outDir, BUNDLE);
  await bundleServer(repoRoot, bundleDir);
  writeBundleOneByte(bundleDir);
  if (!existsSync(bundle) || !readFileSync(bundle, "utf8").startsWith(SHEBANG))
    throw new Error(`bun build produced no bundle at ${bundle}`);
  const files = readdirSync(bundleDir).map((file) => join(bundleDir, file));
  for (const file of files) assertBundleShipsOwnTelemetry(file);
  chmodSync(bundle, 0o755);
  recordArtifact(
    BUNDLE_DIR,
    files.reduce((bytes, file) => bytes + statSync(file).size, 0),
  );
  const reported = (
    await runOrThrow(["node", bundle, "version"])
  ).stdout.trim();
  if (reported !== version) {
    throw new Error(
      `${BUNDLE} reports version ${reported}, expected ${version}`,
    );
  }
  return { version, bundle };
}
