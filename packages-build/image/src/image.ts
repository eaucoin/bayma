/**
 * bayma's image, built from the repository's Dockerfile with the server's program and the payload.
 * Publishing it is the release workflow's: this builds and tags it.
 */
import { BAYMA_VERSION } from "@bayma/core/version";
import {
  answerOf,
  produced,
  Recorded,
  repository,
  runToSuccess,
  type Words,
} from "@bayma/development";
import { PAYLOAD_MANIFEST, PayloadManifestFile } from "@bayma/payload";
import { IMAGE, isOfVersion, SERVER } from "@bayma/programs";
import { Effect, FileSystem, Path, Schema } from "effect";

import { PAYLOAD } from "./payload.ts";

/** What the image is tagged as: for this machine, and for the registry it is released to. */
export const IMAGE_TAGS = [
  `bayma:${BAYMA_VERSION}`,
  `${IMAGE}:${BAYMA_VERSION}`,
] as const;

/**
 * The image's label that says which runtimes it has, in JSON: the digest of each, so that whoever
 * puts one image in place of another can tell, of their labels alone, which sessions' process
 * snapshots the new one restores.
 */
export const RUNTIMES_LABEL = "io.github.eaucoin.bayma.runtimes";

/** The image would not be what it is to be. */
export class NoImage extends Schema.TaggedError<NoImage>()("NoImage", {
  reason: Schema.String,
}) {
  override get message(): string {
    return this.reason;
  }
}

/** The command that builds the image of `here`, a repository, its runtimes' digests `digests`. */
export const buildCommandOf = (
  here: string,
  digests: Readonly<Record<string, string>>,
): Words => [
  "docker",
  "build",
  "--platform",
  "linux/amd64",
  "--file",
  `${here}/Dockerfile`,
  "--label",
  `${RUNTIMES_LABEL}=${JSON.stringify(digests)}`,
  ...IMAGE_TAGS.flatMap((tag) => ["--tag", tag]),
  here,
];

/** What `dockerfile` copies of the payload, each a layer of its own, where it is in the image as here. */
export const payloadLayers = (dockerfile: string): ReadonlyArray<string> =>
  [
    ...dockerfile.matchAll(
      /^COPY dist\/payload\/(\S+) \/opt\/bayma\/payload\/\1$/gmu,
    ),
  ].map(([, name = ""]) => name);

/**
 * Builds the image of the program and the payload in `dist`, each of which has to be this version's:
 * its tags.
 */
export const buildImage = Effect.fn("buildImage")(function* (dist: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const here = yield* repository;
  const program = path.join(dist, SERVER);
  const payload = path.join(dist, PAYLOAD);
  const manifest = path.join(payload, PAYLOAD_MANIFEST);
  for (const [file, makes] of [
    [program, "build"],
    [manifest, "payload"],
  ] as const) {
    if (!(yield* fs.exists(file))) {
      yield* new NoImage({
        reason: `${file} is missing; run \`bun run ${makes}\` first`,
      });
    }
  }
  yield* isOfVersion(program, BAYMA_VERSION);
  const { version, runtimes } = yield* Effect.flatMap(
    fs.readFileString(manifest),
    Schema.decodeEffect(PayloadManifestFile),
  );
  if (version !== BAYMA_VERSION) {
    yield* new NoImage({
      reason: `the payload is ${version}, not ${BAYMA_VERSION}; run \`bun run payload\``,
    });
  }
  // The image has the whole payload, and only it.
  const layers = payloadLayers(
    yield* fs.readFileString(path.join(here, "Dockerfile")),
  );
  const entries = yield* fs.readDirectory(payload);
  const [copied, held] = [layers, entries].map((names) =>
    names.toSorted().join(", "),
  );
  if (copied !== held) {
    yield* new NoImage({
      reason: `the Dockerfile copies ${copied} of the payload, which holds ${held}`,
    });
  }
  const digests = Object.entries(runtimes).map(
    ([id, { digest = "" }]) => [id, digest] as const,
  );
  yield* runToSuccess(buildCommandOf(here, Object.fromEntries(digests)), {
    cwd: here,
    shown: true,
  });
  if (yield* Recorded) {
    const size = yield* answerOf([
      "docker",
      "image",
      "inspect",
      "--format",
      "{{.Size}}",
      IMAGE_TAGS[0],
    ]);
    yield* produced("image", Number(size));
  }
  return IMAGE_TAGS;
});
