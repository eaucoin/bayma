/**
 * The toolbelt: the repository's `toolbelt/`, with its packages for Bun, Python, Rust and C#
 * installed from their lockfiles with the payload's own runtimes, proven by its tests, and without
 * them then.
 */
import {
  BUN_TEST,
  PYTEST,
  runTests,
  runToSuccess,
  type Runner,
  type RunOptions,
  succeeded,
  type Words,
} from "@bayma/development";
import { type RuntimeId } from "@bayma/model";
import { TOOLBELT_DIR } from "@bayma/toolbelt";
import { Effect, FileSystem, Path } from "effect";

import { download } from "../download.ts";
import { BUN, DOTNET, PYTHON, RUST, UV } from "../pins.ts";
import { identityOf, type Provisioned, type Toolchain } from "../recipe.ts";
import {
  copyTree,
  NotProvisioned,
  pathWith,
  provisioned,
  reports,
  unpack,
  Workshop,
} from "../workshop.ts";

const SOURCE = "toolbelt";
const SKILL = "skills/bayma-runtime-python/SKILL.md";
/** What the payload does not carry: what proves the toolbelt, and what building and proving it leave. */
const NOT_SHIPPED = [
  "tests",
  "toolbelt.test.ts",
  "toolbelt.stress.test.ts",
  "rust/tests",
  // The C# project restores, and builds nothing of its own to ship.
  "dotnet/obj",
  "dotnet/Toolbelt.dll",
  "dotnet/Toolbelt.pdb",
  "dotnet/Toolbelt.deps.json",
  "build",
  "bayma_toolbelt.egg-info",
  ".ruff_cache",
];

/** The stage it is built on, where it is beside a `python` that is the payload's, as in the payload. */
export const TOOLBELT_TOOLCHAIN: Toolchain = {
  name: "toolbelt",
  directory: "toolbelt",
  alongside: [],
  pins: { UV, BUN, PYTHON, DOTNET, RUST },
  sources: [SKILL, SOURCE],
  module: import.meta.url,
};

const provisionUv = Effect.gen(function* () {
  const path = yield* Path.Path;
  const { work } = yield* Workshop;
  const directory = path.join(work, "uv");
  const uv = path.join(directory, "uv");
  yield* provisioned(
    directory,
    UV.sha256,
    Effect.gen(function* () {
      const archive = yield* download(UV, "uv");
      yield* unpack(archive, directory, "--strip-components=1");
      yield* reports([uv, "--version"], `uv ${UV.version}`);
    }),
  );
  return uv;
});

/** Each runtime's own file that one of its variables names. */
const programsOf = Effect.fnUntraced(function* (
  runtimes: Readonly<Record<RuntimeId, Provisioned>>,
) {
  const path = yield* Path.Path;
  const named = Effect.fnUntraced(function* (id: RuntimeId, variable: string) {
    const { root, envPaths } = runtimes[id];
    const at = envPaths[variable];
    return at === undefined
      ? yield* new NotProvisioned({ reason: `${id} names no ${variable}` })
      : path.join(root, at);
  });
  return {
    bun: yield* named("bun", "BAYMA_BUN_BIN"),
    python: yield* named("python", "BAYMA_PYTHON_BIN"),
    cargo: yield* named("rust", "BAYMA_CARGO_BIN"),
    rustc: yield* named("rust", "BAYMA_RUSTC_BIN"),
    seed: yield* named("rust", "BAYMA_RUST_CARGO_SEED_DIR"),
    dotnet: yield* named("dotnet-script", "BAYMA_DOTNET_ROOT"),
  };
});

const removeUnshipped = Effect.fnUntraced(function* (toolbelt: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const names = yield* fs.readDirectory(toolbelt, { recursive: true });
  yield* Effect.forEach(
    [
      ...NOT_SHIPPED,
      ...names.filter((name) => path.basename(name) === "__pycache__"),
    ],
    (name) =>
      fs.remove(path.join(toolbelt, name), { recursive: true, force: true }),
  );
});

const passes = (runner: Runner, command: Words, options: RunOptions) =>
  Effect.flatMap(runTests(runner, command, options), (ran) =>
    succeeded(command, ran),
  );

