/** Every toolchain made, and what is left of it for the payload. */
import { ATTRIBUTE, answerOf } from "@bayma/development";
import { RUNTIME_IDS } from "@bayma/model";
import {
  Clock,
  Console,
  Duration,
  Effect,
  FileSystem,
  Path,
  Schema,
} from "effect";

import { Provisioned } from "./recipe.ts";
import { provisionBun } from "./recipes/bun.ts";
import { provisionClang } from "./recipes/clang.ts";
import { provisionDotnet } from "./recipes/dotnet.ts";
import { provisionGo } from "./recipes/go.ts";
import { provisionLean } from "./recipes/lean.ts";
import { provisionPython } from "./recipes/python.ts";
import { provisionRust } from "./recipes/rust.ts";
import { provisionToolbelt } from "./recipes/toolbelt.ts";
import { Zig } from "./recipes/zig.ts";
import { NotProvisioned, Workshop } from "./workshop.ts";

/** What provisioning leaves: every runtime, and the toolbelt, built with them. */
const ProvisionRecord = Schema.Struct({
  payloads: Schema.Record(Schema.Literals(RUNTIME_IDS), Provisioned),
  toolbelt: Schema.String,
});
export type ProvisionRecord = typeof ProvisionRecord.Type;

const recordFile = Effect.gen(function* () {
  const path = yield* Path.Path;
  const { work } = yield* Workshop;
  return path.join(work, "provision.json");
});

const step = <A, E, R>(name: string, make: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const began = yield* Clock.currentTimeMillis;
    const made = yield* make;
    const took = Duration.millis((yield* Clock.currentTimeMillis) - began);
    yield* Console.log(
      `provisioned ${name} in ${Duration.toSeconds(took).toFixed(1)}s`,
    );
    return made;
  }).pipe(
    Effect.withSpan(`provision ${name}`, {
      attributes: { [ATTRIBUTE.provisionStep]: name },
    }),
  );

/**
 * Makes every toolchain that is not made already, side by side: they share the directory of downloads,
 * where no two have the same archive, and zig, which is unpacked once. The toolbelt is built with
 * them, after them.
 */
export const provision = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const { work } = yield* Workshop;
  const machine = yield* answerOf(["uname", "-sm"]);
  if (machine !== "Linux x86_64") {
    yield* new NotProvisioned({
      reason: `bayma's toolchains are made on the platform they are for, Linux x86_64, and not on ${machine}`,
    });
  }
  yield* fs.makeDirectory(work, { recursive: true });
  const { clang, ...runtimes } = yield* Effect.all(
    {
      bun: step("bun", provisionBun),
      python: step("python", provisionPython),
      "dotnet-script": step("dotnet-script", provisionDotnet),
      rust: step("rust", provisionRust),
      clang: step("clang", provisionClang),
      lean: step("lean", provisionLean),
      go: step("go", provisionGo),
    },
    { concurrency: "unbounded" },
  );
  const payloads = { ...runtimes, ...clang };
  const record: ProvisionRecord = {
    payloads,
    toolbelt: yield* step("toolbelt", provisionToolbelt(payloads)),
  };
  yield* fs.writeFileString(
    yield* recordFile,
    `${JSON.stringify(record, null, 2)}\n`,
  );
  return record;
}).pipe(Effect.provide(Zig.layer));

/** What provisioning left. */
export const provisionRecord = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const file = yield* recordFile;
  if (!(yield* fs.exists(file))) {
    return yield* new NotProvisioned({
      reason: "no toolchain is provisioned; run `bun run provision` first",
    });
  }
  return yield* Effect.flatMap(
    fs.readFileString(file),
    Schema.decodeEffect(Schema.fromJsonString(ProvisionRecord)),
  );
});
