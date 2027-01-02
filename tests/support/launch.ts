import { Cache, type Language, type Launch } from "@bayma/languages";
import { BunServices } from "@effect/platform-bun";
import { Effect, Layer } from "effect";
import { cacheDirectory, payloadLayer } from "./payload.ts";

/** What a runtime of `language` is started as, in `cwd`, from the payload the tests run from. */
export function launchOf(
  language: Language,
  cwd: string,
  scratchDir: string,
): Promise<Launch> {
  return Effect.runPromise(
    language.profile
      .command({ sessionId: "sess_test", cwd, scratchDir })
      .pipe(
        Effect.provide(
          Layer.mergeAll(
            payloadLayer,
            Layer.succeed(Cache, { directory: cacheDirectory }),
          ).pipe(Layer.provideMerge(BunServices.layer)),
        ),
      ),
  );
}
