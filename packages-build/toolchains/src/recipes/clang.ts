/**
 * What C and C++ run in, which both share: bayma-cpp-host, built from this repository's sources with
 * the pinned LLVM release's Clang Interpreter and libclang; and what cells compile and run against:
 * Clang's resource headers and libclang's, libc++, glibc's and Linux's C headers at the glibc floor,
 * libstdc++'s headers for sessions that choose it, and libatomic.
 */
import { answerOf, run, runToSuccess } from "@bayma/development";
import { Array as Arr, Effect, FileSystem, Order, Path } from "effect";

import { digestOf } from "../digest.ts";
import { download } from "../download.ts";
import { CLANG } from "../pins.ts";
import { identityOf, type Provisioned, type Toolchain } from "../recipe.ts";
import {
  copyTree,
  filesIn,
  NotProvisioned,
  provisioned,
  reports,
  unpack,
  Workshop,
  ZSTD,
} from "../workshop.ts";

const NATIVE = "packages-runtimes/cpp/native";
const HOST = "bayma-cpp-host";
const LLVM_MAJOR = CLANG.llvmVersion.slice(0, CLANG.llvmVersion.indexOf("."));
/** The target triple the release names libc++'s directories for. */
const TRIPLE = "x86_64-unknown-linux-gnu";
/** The libc++ libraries that cells load, in the order of their dependence, after libatomic. */
const LIBCXX = ["libunwind.so.1", "libc++abi.so.1", "libc++.so.1"];
/** LLVM's name for this machine's target. */
const NATIVE_TARGET = "X86";
/** How many compilers run side by side. */
const COMPILERS = 4;

/**
 * The runtime's directory; and, of what builds the host, the LLVM release's parts and the sysroot,
 * with which tests build libraries for sessions to load.
 */
export const CLANG_TOOLCHAIN: Toolchain = {
  name: "clang",
  directory: "clang/runtime",
  alongside: ["clang/llvm", "clang/sysroot"],
  pins: CLANG,
  sources: [NATIVE],
  module: import.meta.url,
};

/**
 * What of the LLVM release the host's build or the payload needs, its root apart: most of the release
 * is tools that neither does.
 */
const NEEDED = [
  String.raw`bin/(clang|clang\+\+|clang-\d+|clang-format|llvm-config)`,
  String.raw`bin/llvm-read(elf|obj)`,
  String.raw`include/(llvm|llvm-c|clang|clang-c)/.*`,
  // Every library that `llvm-config --libs` names, Polly's among them.
  String.raw`lib/lib(clang[A-Z]|LLVM|Polly)\w*\.a`,
  `lib/clang/${LLVM_MAJOR}/include/.*`,
  String.raw`include/c\+\+/v1/.*`,
  `include/${TRIPLE}/.*`,
  ...LIBCXX.map((library) => `lib/${TRIPLE}/${RegExp.escape(library)}.*`),
];
const isNeeded = new RegExp(`^[^/]+/(?:${NEEDED.join("|")})$`, "u");

/** The parts of the LLVM release that build the host and ship with it. */
const provisionLlvm = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { work } = yield* Workshop;
  const directory = path.join(work, "clang", "llvm");
  const make = Effect.gen(function* () {
    const archive = yield* download(CLANG.llvm, `LLVM ${CLANG.llvmVersion}`);
    const listed = yield* answerOf([
      "tar",
      "--list",
      ZSTD,
      `--file=${archive}`,
    ]);
    // Files alone: of a directory that is listed tar takes the whole, and then says that the files
    // listed after it are missing.
    const members = listed
      .split("\n")
      .filter((member) => !member.endsWith("/") && isNeeded.test(member));
    const list = path.join(directory, "members");
    yield* fs.writeFileString(list, `${members.join("\n")}\n`);
    yield* unpack(
      archive,
      directory,
      "--strip-components=1",
      `--files-from=${list}`,
      ZSTD,
    );
    yield* fs.remove(list);
    yield* reports(
      [path.join(directory, "bin", "llvm-config"), "--version"],
      CLANG.llvmVersion,
    );
    // Later builds read no more than what was unpacked, and the release is over a gigabyte.
    yield* fs.remove(archive);
  });
  yield* provisioned(
    directory,
    digestOf(JSON.stringify([CLANG.llvm, NEEDED])),
    make,
  );
  return directory;
});

