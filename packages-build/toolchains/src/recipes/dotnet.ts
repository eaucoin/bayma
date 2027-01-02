/**
 * .NET: a pinned SDK, and the dotnet-script tool installed with it. The payload has what of the SDK
 * dotnet-script needs to run: the host, the shared frameworks, the SDK and the reference packs of the
 * tool's own .NET, and the tool.
 */
import { runToSuccess } from "@bayma/development";
import { Array as Arr, Effect, FileSystem, Option, Path, Schema } from "effect";

import { download } from "../download.ts";
import { DOTNET } from "../pins.ts";
import { identityOf, type Provisioned, type Toolchain } from "../recipe.ts";
import {
  copyTree,
  NotProvisioned,
  provisioned,
  reports,
  unpack,
  Workshop,
} from "../workshop.ts";

export const DOTNET_TOOLCHAIN: Toolchain = {
  name: "dotnet-script",
  directory: "dotnet",
  alongside: [],
  pins: DOTNET,
  sources: [],
  module: import.meta.url,
};

/** The SDK's directories that hold a version of theirs each, of which the tool's own .NET's is used. */
const VERSIONED = [
  "sdk",
  "shared/Microsoft.NETCore.App",
  "shared/Microsoft.AspNetCore.App",
  "packs/Microsoft.NETCore.App.Host.linux-x64",
  "packs/Microsoft.NETCore.App.Ref",
  "packs/Microsoft.AspNetCore.App.Ref",
];
/** And one whose versions are its own, the newest of which is. */
const NEWEST = "packs/NETStandard.Library.Ref";

const RuntimeConfig = Schema.fromJsonString(
  Schema.Struct({
    runtimeOptions: Schema.Struct({
      framework: Schema.Struct({ version: Schema.String }),
    }),
  }),
);

/** The newest version in `directory`, of those of `prefix`'s, where there is one. */
const newestIn = Effect.fnUntraced(function* (
  directory: string,
  prefix: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const names = yield* Effect.orElseSucceed(
    fs.readDirectory(directory),
    () => [],
  );
  return Arr.last(
    names
      .filter((name) => /^\d/u.test(name) && `${name}.`.startsWith(prefix))
      .toSorted((one, other) => Bun.semver.order(one, other)),
  );
});

/** The directories of the SDK at `sdk` that dotnet-script's libraries, in `libraries`, run with. */
export const neededOf = Effect.fnUntraced(function* (
  sdk: string,
  libraries: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { runtimeOptions } = yield* Effect.flatMap(
    fs.readFileString(path.join(libraries, "dotnet-script.runtimeconfig.json")),
    Schema.decodeEffect(RuntimeConfig),
  );
  const [major = "", minor = ""] = runtimeOptions.framework.version.split(".");
  const versions = yield* Effect.forEach(
    [
      ...VERSIONED.map(
        (directory) => [directory, `${major}.${minor}.`] as const,
      ),
      [NEWEST, ""] as const,
    ],
    ([directory, prefix]) =>
      Effect.map(
        newestIn(path.join(sdk, directory), prefix),
        Option.map((version) => path.join(directory, version)),
      ),
  );
  return ["host", "sdk-manifests", ...Arr.getSomes(versions)];
});

export const provisionDotnet = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { work } = yield* Workshop;
  const directory = path.join(work, DOTNET_TOOLCHAIN.directory);
  const root = path.join(directory, "payload");
  const tools = path.join(root, "tools");
  const env = {
    DOTNET_CLI_HOME: directory,
    DOTNET_CLI_TELEMETRY_OPTOUT: "1",
    DOTNET_NOLOGO: "1",
    DOTNET_SKIP_FIRST_TIME_EXPERIENCE: "1",
  };
  const make = Effect.gen(function* () {
    // The whole SDK is for installing the tool alone.
    const sdk = yield* fs.makeTempDirectoryScoped({
      prefix: "bayma-dotnet-sdk-",
    });
    yield* unpack(yield* download(DOTNET, ".NET SDK"), sdk);
    yield* fs.makeDirectory(root);
    yield* runToSuccess(
      [
        path.join(sdk, "dotnet"),
        "tool",
        "install",
        "dotnet-script",
        "--version",
        DOTNET.scriptVersion,
        "--tool-path",
        tools,
      ],
      { env: { ...env, DOTNET_ROOT: sdk } },
    );
    // Where the tool's store has it as its own host runs it: built for the SDK's .NET.
    const libraries = path.join(
      tools,
      ".store/dotnet-script",
      DOTNET.scriptVersion,
      "dotnet-script",
      DOTNET.scriptVersion,
      "tools",
      `net${DOTNET.sdkVersion.split(".")[0]}.0`,
      "any",
    );
    if (!(yield* fs.exists(path.join(libraries, "Dotnet.Script.Core.dll")))) {
      yield* new NotProvisioned({
        reason: `dotnet-script's libraries are not in ${libraries}`,
      });
    }
    yield* fs.copyFile(path.join(sdk, "dotnet"), path.join(root, "dotnet"));
    yield* fs.chmod(path.join(root, "dotnet"), 0o755);
    yield* Effect.forEach(yield* neededOf(sdk, libraries), (needed) =>
      copyTree(path.join(sdk, needed), path.join(root, needed)),
    );
    // dotnet-script finds its own libraries through the tool's store; a short name for them keeps
    // the paths of the projects it writes well under what those may be.
    yield* copyTree(libraries, path.join(root, "ds"));
    yield* reports(
      [path.join(tools, "dotnet-script"), "--version"],
      DOTNET.scriptVersion,
      { env: { ...env, DOTNET_ROOT: root } },
    );
  }).pipe(Effect.scoped);
  yield* provisioned(directory, yield* identityOf(DOTNET_TOOLCHAIN), make);
  return {
    runtimeId: "dotnet-script",
    root,
    env: {
      DOTNET_MULTILEVEL_LOOKUP: "0",
      DOTNET_NOLOGO: "1",
      DOTNET_SKIP_FIRST_TIME_EXPERIENCE: "1",
    },
    envPaths: {
      DOTNET_ROOT: ".",
      BAYMA_DOTNET_ROOT: ".",
      BAYMA_DOTNET_SCRIPT_BIN: "tools/dotnet-script",
      BAYMA_DOTNET_SCRIPT_LIB_DIR: "ds",
    },
    pathEnvPrepend: { PATH: [".", "tools"] },
    pins: {
      sdkVersion: DOTNET.sdkVersion,
      sdkSha256: DOTNET.sha256,
      sdkUrl: DOTNET.url,
      scriptVersion: DOTNET.scriptVersion,
    },
  } satisfies Provisioned;
});
