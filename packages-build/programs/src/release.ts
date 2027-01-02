/**
 * The image a release's command runs. The release workflow, once it has pushed the image, writes its
 * digest into the command's release module, which has nothing else, and then builds the command.
 */
import { repository } from "@bayma/development";
import { Effect, FileSystem, Path, Schema } from "effect";

import { COMMAND_SOURCE } from "./command.ts";

/** The image bayma is released as. */
export const IMAGE = "ghcr.io/eaucoin/bayma";

const Digest = Schema.String.check(Schema.isPattern(/^sha256:[0-9a-f]{64}$/u));

/** What is to be pinned is no digest. */
export class NoDigest extends Schema.TaggedError<NoDigest>()("NoDigest", {
  given: Schema.String,
}) {
  override get message(): string {
    return `${this.given} is no sha256 digest`;
  }
}

/** The command's release module, in this repository. */
export const RELEASE_MODULE = `${COMMAND_SOURCE}/src/release.ts`;

/** What the release module says where it pins `digest`, or none, as between releases. */
export const releaseModule = (digest = ""): string => `/**
 * What this version of the bayma command runs: bayma's image of the same version, pinned by
 * digest. The release workflow writes the digest of the image it pushed here, with \`bun run pin\`,
 * before it builds the command; between releases none is pinned.
 */
export { BAYMA_VERSION as VERSION } from "@bayma/core/version";

export const IMAGE_REPOSITORY = "${IMAGE}";

export const IMAGE_DIGEST: string = ${JSON.stringify(digest)};
`;

/** Pins the command to the image of `digest`: where it is pinned. */
export const pin = Effect.fn("pin")(function* (digest: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (!Schema.is(Digest)(digest)) {
    yield* new NoDigest({ given: digest });
  }
  const file = path.join(yield* repository, RELEASE_MODULE);
  yield* fs.writeFileString(file, releaseModule(digest));
  return file;
});
