/**
 * Rust: a pinned rustc, cargo and std; bayma-rust-host, built from this repository's sources; the
 * support crate every cell links; a Cargo registry seed of that crate's dependencies and the
 * toolbelt's locked crates; and the licences of all the host is linked of.
 */
import { runToSuccess } from "@bayma/development";
import { CARGO_SEED_ID } from "@bayma/runtime-rust";
import { Effect, FileSystem, Path, Schema } from "effect";

import { digestOf, digestOfFile } from "../digest.ts";
import { download } from "../download.ts";
import { writeLicenses } from "../licenses.ts";
import { RUST, ZIG } from "../pins.ts";
import { identityOf, type Provisioned, type Toolchain } from "../recipe.ts";
import {
  copyTree,
  filesIn,
  MARKER,
  NotProvisioned,
  pathWith,
  provisioned,
  reports,
  unpack,
  Workshop,
  writeProgram,
} from "../workshop.ts";
import { Zig } from "./zig.ts";

/** Where the host, its support crate and the patched EVcxR are. */
const NATIVE = "packages-runtimes/rust/native";
const SUPPORT = `${NATIVE}/bayma-rust-support`;
/** What the support crate's dependencies are locked to. */
const SUPPORT_LOCK =
  "packages-build/toolchains/assets/rust-support-seed.Cargo.lock";
/** The toolbelt's Rust packages, whose locked crates the seed carries too. */
const TOOLBELT_MANIFEST = "toolbelt/Cargo.toml";
const TOOLBELT_LOCK = "toolbelt/Cargo.lock";
const HOST = "bayma-rust-host";

export const RUST_TOOLCHAIN: Toolchain = {
  name: "rust",
  directory: "rust/payload",
  alongside: [],
  pins: { RUST, ZIG },
  sources: [
    `${NATIVE}/Cargo.toml`,
    `${NATIVE}/Cargo.lock`,
    `${NATIVE}/bayma-rust-host`,
    `${NATIVE}/evcxr`,
    SUPPORT,
    SUPPORT_LOCK,
    TOOLBELT_LOCK,
  ],
  module: import.meta.url,
};

const Component = Schema.Struct({
  version: Schema.optionalKey(Schema.String),
  target: Schema.Record(
    Schema.String,
    Schema.Struct({
      xz_url: Schema.optionalKey(Schema.String),
      xz_hash: Schema.optionalKey(Schema.String),
    }),
  ),
});
const ChannelManifest = Schema.Struct({
  "manifest-version": Schema.Literal("2"),
  date: Schema.Literal(RUST.distDate),
  pkg: Schema.Struct({
    cargo: Component,
    rustc: Component,
    "rust-std": Component,
  }),
});
const ROLES = ["cargo", "rustc", "rust-std"] as const;

/** Fails unless the release's own dated manifest says what every component was pinned as. */
const agreesWithManifest = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const file = yield* download(RUST.channelManifest, "Rust channel manifest");
  const { pkg } = yield* Schema.decodeUnknownEffect(ChannelManifest)(
    Bun.TOML.parse(yield* fs.readFileString(file)),
  );
  const isOfVersion = pkg.rustc.version?.startsWith(`${RUST.version} (`);
  const astray = ROLES.filter((role) => {
    const said = pkg[role].target[RUST.target];
    const { url, sha256 } = RUST.components[role];
    return said?.xz_url !== url || said.xz_hash !== sha256;
  });
  if (isOfVersion !== true || astray.length > 0) {
    yield* new NotProvisioned({
      reason: `the Rust channel's manifest says otherwise of ${["the version", ...astray].slice(isOfVersion === true ? 1 : 0).join(", ")}`,
    });
  }
});

/** The pinned rustc, cargo and std, as their own installer lays them out. */
const provisionToolchain = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { work } = yield* Workshop;
  const directory = path.join(work, "rust", "toolchain");
  yield* provisioned(
    directory,
    digestOf(JSON.stringify(RUST.components)),
    Effect.gen(function* () {
      yield* agreesWithManifest;
      for (const role of ROLES) {
        const archive = yield* download(RUST.components[role], `Rust ${role}`);
        const unpacked = yield* fs.makeTempDirectoryScoped({
          prefix: `bayma-rust-${role}-`,
        });
        yield* unpack(archive, unpacked, "--strip-components=1");
        yield* runToSuccess([
          "sh",
          path.join(unpacked, "install.sh"),
          `--prefix=${directory}`,
          "--disable-ldconfig",
        ]);
      }
      yield* reports(
        [path.join(directory, "bin", "rustc"), "--version"],
        `rustc ${RUST.version}`,
      );
    }).pipe(Effect.scoped),
  );
  return directory;
});

