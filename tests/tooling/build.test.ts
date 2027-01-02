import { expect, live, promised } from "@bayma/testing";
import { resolve } from "node:path";
import { packageManifest } from "../../tooling/src/build.ts";

const repoRoot = resolve(import.meta.dir, "..", "..");

live(
  "the server's manifest is packages-entrypoints/server's and carries the version",
  promised(() => {
    const manifest = packageManifest(repoRoot);
    expect(manifest.name).toBe("@bayma/server");
    expect(manifest.private).toBe(true);
    expect(manifest.version).toMatch(/^\d+\.\d+\.\d+$/);
  }),
);
