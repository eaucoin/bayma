/** The files an exec is given to its runtime in, and what the runtime writes of it beside them. */
import { failureMessage } from "@bayma/core/failure";
import { Operator } from "@bayma/core/operator";
import { removeTree } from "@bayma/persistence";
import { Config, Context, Effect, FileSystem, Path } from "effect";

// A process of the exec's may be writing there still as they are removed.
const RETRIES = 10;

/** The files of one exec, in a directory of its own, for as long as it runs. */
export interface ExecFiles {
  readonly directory: string;
  /** Where the file `name` of it is, whether or not it is written. */
  readonly at: (name: string) => string;
}

const digestOf = (text: string): string =>
  Bun.CryptoHasher.hash("sha256", text, "hex").slice(0, 24);

/** The directory of every exec's files of the server that keeps its histories' files in `bundles`. */
const everyExecs = Effect.fnUntraced(function* (bundles: string) {
  const paths = yield* Path.Path;
  const temporary = yield* Config.NonEmptyString("TMPDIR").pipe(
    Config.withDefault("/tmp"),
  );
  return paths.join(temporary, "bayma-execs", digestOf(paths.resolve(bundles)));
});

/**
 * Makes the files of execs of the server that keeps its histories' files in `bundles`, once those
 * that the server before left are removed, as far as they can be.
 */
export const execFiles = Effect.fnUntraced(function* (bundles: string) {
  const fs = yield* FileSystem.FileSystem;
  const paths = yield* Path.Path;
  const { tell } = yield* Operator;
  // No more than these: an exec's files end with the exec's scope, and not with this one.
  const services = Context.pick(
    FileSystem.FileSystem,
    Path.Path,
  )(yield* Effect.context<FileSystem.FileSystem | Path.Path>());
  const all = yield* everyExecs(bundles);
  yield* removeTree(all, { retries: RETRIES }).pipe(
    Effect.catch((error) =>
      tell(
        `bayma: could not remove the execs' file workspaces the server before left: ${failureMessage(error)}`,
      ),
    ),
  );
  return (sessionId: string, execId: string) =>
    Effect.acquireRelease(
      Effect.gen(function* () {
        const directory = paths.join(all, digestOf(`${sessionId}:${execId}`));
        yield* removeTree(directory, { retries: RETRIES });
        yield* fs.makeDirectory(directory, { recursive: true });
        return {
          directory,
          at: (name) => paths.join(directory, name),
        } satisfies ExecFiles;
      }),
      ({ directory }) =>
        Effect.ignore(removeTree(directory, { retries: RETRIES })),
    ).pipe(Effect.provideContext(services));
});
