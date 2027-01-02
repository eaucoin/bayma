/**
 * One version of each pinned tool, wherever this repository names it.
 */

/** A file that names a tool's version, and where in it the version stands. */
export interface Naming {
  readonly file: string;
  /** Matches every place the file names the version, the version its first group. */
  readonly pattern: RegExp;
}

/** Where Bun's version is named. */
export const BUN_NAMINGS: ReadonlyArray<Naming> = [
  { file: "package.json", pattern: /"packageManager": "bun@([^"]+)"/gu },
  { file: "package.json", pattern: /"bun-types": "([^"]+)"/gu },
  {
    file: "packages-build/toolchains/src/pins.ts",
    pattern: /BUN_VERSION = "([^"]+)"/gu,
  },
  { file: ".github/workflows/ci.yml", pattern: /bun-version: (\S+)/gu },
  { file: ".github/workflows/release.yml", pattern: /bun-version: (\S+)/gu },
  {
    file: ".github/workflows/repeat-under-load.yml",
    pattern: /bun-version: (\S+)/gu,
  },
];

/** What is wrong with the versions `contents`, each naming's file as read, name. */
export const versionProblems = (
  namings: ReadonlyArray<Naming>,
  contents: ReadonlyMap<string, string>,
): ReadonlyArray<string> => {
  const named = namings.map(({ file, pattern }) => ({
    file,
    versions: [
      ...new Set(
        Array.from(
          (contents.get(file) ?? "").matchAll(pattern),
          (match) => match[1] ?? "",
        ),
      ),
    ],
  }));
  const first = named.find(({ versions }) => versions.length > 0);
  return named.flatMap(({ file, versions }) => {
    if (first === undefined || versions.length === 0) {
      return [`${file} names no version where one is expected`];
    }
    const expected = first.versions[0] ?? "";
    return versions.flatMap((version) =>
      version === expected
        ? []
        : [`${file} names ${version}, where ${first.file} names ${expected}`],
    );
  });
};
