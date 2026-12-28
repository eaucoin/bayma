import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { BUNDLE, packageManifest } from "./build.ts";
import { PAYLOAD_MANIFEST, type PayloadManifest } from "./payload.ts";
import { readJson } from "./shared/files.ts";
import { runOrThrow } from "./shared/process.ts";
import { recordArtifact, telemetryEnabled } from "./telemetry/index.ts";

// bayma's image: the server bundle and the payload, built from the
// repository's Dockerfile with the repository as its context. Publishing it
// is the release workflow's; this builds and tags it.

export const IMAGE_REPOSITORIES = ["bayma", "ghcr.io/eaucoin/bayma"] as const;

/** Every tag the image is built with: each repository at `version`. */
export function imageTags(version: string): string[] {
  return IMAGE_REPOSITORIES.map((repository) => `${repository}:${version}`);
}

/**
 * The image's label that says which runtimes it carries, as JSON: each one's
 * digest (packages/core/src/runtime/runtime-digest.ts), so that who replaces
 * one image by another can tell, of their labels alone, which sessions'
 * process snapshots the new one restores.
 */
export const RUNTIMES_LABEL = "io.github.eaucoin.bayma.runtimes";

/**
 * The `docker build` that builds the image in `repoRoot` with `tags`, its
 * runtimes' digests `digests`.
 */
export function imageBuildCommand(
  repoRoot: string,
  tags: string[],
  digests: Record<string, string>,
): string[] {
  return [
    "docker",
    "build",
    "--platform",
    "linux/amd64",
    "--file",
    join(repoRoot, "Dockerfile"),
    "--label",
    `${RUNTIMES_LABEL}=${JSON.stringify(digests)}`,
    ...tags.flatMap((tag) => ["--tag", tag]),
    repoRoot,
  ];
}

/** What `dockerfile` copies of the payload, each entry a layer of its own. */
export function payloadLayers(dockerfile: string): string[] {
  return Array.from(
    dockerfile.matchAll(
      /^COPY dist\/payload\/(\S+) \/opt\/bayma\/payload\/(\S+)$/gm,
    ),
    ([, source, destination]) => {
      if (source !== destination)
        throw new Error(`the Dockerfile copies ${source} to ${destination}`);
      return source!;
    },
  );
}

/**
 * Build the image from dist's bundle and payload, which must be this
 * version's; returns its tags.
 */
export async function buildImage(
  repoRoot: string,
  distDir: string,
): Promise<string[]> {
  const { version } = packageManifest(repoRoot);
  const bundle = join(distDir, BUNDLE);
  const payload = join(distDir, "payload", PAYLOAD_MANIFEST);
  if (!existsSync(bundle))
    throw new Error(`${bundle} is missing; run \`bun run build\` first`);
  if (!existsSync(payload))
    throw new Error(`${payload} is missing; run \`bun run payload\` first`);
  // An image is tagged with one version, and everything in it must be that
  // version's.
  const bundled = (await runOrThrow(["node", bundle, "version"])).stdout.trim();
  if (bundled !== version)
    throw new Error(
      `${BUNDLE} is ${bundled}, not ${version}; run \`bun run build\``,
    );
  const { version: assembled, runtimes } = readJson<PayloadManifest>(payload);
  if (assembled !== version)
    throw new Error(
      `the payload is ${assembled}, not ${version}; run \`bun run payload\``,
    );
  // The image must carry the whole payload, and only it.
  const layers = payloadLayers(
    readFileSync(join(repoRoot, "Dockerfile"), "utf8"),
  ).sort();
  const entries = readdirSync(join(distDir, "payload")).sort();
  if (layers.join("\n") !== entries.join("\n"))
    throw new Error(
      `the Dockerfile copies ${layers.join(", ")} of the payload, which holds ${entries.join(", ")}`,
    );
  const tags = imageTags(version);
  await runOrThrow(
    imageBuildCommand(
      repoRoot,
      tags,
      Object.fromEntries(
        Object.entries(runtimes).map(([id, { digest }]) => [id, digest]),
      ),
    ),
    {
      cwd: repoRoot,
      echo: true,
    },
  );
  if (telemetryEnabled())
    recordArtifact(
      "image",
      Number(
        (
          await runOrThrow([
            "docker",
            "image",
            "inspect",
            "--format",
            "{{.Size}}",
            tags[0]!,
          ])
        ).stdout,
      ),
    );
  return tags;
}
