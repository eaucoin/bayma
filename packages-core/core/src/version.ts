import manifest from "../package.json" with { type: "json" };

/** bayma's version, which every package carries. */
export const BAYMA_VERSION = manifest.version;
