/** The languages bayma runs, in the order its clients are told of them. */
import { type Language } from "@bayma/languages";
import { bun } from "@bayma/runtime-bun";
import { c, cpp } from "@bayma/runtime-cpp";
import { dotnetScript } from "@bayma/runtime-dotnet-script";
import { go } from "@bayma/runtime-go";
import { lean } from "@bayma/runtime-lean";
import { python } from "@bayma/runtime-python";
import { rust } from "@bayma/runtime-rust";

/** At least one of them, each once. */
export type Languages = readonly [Language, ...ReadonlyArray<Language>];

export const LANGUAGES: Languages = [
  bun,
  python,
  dotnetScript,
  rust,
  c,
  cpp,
  lean,
  go,
];
