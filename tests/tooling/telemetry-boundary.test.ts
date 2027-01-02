import { expect, live, promised } from "@bayma/testing";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { assertShipsOwnTelemetry } from "../../tooling/src/telemetry/boundary.ts";

// bayma ships its own telemetry and nothing of its development's, and loads
// the SDK only where telemetry is configured.

const repoRoot = resolve(import.meta.dir, "..", "..");

/** The repository's files under `paths`, committed or not, but not ignored. */
function repositoryFiles(...paths: string[]): string[] {
  return spawnSync(
    "git",
    ["ls-files", "--cached", "--others", "--exclude-standard", ...paths],
    { cwd: repoRoot },
  )
    .stdout.toString()
    .split("\n")
    .filter(Boolean);
}

/** The modules a source file imports, statically or dynamically. */
function imports(path: string): { specifier: string; dynamic: boolean }[] {
  const source = readFileSync(join(repoRoot, path), "utf8");
  return [
    ...source.matchAll(/\bfrom\s+["']([^"']+)["']/g),
    ...source.matchAll(/^\s*import\s+["']([^"']+)["']/gm),
  ]
    .map((match) => ({ specifier: match[1]!, dynamic: false }))
    .concat(
      [...source.matchAll(/\bimport\(\s*["']([^"']+)["']\s*\)/g)].map(
        (match) => ({ specifier: match[1]!, dynamic: true }),
      ),
    );
}

live(
  "no package bayma ships depends on the tooling",
  promised(() => {
    for (const manifest of repositoryFiles("packages-*/*/package.json")) {
      const { dependencies, devDependencies, peerDependencies } = JSON.parse(
        readFileSync(join(repoRoot, manifest), "utf8"),
      ) as Record<string, Record<string, string> | undefined>;
      for (const name of Object.keys({
        ...dependencies,
        ...devDependencies,
        ...peerDependencies,
      }))
        expect(`${manifest}: ${name}`).not.toMatch(/: @bayma\/tooling$/);
    }
    for (const source of repositoryFiles("packages-*").filter((path) =>
      /\.(ts|js|mjs|cjs)$/.test(path),
    ))
      for (const { specifier } of imports(source))
        expect(`${source}: ${specifier}`).not.toMatch(/: .*\btooling\//);
  }),
);

live(
  "only telemetry that is configured loads the SDK",
  promised(() => {
    // Everything else records through OpenTelemetry's API, which records
    // nothing by itself; the SDK is sdk.ts's alone, and imported only when the
    // environment configures telemetry. bayma itself needs neither.
    const sdk = "tooling/src/telemetry/sdk.ts";
    const api = new Set(["@opentelemetry/api", "@opentelemetry/api-logs"]);
    for (const source of repositoryFiles("packages-*", "tooling", "tests")) {
      if (!/\.ts$/.test(source)) continue;
      for (const { specifier, dynamic } of imports(source)) {
        if (specifier.startsWith("@opentelemetry/") && !api.has(specifier))
          expect(source).toBe(sdk);
        if (/(^|\/)sdk\.ts$/.test(specifier))
          expect({ source, dynamic }).toEqual({
            source: "tooling/src/telemetry/exporting.ts",
            dynamic: true,
          });
      }
    }
  }),
);

live(
  "a program with development tooling or OpenTelemetry's SDK in it is refused",
  promised(() => {
    expect(() =>
      assertShipsOwnTelemetry(["packages-core/telemetry/src/index.ts"]),
    ).not.toThrow();
    for (const [module, what] of [
      ["tooling/src/telemetry/index.ts", "development tooling"],
      ["node_modules/@opentelemetry/core/build/src/index.js", "SDK"],
    ] as const)
      expect(() => assertShipsOwnTelemetry([module])).toThrow(what);
  }),
);
