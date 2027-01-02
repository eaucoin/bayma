import { Cache, type Language, type Launch } from "@bayma/languages";
import { Payload } from "@bayma/payload";
import { appliedPayload, cacheRoot } from "@bayma/engine";
import { BunServices } from "@effect/platform-bun";
import { Effect, Layer } from "effect";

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
        Effect.provide([
          Layer.succeed(Payload, appliedPayload()),
          Layer.succeed(Cache, { directory: cacheRoot() }),
          BunServices.layer,
        ]),
      ),
  );
}
