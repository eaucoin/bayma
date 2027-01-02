/**
 * Everything about this repository that can be checked without running bayma: its types, its
 * lint, its formatting, what each package may depend on, and the versions it pins. `bun run static`
 * runs every check side by side and says all that failed.
 */
export * from "./checks.ts";
export * from "./command.ts";
export * from "./layout.ts";
export * from "./versions.ts";
