/**
 * Go: its release as it is, bayma-go-host built with it from this repository's sources, and zig as
 * the C compiler every cell's plugin is built with, as the host was.
 */
import { runToSuccess } from "@bayma/development";
import { Effect, FileSystem, Path } from "effect";

import { download } from "../download.ts";
import { GO, ZIG } from "../pins.ts";
import { identityOf, type Provisioned, type Toolchain } from "../recipe.ts";
import {
  copyTree,
  MARKER,
  pathWith,
  provisioned,
  reports,
  unpack,
  Workshop,
  writeProgram,
} from "../workshop.ts";
import { Zig } from "./zig.ts";

const NATIVE = "packages-runtimes/go/native";
const HOST = "bayma-go-host";

export const GO_TOOLCHAIN: Toolchain = {
  name: "go",
  directory: "go/payload",
  alongside: [],
  pins: { GO, ZIG },
  sources: [NATIVE],
  module: import.meta.url,
};

/**
 * Builds the host with the payload's own Go and C compiler, as its cells' plugins will be, and runs
 * the engine's tests, which build and load plugins the same way.
 */
const buildHost = Effect.fnUntraced(function* (root: string) {
  const path = yield* Path.Path;
  const { repository, work } = yield* Workshop;
  const own = path.join(work, "go");
  const bin = path.join(root, "go", "bin");
  const go = path.join(bin, "go");
  const options = {
    cwd: path.join(repository, NATIVE),
    env: {
      PATH: yield* pathWith(bin),
      GOROOT: undefined,
      GOPATH: path.join(own, "path"),
      GOCACHE: path.join(own, "cache"),
      GOENV: "off",
      GOTOOLCHAIN: "local",
      GOFLAGS: "-trimpath -modcacherw",
      CGO_ENABLED: "1",
      CC: path.join(root, "bin", "cc"),
      ZIG_GLOBAL_CACHE_DIR: path.join(own, "zig-cache"),
      ZIG_LOCAL_CACHE_DIR: path.join(own, "zig-cache"),
    },
  };
  yield* runToSuccess(
    [go, "build", "-o", path.join(root, "bin", HOST), "."],
    options,
  );
  yield* runToSuccess([go, "test", "-count=1", "./..."], options);
});

export const provisionGo = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { work } = yield* Workshop;
  const zig = yield* Zig;
  const root = path.join(work, GO_TOOLCHAIN.directory);
  yield* provisioned(
    root,
    yield* identityOf(GO_TOOLCHAIN),
    Effect.gen(function* () {
      // The release unpacks to go/, the toolchain's root.
      yield* unpack(yield* download(GO, `Go ${GO.version}`), root);
      yield* reports(
        [path.join(root, "go", "bin", "go"), "version"],
        `go version go${GO.version}`,
      );
      yield* copyTree(yield* zig.directory, path.join(root, "zig"), {
        linked: true,
      });
      yield* fs.remove(path.join(root, "zig", MARKER));
      yield* fs.makeDirectory(path.join(root, "bin"));
      // zig as `cc`, found beside it wherever the payload is.
      yield* writeProgram(path.join(root, "bin", "cc"), [
        "#!/bin/sh",
        "# Go builds plugins with cgo; zig compiles them against the glibc floor,",
        "# as it compiled the host.",
        `exec "$(dirname "$0")/../zig/zig" cc -target ${ZIG.target} "$@"`,
      ]);
      yield* buildHost(root);
    }),
  );
  return {
    runtimeId: "go",
    root,
    env: {},
    envPaths: {
      BAYMA_GO_HOST_BIN: `bin/${HOST}`,
      BAYMA_GO_BIN: "go/bin/go",
      BAYMA_GO_CC: "bin/cc",
    },
    pathEnvPrepend: { PATH: ["go/bin"] },
    pins: {
      version: GO.version,
      sha256: GO.sha256,
      url: GO.url,
      cc: `zig-${ZIG.version}`,
    },
  } satisfies Provisioned;
});