/** Where the toolbelt is, built with `runtimes`. */
export const provisionToolbelt = Effect.fnUntraced(function* (
  runtimes: Readonly<Record<RuntimeId, Provisioned>>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { repository, work } = yield* Workshop;
  const programs = yield* programsOf(runtimes);
  const { bun, python, cargo, rustc } = programs;
  const stage = path.join(work, TOOLBELT_TOOLCHAIN.directory);
  const toolbelt = path.join(stage, TOOLBELT_DIR);
  const cwd = toolbelt;

  const make = Effect.gen(function* () {
    const uv = yield* provisionUv;
    yield* fs.makeDirectory(path.join(stage, path.dirname(SKILL)), {
      recursive: true,
    });
    yield* fs.copyFile(path.join(repository, SKILL), path.join(stage, SKILL));
    yield* fs.symlink(runtimes.python.root, path.join(stage, "python"));
    yield* copyTree(path.join(repository, SOURCE), toolbelt);

    yield* runToSuccess([bun, "install", "--frozen-lockfile"], { cwd });

    const uvEnv = {
      UV_CACHE_DIR: path.join(work, "uv-cache"),
      UV_PYTHON_DOWNLOADS: "never",
    };
    yield* runToSuccess(
      [uv, "venv", "--quiet", "--relocatable", "--python", python, ".venv"],
      { cwd, env: uvEnv },
    );
    const syncPython = Effect.gen(function* () {
      yield* runToSuccess(
        [
          uv,
          "sync",
          "--quiet",
          "--frozen",
          "--all-extras",
          "--no-editable",
          "--python",
          python,
        ],
        { cwd, env: uvEnv },
      );
      // Relative, so that the payload's own Python answers it wherever the payload is.
      const link = path.join(toolbelt, ".venv", "bin", "python");
      yield* fs.remove(link, { force: true });
      yield* fs.symlink("../../../python/bin/python3", link);
    });
    yield* syncPython;

    // Roslyn's Workspaces assemblies, restored with the payload's own SDK into the toolbelt's dotnet/.
    const project = path.join(toolbelt, "dotnet");
    const dotnet = path.join(programs.dotnet, "dotnet");
    const dotnetOptions = {
      cwd: project,
      env: {
        DOTNET_ROOT: programs.dotnet,
        DOTNET_CLI_TELEMETRY_OPTOUT: "1",
        DOTNET_NOLOGO: "1",
        NUGET_PACKAGES: path.join(work, "nuget"),
      },
    };
    yield* runToSuccess([dotnet, "restore", "--locked-mode"], dotnetOptions);
    yield* runToSuccess(
      [dotnet, "build", "--no-restore", "-c", "Release", "-o", project],
      dotnetOptions,
    );

    // The toolbelt's own suites, of exactly what the payload will carry.
    const PATH = yield* pathWith(path.dirname(uv), path.dirname(bun));
    yield* passes(BUN_TEST, [bun, "test"], { cwd, env: { PATH } });
    yield* passes(
      PYTEST,
      [
        path.join(toolbelt, ".venv", "bin", "python"),
        "-m",
        "pytest",
        "tests",
        "-q",
        "-p",
        "no:cacheprovider",
      ],
      { cwd, env: { ...uvEnv, PATH } },
    );
    // Rust resolves from a copy of the seed alone, which proves that the seed has every crate the
    // toolbelt's lock names.
    const scratch = yield* fs.makeTempDirectoryScoped({
      prefix: "bayma-toolbelt-rust-",
    });
    const home = path.join(scratch, "cargo-home");
    yield* copyTree(programs.seed, home);
    yield* runToSuccess([cargo, "test", "--locked", "--offline", "--quiet"], {
      cwd,
      env: {
        CARGO_HOME: home,
        CARGO_TARGET_DIR: path.join(scratch, "target"),
        RUSTC: rustc,
        PATH: yield* pathWith(path.dirname(cargo)),
      },
    });

    // A project runner that the tests drove may have synced the environment again.
    yield* syncPython;
    yield* removeUnshipped(toolbelt);
  }).pipe(Effect.scoped);

  yield* provisioned(stage, yield* identityOf(TOOLBELT_TOOLCHAIN), make);
  return toolbelt;
});
