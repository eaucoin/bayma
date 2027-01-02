/** Shared libraries for C and C++ sessions to load, as a project or a Linux distribution ships them. */
import { Config, Effect, Path, Schema } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

/** What a test that builds libraries needs: the LLVM release the runtime's host is built with. */
export const BUILT = {
  millis: 300_000,
  needs: "BAYMA_CLANG_BUILD_DIR",
  where: Bun.env["BAYMA_PAYLOAD_DIR"] !== undefined,
} as const;

class NotBuilt extends Schema.TaggedError<NotBuilt>()("NotBuilt", {
  name: Schema.String,
  said: Schema.String,
}) {}

const TRIPLE = "x86_64-unknown-linux-gnu";

/**
 * Builds `lib/<name>` in `project` of `source`, with the headers of its include/. It names what it
 * `needs` of lib/ without a path to it, as a library kept in a project does.
 */
export const library = Effect.fn("library")(function* (
  project: string,
  name: string,
  source: string,
  {
    stdlib = "libc++",
    needs = [],
  }: {
    readonly stdlib?: "libc++" | "libstdc++";
    readonly needs?: ReadonlyArray<string>;
  } = {},
) {
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const build = yield* Config.String("BAYMA_CLANG_BUILD_DIR");
  const clang = path.join(yield* Config.String("BAYMA_PAYLOAD_DIR"), "clang");
  const standard =
    stdlib === "libc++"
      ? [
          "-nostdinc++",
          "-isystem",
          path.join(clang, "include", TRIPLE, "c++", "v1"),
          "-isystem",
          path.join(clang, "include", "c++", "v1"),
          path.join(clang, "lib", TRIPLE, "libc++.so.1"),
          path.join(clang, "lib", TRIPLE, "libc++abi.so.1"),
        ]
      : // The system's, which sessions run with.
        ["-stdlib=libstdc++", "/lib/x86_64-linux-gnu/libstdc++.so.6"];
  const said = yield* spawner.string(
    ChildProcess.make(
      path.join(build, "llvm", "bin", "clang++"),
      [
        `--sysroot=${path.join(build, "sysroot", "build")}`,
        "-std=c++17",
        "-fPIC",
        "-shared",
        "-O1",
        "-Iinclude",
        "-xc++",
        source,
        "-xnone",
        "-nostdlib++",
        ...standard,
        "-Llib",
        ...needs.map((needed) => `-l:${needed}`),
        `-Wl,-soname,${name}`,
        "-o",
        `lib/${name}`,
      ],
      { cwd: project, stdin: "ignore" },
    ),
    { includeStderr: true },
  );
  return yield* said === ""
    ? Effect.void
    : Effect.fail(new NotBuilt({ name, said }));
});
