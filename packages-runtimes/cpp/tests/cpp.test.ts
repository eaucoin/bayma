/** What the host of C and of C++ is run with and told. */
import {
  inManifest,
  inPayload,
  machine,
  PREFIX,
  running,
  submitted,
} from "@bayma/languages/testing";
import { expect, live } from "@bayma/testing";
import { Effect, Option } from "effect";

import { c, cpp } from "../src/index.ts";

live(
  "one host is told which of the two it evaluates, and then the code and its checkpoint's JSON",
  Effect.gen(function* () {
    const host = yield* inPayload("clang", "bin/bayma-cpp-host");
    for (const [language, option] of [
      [c, "--language=c"],
      [cpp, "--language=c++"],
    ] as const) {
      const launched = yield* language.profile.command({
        sessionId: "sess_1",
        cwd: "/",
        scratchDir: "/scratch",
      });
      expect(launched).toEqual({ file: host, args: [option], env: {} });
      const { told } = yield* submitted(
        language,
        running("42", inManifest(language.runtimeId, 41)),
      );
      expect(told).toEqual(
        Option.some({
          schema_version: 1,
          event_prefix: PREFIX,
          code: "42",
          durability_mode: "checkpointed",
          checkpoint_json: "41",
        }),
      );
    }
  }).pipe(Effect.provide(machine)),
);