/**
 * Ubuntu's packages, unpacked twice: `cells` has only what cells compile against and load, `build`
 * all that the host is built against.
 */
const provisionSysroot = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { work } = yield* Workshop;
  const directory = path.join(work, "clang", "sysroot");
  const cells = path.join(directory, "cells");
  const build = path.join(directory, "build");
  const make = Effect.gen(function* () {
    yield* fs.makeDirectory(cells);
    yield* fs.makeDirectory(build);
    for (const [pins, roots] of [
      [CLANG.sysroot.cells, [cells, build]],
      [CLANG.sysroot.build, [build]],
    ] as const) {
      for (const pin of pins) {
        const deb = yield* download(pin, path.basename(pin.url));
        for (const root of roots) {
          yield* runToSuccess(["dpkg-deb", "--extract", deb, root]);
        }
      }
    }
  });
  yield* provisioned(directory, digestOf(JSON.stringify(CLANG.sysroot)), make);
  return { cells, build };
});

/** zstd's library, as its sources. */
const provisionZstd = Effect.gen(function* () {
  const path = yield* Path.Path;
  const { work } = yield* Workshop;
  const directory = path.join(work, "clang", "zstd");
  yield* provisioned(
    directory,
    CLANG.zstd.sha256,
    Effect.flatMap(
      download(CLANG.zstd, `zstd ${CLANG.zstdVersion}`),
      (archive) => unpack(archive, directory, "--strip-components=1"),
    ),
  );
  return directory;
});

/**
 * libclang's sources, from the LLVM release's: the host builds them in, so that cells reach Clang's
 * own tooling in the Clang that compiles them.
 */
const provisionLibclang = Effect.gen(function* () {
  const path = yield* Path.Path;
  const { work } = yield* Workshop;
  const directory = path.join(work, "clang", "libclang");
  yield* provisioned(
    directory,
    CLANG.llvmSource.sha256,
    Effect.flatMap(
      download(CLANG.llvmSource, `LLVM ${CLANG.llvmVersion} source`),
      (archive) =>
        unpack(
          archive,
          directory,
          "--strip-components=4",
          `llvm-project-${CLANG.llvmVersion}.src/clang/tools/libclang`,
        ),
    ),
  );
  return directory;
});

/**
 * The one of libclang's sources the host leaves out: its export of symbol graphs, which includes a
 * file that LLVM's build generates and its release does not ship.
 */
const LEFT_OUT = "CXExtractAPI.cpp";

