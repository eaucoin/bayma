/** A language for its tests: what its runtime would be started as, and told, with no runtime run. */
import { type Checkpoint, type RuntimeId } from "@bayma/model";
import { layer as payloadIn, Payload } from "@bayma/payload";
import { MANIFEST, writePayload } from "@bayma/payload/testing";
import { type Running } from "@bayma/sessions";
import { Effect, FileSystem, Layer, Option, Path, Schema } from "effect";

import { Cache } from "./cache.ts";
import { type ExecFiles } from "./exec-files.ts";
import { type Language } from "./language.ts";

/** What each envelope of an exec told of here begins with. */
export const PREFIX = "__BAYMA_EVENT_TEST__";

/**
 * A machine with a payload whose files are empty, Bun's digest said, and nothing cached:
 * both end with the test.
 */
export const machine = Layer.unwrap(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const paths = yield* Path.Path;
    const root = yield* Effect.flatMap(
      fs.makeTempDirectoryScoped(),
      (directory) => fs.realPath(directory),
    );
    const payload = paths.join(root, "payload");
    yield* fs.makeDirectory(payload);
    yield* writePayload(payload, {
      ...MANIFEST,
      runtimes: {
        ...MANIFEST.runtimes,
        bun: { ...MANIFEST.runtimes.bun, digest: "bun" },
      },
    });
    return Layer.merge(
      payloadIn(payload, {}),
      Layer.succeed(Cache, { directory: paths.join(root, "cache") }),
    );
  }),
);

/** Where `path` of the runtime `root` is in the payload. */
export const inPayload = (root: string, path: string) =>
  Effect.map(Effect.zip(Payload, Path.Path), ([{ directory }, paths]) =>
    paths.join(directory, root, path),
  );

/** Code to run, in a session that has no checkpoint unless `checkpoint` is given. */
export const running = (
  code: string,
  checkpoint: Option.Option<{
    readonly manifest: Checkpoint;
    readonly payload: Option.Option<string>;
  }> = Option.none(),
): Running => ({
  sessionId: "sess_1",
  execId: "exec_1",
  code,
  durabilityMode: "checkpointed",
  checkpoint,
  checkpointReuse: false,
});

/** A checkpoint of `runtimeId`'s that the manifest holds whole. */
export const inManifest = (runtimeId: RuntimeId, inlineJson: number) =>
  Option.some({
    manifest: {
      schemaVersion: 1,
      revision: "ckpt_1",
      updatedAtMs: 0,
      runtimeId,
      codecId: "json-v1",
      codecVersion: 1,
      payloadKind: "json-inline",
      inlineJson,
      byteLength: 2,
      sha256: "0".repeat(64),
      compatibility: {},
    } as const,
    payload: Option.none<string>(),
  });

/** One that `file` holds, as `payloadKind` says. */
export const inFile = (
  runtimeId: RuntimeId,
  payloadKind: "binary-sidecar" | "text-sidecar",
  file: string,
) =>
  Option.some({
    manifest: {
      schemaVersion: 1,
      revision: "ckpt_1",
      updatedAtMs: 0,
      runtimeId,
      codecId: "a-codec",
      codecVersion: 1,
      payloadKind,
      payloadPath: "payload",
      byteLength: 2,
      sha256: "0".repeat(64),
      compatibility: {},
    } as const,
    payload: Option.some(file),
  });

/**
 * What a runtime of `language` is written for it to run `given`, the files that are written for it,
 * and, where it is one of bayma's own hosts, what those tell it: in each, the exec's directory is
 * `<exec>`.
 */
export const submitted = Effect.fnUntraced(function* (
  language: Language,
  given: Running,
) {
  const fs = yield* FileSystem.FileSystem;
  const paths = yield* Path.Path;
  const directory = yield* fs.makeTempDirectoryScoped();
  const files: ExecFiles = {
    directory,
    at: (name) => paths.join(directory, name),
  };
  const input = yield* language.submit(given, files, PREFIX);
  const unplaced = (text: string) => text.replaceAll(directory, "<exec>");
  const written = new Map(
    yield* Effect.forEach(yield* fs.readDirectory(directory), (name) =>
      Effect.map(
        fs.readFileString(files.at(name)),
        (text) => [name, unplaced(text)] as const,
      ),
    ),
  );
  return {
    input: unplaced(input),
    files: written,
    told: Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown))(
      written.get("submission.json"),
    ),
  };
});
