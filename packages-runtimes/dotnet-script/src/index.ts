/** C#, in a session run by bayma's own harness, a script that dotnet-script runs. */
import {
  asset,
  Cache,
  checkpointJson,
  execute,
  type Language,
  probing,
  PROMPT,
  PROMPT_LINE,
  written,
} from "@bayma/languages";
import { JSON_CODEC, LEFT_OUT, MESSAGE_BYTES } from "@bayma/model";
import { Payload } from "@bayma/payload";
import { Duration, Effect, FileSystem, Option, Path } from "effect";

import harness from "../session/harness.csx" with { type: "text" };

const CODEC = {
  codecId: "dotnet-system-text-json-v2",
  codecVersion: 2,
  payloadKind: "text-sidecar",
} as const;

/** What the harness has with its server, as C#, which reads these numbers and strings as JSON does. */
const BRIDGE = `
internal static class BaymaBridge
{
    public const int MaxMessageBytes = ${MESSAGE_BYTES};
    public const string LeftOut = ${JSON.stringify(LEFT_OUT)};
    public const string CodecId = ${JSON.stringify(CODEC.codecId)};
    public const int CodecVersion = ${CODEC.codecVersion};
    public const string PayloadKind = ${JSON.stringify(CODEC.payloadKind)};
}
`;

/** The tool's own assemblies, which the harness references where the payload holds them. */
const REFERENCED = [
  "Microsoft.CodeAnalysis.dll",
  "Microsoft.CodeAnalysis.Scripting.dll",
  "Microsoft.CodeAnalysis.CSharp.Scripting.dll",
];

/** What of the projects that dotnet-script builds needs no network. */
const PROJECT_PROPS = `<Project>
  <PropertyGroup>
    <EnableRuntimePackDownload>false</EnableRuntimePackDownload>
    <EnableAppHostPackDownload>false</EnableAppHostPackDownload>
  </PropertyGroup>
</Project>
`;

export const dotnetScript: Language = {
  runtimeId: "dotnet-script",
  displayName: "dotnet-script",
  heading: "C# (dotnet-script)",
  description:
    "Supports persistent script state, top-level async code, console output, common namespaces, cwd-relative script references, notebook-style multiline submissions, and REPL-style last-expression rendering. Checkpointed recovery preserves explicit bayma_write_checkpoint(...) state using Bayma's JSON codec. bayma_display_image(path) or bayma_display_image(bytes) shows the model a PNG, JPEG, GIF, or WebP image. The session's process keeps every cell it compiled, each costing more memory the longer the session runs: once a cell has ended, one that has come to hold more memory of its own than the server's runtime memory budget past what it held as it started, 2 GiB unless the server is told otherwise, is started again from the session's checkpoint, and the next cell is told so.",
  checkpointCodecs: [
    JSON_CODEC,
    // As it was kept in the manifest before it had a file of its own.
    { ...CODEC, payloadKind: "json-inline" },
    CODEC,
  ],
  keepsOfEachCell: Option.some(
    "every cell it compiled, each costing more the longer the session runs",
  ),
  probe: "40 + 2",
  profile: {
    command: Effect.fnUntraced(function* () {
      const paths = yield* Path.Path;
      const { value } = yield* (yield* Payload).supplied("dotnet-script");
      const cache = paths.join((yield* Cache).directory, "dotnet-script");
      yield* written(paths.join(cache, "Directory.Build.props"), PROJECT_PROPS);
      const libraries = yield* value("BAYMA_DOTNET_SCRIPT_LIB_DIR");
      const references = REFERENCED.map(
        (name) => `#r ${JSON.stringify(paths.join(libraries, name))}\n`,
      );
      const root = yield* value("BAYMA_DOTNET_ROOT");
      return {
        file: yield* value("BAYMA_DOTNET_SCRIPT_BIN"),
        args: [
          yield* asset(
            "dotnet-script",
            "bayma-dotnet-harness.csx",
            `#nullable enable\n${references.join("")}${harness}${BRIDGE}`,
          ),
        ],
        env: {
          DOTNET_SCRIPT_CACHE_LOCATION: cache,
          DOTNET_ROOT: root,
          DOTNET_ROOT_X64: root,
        },
      };
    }),
    prompt: PROMPT_LINE,
    // The first on a machine restores and compiles its harness before it prompts, on one core of a
    // busy machine for most of a minute.
    startup: Duration.minutes(2),
    interrupt: "sigint",
    interruptProbe: probing,
    snapshots: true,
  },
  prompts: [PROMPT],
  submit: Effect.fnUntraced(function* (running, files, prefix) {
    const fs = yield* FileSystem.FileSystem;
    const source = files.at("submission.csx");
    yield* fs.writeFileString(source, `${running.code}\n`);
    const submission = {
      event_prefix: prefix,
      code: running.code,
      source_path: source,
      durability_mode: running.durabilityMode,
      checkpoint_json: yield* checkpointJson("dotnet-script", running),
      checkpoint_output_path: files.at("checkpoint.json"),
    };
    return yield* execute(files, submission);
  }),
};