/** The functions libclang exports, but for those of the source left out. */
const libclangExports = Effect.fnUntraced(function* (libclang: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const source = yield* fs.readFileString(path.join(libclang, LEFT_OUT));
  // A definition begins its line; a call is indented, in something's body.
  const leftOut = new Set(
    [...source.matchAll(/^\S.*?\b(clang_\w+)\(/gmu)].map((match) => match[1]),
  );
  const script = yield* fs.readFileString(path.join(libclang, "libclang.map"));
  // The version script's comments name a symbol for example.
  const exported = script.replaceAll(/#.*$/gmu, "").match(/\bclang_\w+(?=;)/gu);
  return [...new Set(exported)].filter((symbol) => !leftOut.has(symbol));
});

/**
 * LLVM's lists of the targets it was built for, with this machine's alone, in `directory`, which is
 * to be searched before the release's headers.
 */
const writeNativeTarget = Effect.fnUntraced(function* (
  directory: string,
  llvm: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const from = path.join(llvm, "include", "llvm", "Config");
  const to = path.join(directory, "llvm", "Config");
  yield* fs.makeDirectory(to, { recursive: true });
  const lists = (yield* fs.readDirectory(from)).filter((name) =>
    name.endsWith(".def"),
  );
  yield* Effect.forEach(lists, (list) =>
    Effect.flatMap(fs.readFileString(path.join(from, list)), (text) =>
      fs.writeFileString(
        path.join(to, list),
        text
          .split("\n")
          .filter(
            (line) =>
              !/^LLVM_\w+\(\w+\)$/u.test(line) ||
              line.includes(`(${NATIVE_TARGET})`),
          )
          .join("\n"),
      ),
    ),
  );
});

/** What the host is built from, each where it was unpacked. */
interface Parts {
  readonly llvm: string;
  readonly zstd: string;
  readonly libclang: string;
  readonly sysroot: { readonly cells: string; readonly build: string };
}

/** A source to compile, the name of what comes of it, and with what besides. */
interface Unit {
  readonly source: string;
  readonly named: string;
  readonly compiler: string;
  readonly flags: ReadonlyArray<string>;
}

/** All that is compiled into the host, each object once. */
const unitsOf = Effect.fnUntraced(function* (
  { llvm, zstd, libclang }: Parts,
  build: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { repository } = yield* Workshop;
  const clang = path.join(llvm, "bin", "clang");
  const clangxx = path.join(llvm, "bin", "clang++");

  // zstd's x86-64 assembly is all of it that is not portable, and LLVM needs its portable API alone.
  const zstdSources = yield* Effect.forEach(
    ["common", "compress", "decompress"],
    (part) =>
      Effect.map(filesIn(path.join(zstd, "lib", part)), (files) =>
        files.flatMap((source) =>
          source.endsWith(".c")
            ? [
                {
                  source,
                  named: `zstd-${part}-${path.basename(source, ".c")}`,
                  compiler: clang,
                  flags: ["-DZSTD_DISABLE_ASM"],
                } satisfies Unit,
              ]
            : [],
        ),
      ),
  );

  // The host's sources keep the release's own clang-format style (native/.clang-format) and every
  // warning; what LLVM's headers do is the release's business.
  const own = (yield* filesIn(path.join(repository, NATIVE, "src"))).filter(
    (file) => /\.(?:cpp|h)$/u.test(file),
  );
  yield* runToSuccess([
    path.join(llvm, "bin", "clang-format"),
    "--dry-run",
    "-Werror",
    ...own,
  ]);
  const said = yield* answerOf([
    path.join(llvm, "bin", "llvm-config"),
    "--cxxflags",
  ]);
  const cxxflags = said
    .split(/\s+/u)
    .flatMap((flag) =>
      flag.startsWith("-I") ? ["-isystem", flag.slice(2)] : [flag],
    );
  const ownUnits = own.flatMap((source) =>
    source.endsWith(".cpp")
      ? [
          {
            source,
            named: path.basename(source, ".cpp"),
            compiler: clangxx,
            flags: [...cxxflags, "-Wall", "-Wextra", "-Werror"],
          } satisfies Unit,
        ]
      : [],
  );

  // libclang, as LLVM builds it, its warnings LLVM's business. It readies every target LLVM's
  // configuration lists, and the host's Clang compiles for this machine's alone: so libclang is
  // configured as an LLVM built for that would be.
  const nativeTarget = path.join(build, "native-target");
  yield* writeNativeTarget(nativeTarget, llvm);
  const libclangUnits = (yield* fs.readDirectory(libclang))
    .toSorted()
    .flatMap((name) =>
      name.endsWith(".cpp") && name !== LEFT_OUT
        ? [
            {
              source: path.join(libclang, name),
              named: `libclang-${path.basename(name, ".cpp")}`,
              compiler: clangxx,
              flags: ["-I", nativeTarget, ...cxxflags, "-I", libclang],
            } satisfies Unit,
          ]
        : [],
    );
  return [...zstdSources.flat(), ...ownUnits, ...libclangUnits];
});

/** Builds the host in `build`: where it is. */
const buildHost = Effect.fnUntraced(function* (parts: Parts, build: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { repository } = yield* Workshop;
  const { llvm, libclang, sysroot } = parts;
  const target = `--sysroot=${sysroot.build}`;
  const objects = yield* Effect.forEach(
    yield* unitsOf(parts, build),
    ({ source, named, compiler, flags }) => {
      const object = path.join(build, `${named}.o`);
      return Effect.as(
        runToSuccess([
          compiler,
          target,
          ...flags,
          "-O2",
          "-c",
          source,
          "-o",
          object,
        ]),
        object,
      );
    },
    { concurrency: COMPILERS },
  );

  // What the JIT finds in the host is exported by name, and kept though nothing in the host calls it:
  // what the host itself is asked for, with the emulated-TLS entry of C's runtime, which it answers
  // for cells; and libclang's API, for cells to call.
  const own = yield* fs.readFileString(
    path.join(repository, NATIVE, "exports.txt"),
  );
  const exported = [
    ...own.split("\n").filter((symbol) => symbol !== ""),
    ...(yield* libclangExports(libclang)),
  ];
  const list = path.join(build, "exports.dynamic-list");
  yield* fs.writeFileString(
    list,
    `{\n${exported.map((symbol) => `  ${symbol};`).join("\n")}\n};\n`,
  );

  const libraries = path.join(llvm, "lib");
  const clangLibraries = (yield* fs.readDirectory(libraries))
    .filter((name) => /^libclang[A-Z]\w*\.a$/u.test(name))
    .toSorted();
  const llvmLibraries = yield* answerOf([
    path.join(llvm, "bin", "llvm-config"),
    "--libs",
    "--link-static",
  ]);
  const host = path.join(build, HOST);
  yield* runToSuccess([
    path.join(llvm, "bin", "clang++"),
    target,
    "-o",
    host,
    ...objects,
    `-L${libraries}`,
    `-Wl,--dynamic-list=${list}`,
    ...exported.map((symbol) => `-Wl,--undefined=${symbol}`),
    "-Wl,--gc-sections",
    // The host's own C++ runtime stays its own, so that cells see one: libc++. The shared libgcc_s is
    // the unwinder, where the JIT registers the frames of the code it compiles.
    "-static-libstdc++",
    "-Wl,--start-group",
    ...clangLibraries.map((name) => path.join(libraries, name)),
    ...llvmLibraries.split(/\s+/u),
    "-Wl,--end-group",
    "-lpthread",
    "-lrt",
    "-ldl",
    "-lm",
    "-l:libz.a",
  ]);
  return host;
});

const byVersion = Order.mapInput(Order.Array(Order.Number), (version: string) =>
  version.split(".").map(Number),
);

/** Fails where `program` asks for a newer glibc than the floor's. */
const keepsToFloor = Effect.fnUntraced(function* (
  program: string,
  llvm: string,
) {
  const path = yield* Path.Path;
  const said = yield* answerOf([
    path.join(llvm, "bin", "llvm-readelf"),
    "--version-info",
    program,
  ]);
  const above = Arr.fromIterable(said.matchAll(/GLIBC_(\d+(?:\.\d+)*)/gu))
    .map(([, version = ""]) => version)
    .filter((version) => byVersion(version, CLANG.glibcFloor) > 0);
  if (above.length > 0) {
    yield* new NotProvisioned({
      reason: `${HOST} asks for glibc ${[...new Set(above)].join(", ")}, above the floor of ${CLANG.glibcFloor}`,
    });
  }
});

/** Lays out the directory the payload carries, at `root`. */
const layOut = Effect.fnUntraced(function* (
  root: string,
  host: string,
  { llvm, zstd, sysroot: { cells } }: Parts,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const libraries = path.join("lib", TRIPLE);
  for (const directory of ["bin", libraries, "licenses"]) {
    yield* fs.makeDirectory(path.join(root, directory), { recursive: true });
  }
  yield* fs.copyFile(host, path.join(root, "bin", HOST));
  yield* fs.chmod(path.join(root, "bin", HOST), 0o755);
  for (const headers of [
    path.join("lib", "clang", LLVM_MAJOR, "include"),
    // libclang's, where the include path of cells finds them.
    path.join("include", "clang-c"),
    path.join("include", "c++"),
    path.join("include", TRIPLE),
  ]) {
    yield* copyTree(path.join(llvm, headers), path.join(root, headers), {
      linked: true,
    });
  }
  for (const library of LIBCXX) {
    yield* fs.copyFile(
      path.join(llvm, libraries, library),
      path.join(root, libraries, library),
    );
  }
  yield* fs.copyFile(
    path.join(cells, "usr", "lib", "x86_64-linux-gnu", "libatomic.so.1"),
    path.join(root, libraries, "libatomic.so.1"),
  );
  const sysroot = path.join(root, "sysroot");
  const include = path.join("usr", "include");
  yield* copyTree(path.join(cells, include), path.join(sysroot, include), {
    linked: true,
  });
  // Clang finds libstdc++'s headers by the GCC beside them, which it knows by its crtbegin.o.
  const gcc = path.join("usr", "lib", "gcc", "x86_64-linux-gnu");
  for (const version of yield* fs.readDirectory(path.join(cells, gcc))) {
    const at = path.join(gcc, version);
    yield* fs.makeDirectory(path.join(sysroot, at), { recursive: true });
    yield* fs.copyFile(
      path.join(cells, at, "crtbegin.o"),
      path.join(sysroot, at, "crtbegin.o"),
    );
  }
  // The licences of all that it ships or the host is linked of.
  const licenses = [
    ["zstd-LICENSE", path.join(zstd, "LICENSE")],
    ...(yield* Effect.forEach(CLANG.licenses, (pin) =>
      Effect.map(download(pin, `${pin.project} licence`), (file) => [
        `llvm-${pin.project}-LICENSE`,
        file,
      ]),
    )),
    ...["libc6-dev", "linux-libc-dev", "gcc-12-base"].map((name) => [
      `ubuntu-${name}-copyright`,
      path.join(cells, "usr", "share", "doc", name, "copyright"),
    ]),
  ];
  for (const [name = "", file = ""] of licenses) {
    yield* fs.copyFile(file, path.join(root, "licenses", `${name}.txt`));
  }
});

/** Runs a cell of each language in the runtime at `root`, as a session would, and holds it to its answer. */
const answers = Effect.fnUntraced(function* (root: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "bayma-cpp-" });
  for (const language of ["c", "c++"]) {
    const spec = path.join(cwd, `${language}.json`);
    const prefix = "@@bayma-smoke@@";
    yield* fs.writeFileString(
      spec,
      JSON.stringify({
        schema_version: 1,
        event_prefix: prefix,
        code: "40 + 2",
        durability_mode: "ephemeral",
        checkpoint_json: null,
      }),
    );
    const { code, out, err } = yield* run(
      [path.join(root, "bin", HOST), `--language=${language}`],
      { cwd, input: `:exec ${spec}\n` },
    );
    const isAnswered = out
      .split("\n")
      .some((line) => line.endsWith(`${prefix}{"kind":"result","text":"42"}`));
    if (code !== 0 || !isAnswered) {
      yield* new NotProvisioned({
        reason: `${HOST} --language=${language} did not answer 40 + 2:\n${out}\n${err}`,
      });
    }
  }
}, Effect.scoped);

