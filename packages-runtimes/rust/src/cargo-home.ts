/**
 * Where Cargo keeps what Rust's cells depend on. The payload carries a seed of it, of the support
 * crate's dependencies and every crate the toolbelt's lockfile names, so that cells compile, and the
 * toolbelt resolves, with no network.
 */
import { Effect, FileSystem, Option, Path, type PlatformError } from "effect";

/** The file that names the seed it last was given, written last, and so proof of a whole one. */
export const CARGO_SEED_ID = "bayma-seed-id";

/** Copies each file that `from` holds and `to` lacks, whole, for a Cargo that runs to read none in part. */
const merge = (
  from: string,
  to: string,
): Effect.Effect<
  void,
  PlatformError.PlatformError,
  FileSystem.FileSystem | Path.Path
> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const paths = yield* Path.Path;
    for (const name of yield* fs.readDirectory(from)) {
      const source = paths.join(from, name);
      const destination = paths.join(to, name);
      if ((yield* fs.stat(source)).type === "Directory") {
        yield* fs.makeDirectory(destination, { recursive: true });
        yield* merge(source, destination);
      } else if (!(yield* fs.exists(destination))) {
        const whole = `${destination}.${crypto.randomUUID()}`;
        yield* fs.copyFile(source, whole);
        yield* fs.rename(whole, destination);
      }
    }
  });

/** The seed that `directory` is, or was last given, if it says. */
const seedOf = Effect.fnUntraced(function* (directory: string) {
  const fs = yield* FileSystem.FileSystem;
  const paths = yield* Path.Path;
  return yield* Effect.option(
    Effect.map(
      fs.readFileString(paths.join(directory, CARGO_SEED_ID)),
      (text) => text.trim(),
    ),
  );
});

/**
 * Gives the Cargo home `home` the seed `seed`: a new one all of it, and one that was given another
 * what this adds, every crate its cells have fetched since staying.
 */
export const seedCargoHome = Effect.fnUntraced(function* (
  home: string,
  seed: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const paths = yield* Path.Path;
  if (yield* fs.exists(home)) {
    const [given, here] = [yield* seedOf(seed), yield* seedOf(home)];
    if (Option.isSome(given) && !Option.contains(here, given.value)) {
      yield* merge(seed, home);
      yield* fs.copyFile(
        paths.join(seed, CARGO_SEED_ID),
        paths.join(home, CARGO_SEED_ID),
      );
    }
    return;
  }
  const parent = paths.dirname(home);
  yield* fs.makeDirectory(parent, { recursive: true });
  yield* Effect.scoped(
    Effect.gen(function* () {
      const staged = yield* fs.makeTempDirectoryScoped({
        directory: parent,
        prefix: `${paths.basename(home)}.`,
      });
      const whole = paths.join(staged, "home");
      yield* fs.copy(seed, whole);
      yield* fs.rename(whole, home).pipe(
        // Another server may have made it first.
        Effect.catch((error) =>
          Effect.flatMap(fs.exists(home), (there) =>
            there ? Effect.void : Effect.fail(error),
          ),
        ),
      );
    }),
  );
});
