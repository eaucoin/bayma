import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { join } from "node:path";
import {
  digestOfFiles,
  PAYLOAD_MANIFEST,
  PayloadManifestFile,
} from "@bayma/payload";
import { RUNTIME_IDS, type RuntimeId } from "@bayma/model";
import { bindToolbelt, TOOLBELT_DIR } from "@bayma/toolbelt";
import { BunServices } from "@effect/platform-bun";
import { Effect, Schema } from "effect";
import { packageManifest } from "./build.ts";
import { hostPlatformId } from "./platforms.ts";
import type { ProvisionRecord } from "./provision/index.ts";
import { treeBytes, writeJson } from "./shared/files.ts";
import { recordArtifact, telemetryEnabled } from "./telemetry/index.ts";

// The payload: every toolchain bayma runs and the toolbelt built against
// them, assembled into the one directory bayma's image carries.

/**
 * Let whoever runs the payload use it: bayma's image runs as the user who
 * starts it, so every file is readable by anyone, and every directory and
 * program usable by anyone.
 */
function openToEveryone(directory: string): void {
  const paths = [
    directory,
    ...readdirSync(directory, { recursive: true, encoding: "utf8" }).map(
      (path) => join(directory, path),
    ),
  ];
  for (const path of paths) {
    const entry = lstatSync(path);
    if (entry.isSymbolicLink()) continue;
    const usable = entry.isDirectory() || entry.mode & 0o100 ? 0o555 : 0o444;
    chmodSync(path, (entry.mode & 0o7777) | usable);
  }
}

/** What the payload's manifest, `file`, says, which is one that bayma reads. */
export const readManifest = (file: string) =>
  Schema.decodeUnknownSync(PayloadManifestFile)(readFileSync(file, "utf8"));

/** The package of each runtime whose package is not named for it. */
const RUNTIME_PACKAGES: Partial<Record<RuntimeId, string>> = { c: "cpp" };

/**
 * What a process snapshot of runtime `runtimeId` needs the same to restore:
 * its files in the payload, placed at `root`, and the sources in `repoRoot` of
 * its package, which hold its host's program or speak with it, and those of
 * what every language's output is read by.
 */
export function runtimeSources(
  repoRoot: string,
  runtimeId: RuntimeId,
  root: string,
): string[] {
  const name = RUNTIME_PACKAGES[runtimeId] ?? runtimeId;
  return [
    root,
    ...["src", "session"]
      .map((part) => join(repoRoot, "packages-runtimes", name, part))
      .filter((directory) => existsSync(directory)),
    join(repoRoot, "packages-engine/languages/src"),
  ];
}

/**
 * Copy every provisioned runtime and the toolbelt into one directory and
 * describe it; returns the directory.
 */
export async function assemblePayload(
  repoRoot: string,
  record: ProvisionRecord,
  outDir: string,
): Promise<string> {
  const { version } = packageManifest(repoRoot);
  const platform = hostPlatformId();
  const directory = join(outDir, "payload");
  rmSync(directory, { recursive: true, force: true });
  mkdirSync(directory, { recursive: true });

  // Payload directory → the provisioned tree placed there.
  const placed = new Map<string, string>();
  for (const runtimeId of RUNTIME_IDS) {
    const provisioned = record.payloads[runtimeId];
    if (!provisioned)
      throw new Error(`no provisioned payload for ${runtimeId}`);
    const name = provisioned.payloadDirectory ?? runtimeId;
    const source = placed.get(name);
    if (source === undefined) {
      // verbatimSymlinks: a payload's internal links must stay relative, or
      // they would point back at the machine that built it.
      cpSync(provisioned.root, join(directory, name), {
        recursive: true,
        verbatimSymlinks: true,
      });
      rmSync(join(directory, name, ".provisioned"), { force: true });
      placed.set(name, provisioned.root);
    } else if (source !== provisioned.root) {
      throw new Error(
        `${runtimeId} and another runtime claim payload directory ${name}`,
      );
    }
  }
  if (!record.toolbelt)
    throw new Error("no provisioned toolbelt; run `bun run provision` first");
  cpSync(record.toolbelt, join(directory, TOOLBELT_DIR), {
    recursive: true,
    verbatimSymlinks: true,
  });
  openToEveryone(directory);
  // Digested as the image carries them.
  const runtimes: Record<string, unknown> = {};
  for (const runtimeId of RUNTIME_IDS) {
    const { payloadDirectory, env, envPaths, pathEnvPrepend, pins } =
      record.payloads[runtimeId]!;
    const root = payloadDirectory ?? runtimeId;
    const sources = runtimeSources(repoRoot, runtimeId, join(directory, root));
    const digest = await Effect.runPromise(
      digestOfFiles(sources).pipe(Effect.provide(BunServices.layer)),
    );
    runtimes[runtimeId] = { root, env, envPaths, pathEnvPrepend, pins, digest };
  }
  // Bound here, so this directory runs as a payload in place.
  await Effect.runPromise(
    bindToolbelt(directory).pipe(Effect.provide(BunServices.layer)),
  );
  const manifest = join(directory, PAYLOAD_MANIFEST);
  writeJson(manifest, { schemaVersion: 1, version, platform, runtimes });
  readManifest(manifest);
  openToEveryone(directory);
  if (telemetryEnabled())
    for (const name of [...placed.keys(), TOOLBELT_DIR])
      recordArtifact(`payload/${name}`, treeBytes(join(directory, name)));
  return directory;
}
