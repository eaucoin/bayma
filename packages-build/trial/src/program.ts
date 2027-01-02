/** Where the program tried is, and the payload it runs from. */
import { Config, Effect, Option, Path } from "effect";

/** The repository this package is in. */
const repository = Effect.flatMap(Path.Path, (path) =>
  path.fromFileUrl(new URL("../../..", import.meta.url)),
).pipe(Effect.orDie);

/** What `name` names, or else `built` in the repository's dist/. */
const placed = (name: string, built: string) =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const named = yield* Config.String(name).pipe(Config.option);
    return Option.getOrElse(named, () => "") === ""
      ? path.join(yield* repository, "dist", built)
      : Option.getOrElse(named, () => "");
  }).pipe(Effect.orDie);

/** The server's program: what BAYMA_PROGRAM names, or else what `bun run build` made. */
export const program = placed("BAYMA_PROGRAM", "bayma/bayma");

/** The payload: what BAYMA_PAYLOAD_DIR names, or else what `bun run payload` made. */
export const payload = placed("BAYMA_PAYLOAD_DIR", "payload");

/** How long a test that tries bayma may take, and what it needs to. */
export const TRIED = { millis: 300_000, needs: "BAYMA_PAYLOAD_DIR" } as const;
