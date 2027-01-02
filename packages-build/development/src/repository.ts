/** This repository, which is what is developed. */
import { Effect, Path } from "effect";

/** Its root. */
export const repository = Effect.flatMap(Path.Path, (path) =>
  path.fromFileUrl(new URL("../../..", import.meta.url)),
).pipe(Effect.orDie);