export const provisionClang = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { work } = yield* Workshop;
  const root = path.join(work, CLANG_TOOLCHAIN.directory);
  const make = Effect.gen(function* () {
    const parts: Parts = {
      llvm: yield* provisionLlvm,
      sysroot: yield* provisionSysroot,
      zstd: yield* provisionZstd,
      libclang: yield* provisionLibclang,
    };
    const build = yield* fs.makeTempDirectoryScoped({
      directory: path.join(work, "clang"),
      prefix: "build-",
    });
    const host = yield* buildHost(parts, build);
    yield* keepsToFloor(host, parts.llvm);
    yield* layOut(root, host, parts);
    yield* answers(root);
  }).pipe(Effect.scoped);
  yield* provisioned(root, yield* identityOf(CLANG_TOOLCHAIN), make);
  const made = <const Id extends "c" | "cpp">(
    runtimeId: Id,
    variable: string,
  ) => ({
    runtimeId,
    root,
    payloadDirectory: "clang",
    env: {},
    envPaths: { [variable]: `bin/${HOST}` },
    pathEnvPrepend: { PATH: ["bin"] },
    pins: {
      llvmVersion: CLANG.llvmVersion,
      llvmSha256: CLANG.llvm.sha256,
      zstdVersion: CLANG.zstdVersion,
      zstdSha256: CLANG.zstd.sha256,
      glibcFloor: CLANG.glibcFloor,
    },
  });
  return {
    c: made("c", "BAYMA_C_HOST_BIN"),
    cpp: made("cpp", "BAYMA_CPP_HOST_BIN"),
  } satisfies Readonly<Record<"c" | "cpp", Provisioned>>;
});
