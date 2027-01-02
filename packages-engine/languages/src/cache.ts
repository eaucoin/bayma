/** What bayma keeps on a machine to start runtimes sooner, which may be deleted at any time. */
import { RuntimeFailed } from "@bayma/sessions";
import { Context, Effect, FileSystem, Option, Path } from "effect";

export class Cache extends Context.Service<
  Cache,
  { readonly directory: string }
>()("@bayma/languages/Cache") {}

/**
 * Has `file` hold `content`, where it does not, written whole: servers that start together may both
 * write it, and what runs may read it meanwhile.
 */
export const written = Effect.fnUntraced(function* (
  file: string,
  content: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const paths = yield* Path.Path;
  const held = yield* Effect.option(fs.readFileString(file));
  if (Option.contains(held, content)) {
    return;
  }
  yield* fs.makeDirectory(paths.dirname(file), { recursive: true });
  const whole = `${file}.${crypto.randomUUID()}.tmp`;
  yield* fs
    .writeFileString(whole, content)
    .pipe(
      Effect.andThen(fs.rename(whole, file)),
      Effect.ensuring(Effect.ignore(fs.remove(whole, { force: true }))),
    );
});

/**
 * The file `name` that holds `content`, kept of `owner`'s among the cached: named for what it holds,
 * so that each version of it has its own. One that holds something else is not written over, as what
 * runs may have it open, and is refused.
 */
export const asset = Effect.fnUntraced(function* (
  owner: string,
  name: string,
  content: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const paths = yield* Path.Path;
  const { directory } = yield* Cache;
  const digest = Bun.CryptoHasher.hash("sha256", content, "hex").slice(0, 24);
  const file = paths.join(directory, "assets", owner, `${digest}-${name}`);
  yield* (yield* fs.exists(file)) ? Effect.void : written(file, content);
  return (yield* fs.readFileString(file)) === content
    ? file
    : yield* new RuntimeFailed({
        reason: `runtime asset content does not match ${file}`,
      });
});
