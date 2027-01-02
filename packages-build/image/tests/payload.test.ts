/** The payload as it was assembled, where it was. */
import { answerOf } from "@bayma/development";
import { RUNTIME_IDS } from "@bayma/model";
import { payload } from "@bayma/trial";
import { PAYLOAD_MANIFEST, PayloadManifestFile } from "@bayma/payload";
import { expect, slow } from "@bayma/testing";
import { PLATFORM } from "@bayma/toolchains";
import { Effect, FileSystem, Path, Record, Schema } from "effect";

slow(
  "the assembled payload describes every runtime, its pins and where it is",
  "it is there only where it was assembled",
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* payload;
    const { platform, runtimes } = yield* Effect.flatMap(
      fs.readFileString(path.join(directory, PAYLOAD_MANIFEST)),
      Schema.decodeEffect(PayloadManifestFile),
    );
    expect(platform).toBe(PLATFORM);
    // Each runtime has its own directory, except C and C++, which share their host.
    expect(Record.map(runtimes, ({ root }) => root)).toEqual({
      bun: "bun",
      python: "python",
      "dotnet-script": "dotnet-script",
      rust: "rust",
      c: "clang",
      cpp: "clang",
      lean: "lean",
      go: "go",
    });
    for (const id of RUNTIME_IDS) {
      const { root, pins } = runtimes[id];
      expect(yield* fs.exists(path.join(directory, root))).toBe(true);
      expect(pins).not.toEqual({});
    }
  }),
  { needs: "BAYMA_PAYLOAD_DIR" },
);

slow(
  "anyone may read the assembled payload and run its programs",
  "every file of the payload is looked at",
  Effect.gen(function* () {
    // bayma's image runs as whoever starts it.
    const closed = yield* answerOf([
      "find",
      yield* payload,
      ...(
        "( -type d -not -perm -555 ) -o ( -type f -not -perm -444 )" +
        " -o ( -type f -perm -100 -not -perm -555 )"
      ).split(" "),
    ]);
    expect(closed).toBe("");
  }),
  { needs: "BAYMA_PAYLOAD_DIR" },
);
