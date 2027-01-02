/** What C#'s harness is run with and told. */
import { Cache } from "@bayma/languages";
import {
  inPayload,
  machine,
  PREFIX,
  running,
  submitted,
} from "@bayma/languages/testing";
import { expect, live } from "@bayma/testing";
import { Effect, FileSystem, Option } from "effect";

import { dotnetScript } from "../src/index.ts";

live(
  "the payload's dotnet-script runs a harness on the payload's assemblies, building what it needs without a network",
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const { directory } = yield* Cache;
    const { file, args, env } = yield* dotnetScript.profile.command({
      sessionId: "sess_1",
      cwd: "/",
      scratchDir: "/scratch",
    });
    const root = yield* inPayload("dotnet-script", ".");
    expect(file).toBe(yield* inPayload("dotnet-script", "tools/dotnet-script"));
    expect(env).toEqual({
      DOTNET_SCRIPT_CACHE_LOCATION: `${directory}/dotnet-script`,
      DOTNET_ROOT: root,
      DOTNET_ROOT_X64: root,
    });
    const harness = yield* fs.readFileString(args[0] ?? "");
    expect(harness.split("\n").slice(0, 2)).toEqual([
      "#nullable enable",
      `#r "${yield* inPayload("dotnet-script", "lib/Microsoft.CodeAnalysis.dll")}"`,
    ]);
    expect(harness).toContain("public const int MaxMessageBytes = 65536;");
    expect(
      yield* fs.readFileString(
        `${directory}/dotnet-script/Directory.Build.props`,
      ),
    ).toContain("<EnableAppHostPackDownload>false</EnableAppHostPackDownload>");
  }).pipe(Effect.provide(machine)),
);

live(
  "its harness is told the code, and that there is no checkpoint where there is none",
  Effect.gen(function* () {
    const { files, told } = yield* submitted(dotnetScript, running("42"));
    expect(files.get("submission.csx")).toBe("42\n");
    expect(told).toEqual(
      Option.some({
        event_prefix: PREFIX,
        code: "42",
        source_path: "<exec>/submission.csx",
        durability_mode: "checkpointed",
        checkpoint_json: null,
        checkpoint_output_path: "<exec>/checkpoint.json",
      }),
    );
  }).pipe(Effect.provide(machine)),
);
