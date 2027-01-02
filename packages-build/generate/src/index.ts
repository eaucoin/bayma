/**
 * What writes the packages in packages-generated: each from a description someone else keeps, of
 * which it takes what bayma uses and no more; and what bayma's own hosts share with their server. `bun run generate`
 * writes them all, and the static command sees that they are what they would be written as.
 */
export * from "./command.ts";
export * from "./docker.ts";
export * from "./generated.ts";
export * from "./hosts.ts";
export * from "./narrow.ts";