/**
 * zig as the C linker, with the machine's shared libgcc_s as the unwinder, so that the pin says which
 * glibc the host asks for, and not the machine that builds it.
 */
const writeLinker = Effect.fnUntraced(function* (file: string) {
  const path = yield* Path.Path;
  const zig = yield* (yield* Zig).directory;
  yield* writeProgram(file, [
    "#!/bin/sh",
    "# Every Rust binary and dylib must share one unwinder for panics to",
    "# propagate across the evcxr cell boundary, so -lgcc_s resolves to the",
    "# system's shared libgcc_s rather than zig's bundled static libunwind.",
    "# Arguments are rebuilt in place: no eval, so $ORIGIN in an rpath survives.",
    "count=$#",
    'while [ "$count" -gt 0 ]; do',
    "  arg=$1",
    "  shift",
    '  case "$arg" in -lgcc_s) arg=/lib/x86_64-linux-gnu/libgcc_s.so.1 ;; esac',
    '  set -- "$@" "$arg"',
    "  count=$((count - 1))",
    "done",
    `exec ${JSON.stringify(path.join(zig, "zig"))} cc -target ${ZIG.target} "$@"`,
  ]);
});

/**
 * Builds the host with `toolchain` into `file`, and runs the tests of the compilation cache the
 * patched evcxr has, which are the proof that the patch still holds.
 */
const buildHost = Effect.fnUntraced(function* (
  toolchain: string,
  file: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { repository, work } = yield* Workshop;
  const scratch = yield* fs.makeTempDirectoryScoped({
    directory: path.join(work, "rust"),
    prefix: "host-",
  });
  const linker = path.join(scratch, "cc");
  yield* writeLinker(linker);
  const target = path.join(scratch, "target");
  const env = {
    RUSTC: path.join(toolchain, "bin", "rustc"),
    PATH: yield* pathWith(path.join(toolchain, "bin")),
    CARGO_HOME: path.join(work, "rust", "cargo-home"),
    CARGO_ENCODED_RUSTFLAGS: undefined,
    RUSTFLAGS: "",
    [`CARGO_TARGET_${RUST.target.replaceAll("-", "_").toUpperCase()}_LINKER`]:
      linker,
    ZIG_GLOBAL_CACHE_DIR: path.join(scratch, "zig-cache"),
    ZIG_LOCAL_CACHE_DIR: path.join(scratch, "zig-cache"),
  };
  const cargo = (does: string, ...of: ReadonlyArray<string>) =>
    runToSuccess(
      [
        path.join(toolchain, "bin", "cargo"),
        does,
        "--manifest-path",
        path.join(repository, NATIVE, "Cargo.toml"),
        "--locked",
        "--release",
        "--target",
        RUST.target,
        "--target-dir",
        target,
        ...of,
      ],
      { cwd: repository, env },
    );
  yield* cargo("build", "-p", HOST);
  yield* fs.copyFile(path.join(target, RUST.target, "release", HOST), file);
  yield* fs.chmod(file, 0o755);
  yield* cargo("test", "-p", "evcxr", "--lib", "module::cache::tests::");
}, Effect.scoped);

const CRATES_IO = "registry+https://github.com/rust-lang/crates.io-index";
const Lock = Schema.Struct({
  version: Schema.Literal(4),
  package: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      version: Schema.String,
      source: Schema.optionalKey(Schema.Literal(CRATES_IO)),
      checksum: Schema.optionalKey(Schema.String),
    }),
  ),
});

/** Fails unless the archives in the Cargo home `home` are those that `locks` name, and as they say. */
const isAsLocked = Effect.fnUntraced(function* (
  home: string,
  locks: ReadonlyArray<string>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const read = yield* Effect.forEach(locks, (lock) =>
    Effect.flatMap(fs.readFileString(lock), (text) =>
      Schema.decodeUnknownEffect(Lock)(Bun.TOML.parse(text)),
    ),
  );
  const locked = new Map<string, string>(
    read.flatMap((lock) =>
      lock.package.flatMap(({ name, version, source, checksum }) =>
        source === undefined
          ? []
          : [[`${name}-${version}.crate`, checksum ?? "nothing"] as const],
      ),
    ),
  );
  const archives = (yield* filesIn(
    path.join(home, "registry", "cache"),
  )).filter((file) => file.endsWith(".crate"));
  const had = new Map(
    yield* Effect.forEach(archives, (file) =>
      Effect.map(
        digestOfFile(file),
        (digest) => [path.basename(file), digest] as const,
      ),
    ),
  );
  const astray = [...new Set([...locked.keys(), ...had.keys()])].filter(
    (name) => locked.get(name) !== had.get(name),
  );
  if (astray.length > 0) {
    yield* new NotProvisioned({
      reason: `the Cargo seed is not as it is locked: ${astray.join(", ")}`,
    });
  }
});

