/** The languages bayma runs. */
import { Schema } from "effect";

/** In the order they are presented in. */
export const RuntimeId = Schema.Literals([
  "bun",
  "python",
  "dotnet-script",
  "rust",
  "c",
  "cpp",
  "lean",
  "go",
]);
export type RuntimeId = typeof RuntimeId.Type;

export const RUNTIME_IDS: ReadonlyArray<RuntimeId> = RuntimeId.literals;
