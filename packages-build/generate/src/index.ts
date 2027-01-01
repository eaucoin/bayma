/**
 * What writes the packages in packages-generated: each from a description someone else keeps, of
 * which it takes what bayma uses and no more. `bun run generate` writes them, and the static
 * command sees that they are what they would be written as.
 */
export * from "./docker.ts";
export * from "./generated.ts";
export * from "./narrow.ts";
