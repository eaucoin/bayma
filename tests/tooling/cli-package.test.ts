import { expect, live, promised, slow } from "@bayma/testing";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { buildCli, cliManifest } from "../../tooling/src/cli-package.ts";
import { IMAGE_REPOSITORIES } from "../../tooling/src/image.ts";
import { RELEASE_MODULE, releaseModule } from "../../tooling/src/release.ts";
import { runOrThrow } from "../../tooling/src/shared/process.ts";

const repoRoot = resolve(import.meta.dir, "..", "..");

live(
  "between releases the command pins no image, as the release module's template says",
  promised(() => {
    expect(readFileSync(join(repoRoot, RELEASE_MODULE), "utf8")).toBe(
      releaseModule(""),
    );
    expect(releaseModule("")).toContain(
      `IMAGE_REPOSITORY = "${IMAGE_REPOSITORIES[1]}"`,
    );
  }),
);

live(
  "a release pins the command to a sha256 digest, and nothing else",
  promised(() => {
    const digest = `sha256:${"0a".repeat(32)}`;
    expect(releaseModule(digest)).toContain(
      `IMAGE_DIGEST: string = "${digest}";`,
    );
    expect(() => releaseModule("latest")).toThrow(
      "latest is not a sha256 digest",
    );
    expect(() => releaseModule("sha256:1234")).toThrow(
      "is not a sha256 digest",
    );
  }),
);

slow(
  "the package npm packs holds the script, its programs and its manifest alone, and depends on nothing",
  "programs are compiled",
  promised(async () => {
    const out = mkdtempSync(join(tmpdir(), "bayma-package-"));
    try {
      const { stdout } = await runOrThrow(
        ["npm", "pack", "--dry-run", "--json"],
        { cwd: await buildCli(repoRoot, out) },
      );
      const [report] = JSON.parse(stdout) as { files: { path: string }[] }[];
      expect(report!.files.map(({ path }) => path).sort()).toEqual([
        "bin/bayma",
        "linux-x64-musl/bayma",
        "linux-x64/bayma",
        "package.json",
      ]);
      const manifest = cliManifest(repoRoot);
      expect(manifest.name).toBe("bayma-repl");
      expect(manifest.dependencies).toBeUndefined();
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  }),
  { millis: 180_000 },
);
