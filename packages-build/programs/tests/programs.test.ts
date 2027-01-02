/** What the programs bayma ships hold, and what the command's package does. */
import { answerOf, repository } from "@bayma/development";
import { expect, live, slow, test } from "@bayma/testing";
import { Effect, FileSystem, Path, Schema } from "effect";

import {
  buildCommand,
  COMMAND_MANIFEST,
  pin,
  RELEASE_MODULE,
  releaseModule,
  shipsNoneOfDevelopment,
} from "../src/index.ts";

live(
  "between releases the command pins no image",
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const file = path.join(yield* repository, RELEASE_MODULE);
    expect(yield* fs.readFileString(file)).toBe(releaseModule());
  }),
);

live(
  "a release pins a sha256 digest, and nothing else",
  Effect.gen(function* () {
    const digest = `sha256:${"0a".repeat(32)}`;
    expect(releaseModule(digest)).toContain(
      `IMAGE_DIGEST: string = "${digest}";`,
    );
    for (const given of ["latest", "sha256:1234", ""]) {
      const refused = yield* Effect.flip(pin(given));
      expect(refused.message).toBe(`${given} is no sha256 digest`);
    }
  }),
);

test(
  "a program with anything of bayma's development in it is refused",
  Effect.gen(function* () {
    yield* shipsNoneOfDevelopment(["packages-core/telemetry/src/index.ts"]);
    const refused = yield* Effect.flip(
      shipsNoneOfDevelopment([
        "packages-build/development/src/index.ts",
        "packages-core/core/src/index.ts",
        "packages-core/telemetry/src/testing.ts",
      ]),
    );
    expect(refused.message).toBe(
      "packages-build/development/src/index.ts is of bayma's development, packages-core/telemetry/src/testing.ts is for its tests, which bayma is not to ship",
    );
  }),
);

const Packed = Schema.fromJsonString(
  Schema.Array(
    Schema.Struct({
      files: Schema.Array(Schema.Struct({ path: Schema.String })),
    }),
  ),
);

slow(
  "the package npm packs holds the script, its programs and its manifest alone, and depends on nothing",
  "programs are compiled",
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const dist = yield* fs.makeTempDirectoryScoped();
    const packed = yield* Effect.flatMap(
      answerOf(["npm", "pack", "--dry-run", "--json"], {
        cwd: yield* buildCommand(dist),
      }),
      Schema.decodeEffect(Packed),
    );
    expect(
      packed.map(({ files }) => files.map(({ path }) => path).toSorted()),
    ).toEqual([
      ["bin/bayma", "linux-x64-musl/bayma", "linux-x64/bayma", "package.json"],
    ]);
    expect(COMMAND_MANIFEST).not.toHaveProperty("dependencies");
  }),
  { millis: 180_000, where: Bun.which("npm") !== null },
);
