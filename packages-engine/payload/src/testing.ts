/** A payload for tests: on a disk, each of its files there and empty, so that none of its runtimes runs. */
import { Effect, FileSystem, Path } from "effect";

import {
  PAYLOAD_MANIFEST,
  type PayloadManifest,
  type RuntimePayload,
} from "./manifest.ts";

const runtime = (
  root: string,
  envPaths: Readonly<Record<string, string>>,
  onPath: string,
  env: Readonly<Record<string, string>> = {},
): RuntimePayload => ({
  root,
  env,
  envPaths,
  pathEnvPrepend: { PATH: [onPath] },
  pins: {},
});

/** What a payload's manifest says, of files that stand for each runtime's. */
export const MANIFEST: PayloadManifest = {
  schemaVersion: 1,
  version: "9.9.9",
  platform: "linux-x64",
  runtimes: {
    bun: runtime("bun", { BAYMA_BUN_BIN: "bun" }, "."),
    python: runtime("python", { BAYMA_PYTHON_BIN: "bin/python3" }, "bin"),
    "dotnet-script": runtime(
      "dotnet-script",
      {
        DOTNET_ROOT: ".",
        BAYMA_DOTNET_ROOT: ".",
        BAYMA_DOTNET_SCRIPT_BIN: "tools/dotnet-script",
        BAYMA_DOTNET_SCRIPT_LIB_DIR: "lib",
      },
      ".",
    ),
    rust: runtime(
      "rust",
      {
        BAYMA_RUST_HOST_BIN: "host/bayma-rust-host",
        BAYMA_RUSTC_BIN: "toolchain/bin/rustc",
        BAYMA_CARGO_BIN: "toolchain/bin/cargo",
        BAYMA_RUST_SUPPORT_DIR: "support",
        BAYMA_RUST_CARGO_SEED_DIR: "cargo-seed/",
      },
      "toolchain/bin",
      { BAYMA_RUST_VERSION: "1.97.1" },
    ),
    // C and C++ share one host, in one directory.
    c: runtime("clang", { BAYMA_C_HOST_BIN: "bin/bayma-cpp-host" }, "bin"),
    cpp: runtime("clang", { BAYMA_CPP_HOST_BIN: "bin/bayma-cpp-host" }, "bin"),
    lean: runtime(
      "lean",
      {
        BAYMA_LEAN_HOST_BIN: "bin/bayma-lean-host",
        BAYMA_LAKE_BIN: "bin/lake",
      },
      "bin",
      { BAYMA_LEAN_VERSION: "4.34.0" },
    ),
    go: runtime(
      "go",
      {
        BAYMA_GO_HOST_BIN: "bin/bayma-go-host",
        BAYMA_GO_BIN: "go/bin/go",
        BAYMA_GO_CC: "bin/cc",
      },
      "go/bin",
    ),
  },
};

/** Writes the payload of `manifest`, whatever it says, in `root`. */
export const writePayload = Effect.fnUntraced(function* (
  root: string,
  manifest: PayloadManifest = MANIFEST,
) {
  const fs = yield* FileSystem.FileSystem;
  const paths = yield* Path.Path;
  for (const each of Object.values(manifest.runtimes)) {
    for (const entry of Object.values(each.pathEnvPrepend).flat()) {
      yield* fs.makeDirectory(paths.join(root, each.root, entry), {
        recursive: true,
      });
    }
    for (const path of Object.values(each.envPaths)) {
      const at = paths.join(root, each.root, path);
      if (path === "." || path.endsWith("/")) {
        yield* fs.makeDirectory(at, { recursive: true });
      } else {
        yield* fs.makeDirectory(paths.dirname(at), { recursive: true });
        yield* fs.writeFileString(at, "");
      }
    }
  }
  yield* fs.writeFileString(
    paths.join(root, PAYLOAD_MANIFEST),
    JSON.stringify(manifest),
  );
});
