/** What a session of each language is asked, to see whether it kept what it held. */
import { type RuntimeId } from "@bayma/model";

/** Code that leaves 41 in a live variable, and code that reads it plus one. */
export const MARKER: Readonly<
  Record<RuntimeId, { readonly leave: string; readonly read: string }>
> = {
  bun: { leave: "const marker = 41", read: "marker + 1" },
  python: { leave: "marker = 41", read: "marker + 1" },
  "dotnet-script": { leave: "var marker = 41;", read: "marker + 1" },
  rust: { leave: "let marker = 41;", read: "marker + 1" },
  c: { leave: "int marker = 41;", read: "marker + 1" },
  cpp: { leave: "int marker = 41;", read: "marker + 1" },
  // Lean's sessions are never snapshotted; their checkpoints restore every declaration, so the
  // marker comes back all the same.
  lean: { leave: "def marker := 41", read: "#eval marker + 1" },
  go: { leave: "var marker = 41", read: "marker + 1" },
};
