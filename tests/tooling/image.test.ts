import { expect, live, promised, slow } from "@bayma/testing";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { TOOLBELT_DIR } from "@bayma/engine";
import {
  BUNDLE,
  BUNDLE_DIR,
  packageManifest,
} from "../../tooling/src/build.ts";
import {
  buildImage,
  imageBuildCommand,
  imageTags,
  payloadLayers,
} from "../../tooling/src/image.ts";
import { withTempDir } from "../support/temp.ts";

const repoRoot = resolve(import.meta.dir, "..", "..");

live(
  "the image is tagged locally and for its registry at one version",
  promised(() => {
    expect(imageTags("1.2.3")).toEqual([
      "bayma:1.2.3",
      "ghcr.io/eaucoin/bayma:1.2.3",
    ]);
  }),
);

live(
  "the image is built from the repository's Dockerfile and context",
  promised(() => {
    expect(
      imageBuildCommand("/repo", imageTags("1.2.3"), { bun: "ab" }),
    ).toEqual([
      "docker",
      "build",
      "--platform",
      "linux/amd64",
      "--file",
      join("/repo", "Dockerfile"),
      "--label",
      'io.github.eaucoin.bayma.runtimes={"bun":"ab"}',
      "--tag",
      "bayma:1.2.3",
      "--tag",
      "ghcr.io/eaucoin/bayma:1.2.3",
      "/repo",
    ]);
  }),
);

live(
  "the image carries each of the payload's directories as a layer",
  promised(() => {
    const dockerfile = readFileSync(join(repoRoot, "Dockerfile"), "utf8");
    expect(payloadLayers(dockerfile)).toEqual([
      "bun",
      "python",
      "dotnet-script",
      "rust",
      "clang",
      "lean",
      "go",
      TOOLBELT_DIR,
      "payload.json",
    ]);
    expect(() =>
      payloadLayers("COPY dist/payload/bun /opt/bayma/payload/python\n"),
    ).toThrow("copies bun to python");
  }),
);

live(
  "the image runs the server without V8's memory reducer, its garbage collection exposed to it",
  promised(() => {
    const dockerfile = readFileSync(join(repoRoot, "Dockerfile"), "utf8");
    const entrypoint = JSON.parse(
      /^ENTRYPOINT (.+)$/m.exec(dockerfile)![1]!,
    ) as string[];
    expect(entrypoint.slice(entrypoint.lastIndexOf("--") + 1)).toEqual([
      "node",
      "--no-memory-reducer",
      "--expose-gc",
      "--disable-warning=ExperimentalWarning",
      "/opt/bayma/bayma.js",
    ]);
  }),
);

live(
  "the image builds the sandbox hook without Node, from the source its context admits",
  promised(() => {
    const dockerfile = readFileSync(join(repoRoot, "Dockerfile"), "utf8");
    expect(dockerfile).toContain(
      "gcc -O2 -Wall -Wextra -Werror -o /usr/local/bin/bayma-sandbox-hook /tmp/native/sandbox-hook.c",
    );
    expect(
      readFileSync(join(repoRoot, ".dockerignore"), "utf8").split("\n"),
    ).toContain("!packages/core/native/sandbox-hook.c");
  }),
);

slow(
  "an image is not built from a payload the Dockerfile does not copy whole",
  "programs are run",
  promised(async () => {
    const { version } = packageManifest(repoRoot);
    await withTempDir(async (dist) => {
      mkdirSync(join(dist, BUNDLE_DIR));
      writeFileSync(
        join(dist, BUNDLE),
        `console.log(${JSON.stringify(version)});\n`,
      );
      const payload = join(dist, "payload");
      mkdirSync(join(payload, "bun"), { recursive: true });
      mkdirSync(join(payload, "zig"));
      writeFileSync(join(payload, "payload.json"), JSON.stringify({ version }));
      await expect(buildImage(repoRoot, dist)).rejects.toThrow(
        "the Dockerfile copies bun, clang, dotnet-script, go, lean, payload.json, python, rust, toolbelt of the payload, which holds bun, payload.json, zig",
      );
    });
  }),
);

live(
  "an image is not built without the bundle it carries",
  promised(async () => {
    await withTempDir(async (dist) => {
      await expect(buildImage(repoRoot, dist)).rejects.toThrow(
        "run `bun run build` first",
      );
    });
  }),
);
