/** The zig that compiles or links what must keep to the glibc floor, unpacked once for all it does. */
import { Context, Effect, type FileSystem, Layer, Path } from "effect";
import { type HttpClient } from "effect/http";
import { type ChildProcessSpawner } from "effect/process";

import { download } from "../download.ts";
import { ZIG } from "../pins.ts";
import { provisioned, reports, unpack, Workshop } from "../workshop.ts";

const unpacked = Effect.gen(function* () {
  const path = yield* Path.Path;
  const { work } = yield* Workshop;
  const directory = path.join(work, "zig");
  yield* provisioned(
    directory,
    ZIG.sha256,
    Effect.gen(function* () {
      yield* unpack(
        yield* download(ZIG, "zig"),
        directory,
        "--strip-components=1",
      );
      yield* reports([path.join(directory, "zig"), "version"], ZIG.version);
    }),
  );
  return directory;
});

/** What making a toolchain asks of the machine. */
type Machine =
  | ChildProcessSpawner.ChildProcessSpawner
  | FileSystem.FileSystem
  | HttpClient.HttpClient
  | Path.Path
  | Workshop;

export class Zig extends Context.Service<
  Zig,
  {
    /** Where it is, unpacked there for the first that asks. */
    readonly directory: typeof unpacked;
  }
>()("@bayma/toolchains/Zig") {
  static readonly layer: Layer.Layer<Zig, never, Machine> = Layer.effect(
    Zig,
    Effect.map(Effect.cached(unpacked), (directory) => ({ directory })),
  );
}
