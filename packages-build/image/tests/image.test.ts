/** What the image is built of, and what is refused. */
import { BAYMA_VERSION } from "@bayma/core/version";
import { repository } from "@bayma/development";
import { MANIFEST } from "@bayma/payload/testing";
import { SERVER } from "@bayma/programs";
import { expect, live, slow, test } from "@bayma/testing";
import { Effect, FileSystem, Path } from "effect";

import {
  buildCommandOf,
  buildImage,
  IMAGE_TAGS,
  payloadLayers,
} from "../src/index.ts";

/** What the repository's file `name` says. */
const fileOf = (name: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    return yield* fs.readFileString(path.join(yield* repository, name));
  });

test(
  "the image is built for this machine and for its registry, of the repository's Dockerfile and context",
  Effect.sync(() => {
    expect(IMAGE_TAGS).toEqual([
      `bayma:${BAYMA_VERSION}`,
      `ghcr.io/eaucoin/bayma:${BAYMA_VERSION}`,
    ]);
    expect(buildCommandOf("/repo", { bun: "ab" })).toEqual([
      "docker",
      "build",
      "--platform",
      "linux/amd64",
      "--file",
      "/repo/Dockerfile",
      "--label",
      'io.github.eaucoin.bayma.runtimes={"bun":"ab"}',
      "--tag",
      IMAGE_TAGS[0],
      "--tag",
      IMAGE_TAGS[1],
      "/repo",
    ]);
  }),
);

live(
  "the image carries each of the payload's directories as a layer, where it is in the payload",
  Effect.gen(function* () {
    expect(payloadLayers(yield* fileOf("Dockerfile"))).toEqual([
      "bun",
      "python",
      "dotnet-script",
      "rust",
      "clang",
      "lean",
      "go",
      "toolbelt",
      "payload.json",
    ]);
    expect(
      payloadLayers("COPY dist/payload/bun /opt/bayma/payload/python\n"),
    ).toEqual([]);
  }),
);

live(
  "the image runs the server as the program it is, collecting nothing as it idles",
  Effect.gen(function* () {
    const dockerfile = yield* fileOf("Dockerfile");
    expect(dockerfile).toMatch(
      /^ENTRYPOINT \[.*"--", "\/opt\/bayma\/bayma"\]$/mu,
    );
    expect(dockerfile).toContain("\nENV BUN_IDLE_GC_SECONDS=0\n");
  }),
);

live(
  "the image builds the sandbox hook by itself, from the source its context admits",
  Effect.gen(function* () {
    expect(yield* fileOf("Dockerfile")).toContain(
      "gcc -O2 -Wall -Wextra -Werror -o /usr/local/bin/bayma-sandbox-hook /tmp/native/sandbox-hook.c",
    );
    expect((yield* fileOf(".dockerignore")).split("\n")).toContain(
      "!packages-surfaces/sandbox-hook/native/sandbox-hook.c",
    );
  }),
);

/** A program that says it is of `version`, in `dist`. */
const programIn = Effect.fnUntraced(function* (dist: string, version: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const program = path.join(dist, SERVER);
  yield* fs.makeDirectory(path.dirname(program), { recursive: true });
  yield* fs.writeFileString(program, `#!/bin/sh\necho ${version}\n`, {
    mode: 0o755,
  });
});

/** A payload of `version` with `directories`, in `dist`. */
const payloadIn = Effect.fnUntraced(function* (
  dist: string,
  version: string,
  ...directories: ReadonlyArray<string>
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const payload = path.join(dist, "payload");
  yield* fs.makeDirectory(payload, { recursive: true });
  yield* Effect.forEach(directories, (name) =>
    fs.makeDirectory(path.join(payload, name)),
  );
  yield* fs.writeFileString(
    path.join(payload, "payload.json"),
    JSON.stringify({ ...MANIFEST, version }),
  );
});

slow(
  "no image is built but of this version's program and payload, the payload copied whole",
  "programs are run",
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const dist = yield* fs.makeTempDirectoryScoped();
    const refusal = Effect.map(
      Effect.flip(buildImage(dist)),
      ({ message }) => message,
    );
    expect(yield* refusal).toBe(
      `${dist}/bayma/bayma is missing; run \`bun run build\` first`,
    );
    yield* programIn(dist, BAYMA_VERSION);
    expect(yield* refusal).toBe(
      `${dist}/payload/payload.json is missing; run \`bun run payload\` first`,
    );
    yield* payloadIn(dist, "0.0.1", "bun", "zig");
    expect(yield* refusal).toBe(
      `the payload is 0.0.1, not ${BAYMA_VERSION}; run \`bun run payload\``,
    );
    yield* payloadIn(dist, BAYMA_VERSION);
    expect(yield* refusal).toBe(
      "the Dockerfile copies bun, clang, dotnet-script, go, lean, payload.json, python, rust, toolbelt of the payload, which holds bun, payload.json, zig",
    );
    yield* programIn(dist, "0.0.1");
    expect(yield* refusal).toContain("0.0.1");
  }),
);