/**
 * Has Cargo fetch the support crate's dependencies and the toolbelt's locked crates into a fresh
 * home, `into`, so that cells compile and the toolbelt resolves without a network.
 */
const writeCargoSeed = Effect.fnUntraced(function* (
  toolchain: string,
  into: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { repository } = yield* Workshop;
  const supportLock = path.join(repository, SUPPORT_LOCK);
  const toolbeltLock = path.join(repository, TOOLBELT_LOCK);
  const project = yield* fs.makeTempDirectoryScoped({
    prefix: "bayma-cargo-seed-",
  });
  const home = path.join(project, "home");
  yield* fs.makeDirectory(path.join(project, "src"));
  yield* fs.writeFileString(
    path.join(project, "Cargo.toml"),
    [
      "[package]",
      'name = "bayma-rust-support-seed"',
      'version = "0.0.0"',
      'edition = "2024"',
      "",
      "[dependencies]",
      'serde = { version = "=1.0.228", features = ["derive"] }',
      'serde_json = "=1.0.145"',
      "",
    ].join("\n"),
  );
  yield* fs.writeFileString(
    path.join(project, "src", "lib.rs"),
    "// dependency seed\n",
  );
  yield* fs.copyFile(supportLock, path.join(project, "Cargo.lock"));
  for (const manifest of [
    path.join(project, "Cargo.toml"),
    path.join(repository, TOOLBELT_MANIFEST),
  ]) {
    yield* runToSuccess(
      [
        path.join(toolchain, "bin", "cargo"),
        "fetch",
        "--locked",
        "--manifest-path",
        manifest,
      ],
      {
        cwd: project,
        env: {
          CARGO_HOME: home,
          RUSTC: path.join(toolchain, "bin", "rustc"),
        },
      },
    );
  }
  yield* isAsLocked(home, [supportLock, toolbeltLock]);
  // Of both locks, so that a Cargo home an earlier seed filled learns that this one has more.
  const locks = yield* Effect.forEach(
    [supportLock, toolbeltLock],
    digestOfFile,
  );
  yield* fs.writeFileString(
    path.join(home, CARGO_SEED_ID),
    `${digestOf(locks.join(":"))}\n`,
  );
  // Cargo unpacks an archive as it needs it: unpacked ones would only make the payload larger.
  yield* fs.remove(path.join(home, "registry", "src"), {
    recursive: true,
    force: true,
  });
  yield* fs.copyFile(supportLock, path.join(home, "bayma-support.Cargo.lock"));
  yield* copyTree(home, into);
}, Effect.scoped);

export const provisionRust = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { repository, work } = yield* Workshop;
  const root = path.join(work, RUST_TOOLCHAIN.directory);
  const make = Effect.gen(function* () {
    const toolchain = yield* provisionToolchain;
    yield* copyTree(toolchain, path.join(root, "toolchain"), { linked: true });
    yield* fs.remove(path.join(root, "toolchain", MARKER));
    yield* fs.makeDirectory(path.join(root, "host"));
    yield* buildHost(toolchain, path.join(root, "host", HOST));
    yield* copyTree(path.join(repository, SUPPORT), path.join(root, "support"));
    yield* writeCargoSeed(toolchain, path.join(root, "cargo-seed"));
    yield* writeLicenses({
      into: path.join(root, "licenses"),
      native: path.join(repository, NATIVE),
      host: HOST,
      toolchain,
    });
  });
  yield* provisioned(root, yield* identityOf(RUST_TOOLCHAIN), make);
  const { components } = RUST;
  return {
    runtimeId: "rust",
    root,
    env: { BAYMA_RUST_VERSION: RUST.version },
    envPaths: {
      BAYMA_RUST_HOST_BIN: `host/${HOST}`,
      BAYMA_RUSTC_BIN: "toolchain/bin/rustc",
      BAYMA_CARGO_BIN: "toolchain/bin/cargo",
      BAYMA_RUST_SUPPORT_DIR: "support",
      BAYMA_RUST_CARGO_SEED_DIR: "cargo-seed",
    },
    pathEnvPrepend: { PATH: ["toolchain/bin", "host"] },
    pins: {
      version: RUST.version,
      distDate: RUST.distDate,
      target: RUST.target,
      evcxrVersion: RUST.evcxrVersion,
      linker: `zig-${ZIG.version}`,
      supportSeedLockSha256: yield* digestOfFile(
        path.join(repository, SUPPORT_LOCK),
      ),
      toolbeltLockSha256: yield* digestOfFile(
        path.join(repository, TOOLBELT_LOCK),
      ),
      cargoSha256: components.cargo.sha256,
      rustcSha256: components.rustc.sha256,
      "rust-stdSha256": components["rust-std"].sha256,
    },
  } satisfies Provisioned;
});
