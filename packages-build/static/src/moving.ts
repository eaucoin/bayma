/**
 * The folders this repository is moving out of, held to the checks they were written under. A
 * step counts their lines, so that what is new goes where every rule holds. Once they are gone
 * this goes with them.
 */

/** Each folder being moved out of, and the most lines of TypeScript it may hold. */
export const MOVING: Readonly<Record<string, number>> = {
  packages: 19_665,
  tests: 33_830,
  tooling: 4796,
};

/** What is wrong with `lines`, those each folder holds now. */
export const movingProblems = (
  lines: Readonly<Record<string, number>>,
  most: Readonly<Record<string, number>> = MOVING,
): ReadonlyArray<string> =>
  Object.entries(most).flatMap(([folder, limit]) => {
    const now = lines[folder] ?? 0;
    return now > limit
      ? [
          `${folder}/ holds ${now} lines of TypeScript, more than the ${limit} it held: put what is new in a packages-* directory`,
        ]
      : [];
  });
