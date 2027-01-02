/**
 * What a package may depend on, and the one version all have. A package's directory names its tier,
 * and a tier may depend on itself and on those before it. Decided from the packages' manifests alone.
 */
import { BAYMA_VERSION } from "@bayma/core/version";

/** The tiers, in the order of dependence. */
export const TIERS = [
  "packages-generated",
  "packages-core",
  "packages-clients",
  "packages-engine",
  "packages-runtimes",
  "packages-surfaces",
  "packages-build",
  "packages-entrypoints",
] as const;

export type Tier = (typeof TIERS)[number];

/** A package, as its manifest and its place say. */
export interface Package {
  readonly name: string;
  readonly version: string;
  readonly tier: string;
  readonly directory: string;
  /** The names of what it depends on, in development too. */
  readonly dependencies: ReadonlyArray<string>;
  /** Whether it has an index that begins by saying what the package is. */
  readonly described: boolean;
}

const rankOf = (tier: string): number =>
  TIERS.findIndex((each) => each === tier);

/** What is wrong with the packages' layout, a line each. */
export const layoutProblems = (
  packages: ReadonlyArray<Package>,
): ReadonlyArray<string> => {
  const byName = new Map(packages.map((each) => [each.name, each]));
  return packages.flatMap((each) => {
    const rank = rankOf(each.tier);
    if (rank === -1) {
      return [
        `${each.directory}: ${each.tier} is no tier: one of ${TIERS.join(", ")}`,
      ];
    }
    const undescribed = each.described
      ? []
      : [
          `${each.directory}: src/index.ts does not begin by saying what the package is`,
        ];
    const versioned =
      each.version === BAYMA_VERSION
        ? []
        : [
            `${each.directory}: is ${each.version}, where bayma is ${BAYMA_VERSION}`,
          ];
    const upward = each.dependencies.flatMap((name) => {
      const other = byName.get(name);
      return other !== undefined && rankOf(other.tier) > rank
        ? [
            `${each.directory}: depends on ${name}, of ${other.tier}, which comes after ${each.tier}`,
          ]
        : [];
    });
    return [...undescribed, ...versioned, ...upward];
  });
};
