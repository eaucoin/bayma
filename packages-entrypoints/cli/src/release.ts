/**
 * What this version of the bayma command runs: bayma's image of the same version, pinned by
 * digest. The release workflow writes the digest of the image it pushed here, with `bun run pin`,
 * before it builds the command; between releases none is pinned.
 */
export { BAYMA_VERSION as VERSION } from "@bayma/core/version";

export const IMAGE_REPOSITORY = "ghcr.io/eaucoin/bayma";

export const IMAGE_DIGEST: string = "";
