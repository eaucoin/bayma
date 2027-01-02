/** The toolbelt's Python environment, which names where its interpreter is. */
import { Effect, FileSystem, Path } from "effect";

/** The toolbelt's directory, in the payload, and where it is installed. */
export const TOOLBELT_DIR = "toolbelt";

const CONFIG = [".venv", "pyvenv.cfg"] as const;
const BIN = [".venv", "bin"] as const;

/** Has the environment of `toolbelt` say that its interpreter is `interpreter`. */
const setHome = Effect.fnUntraced(function* (
  toolbelt: string,
  interpreter: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = path.join(toolbelt, ...CONFIG);
  const text = yield* fs.readFileString(config);
  yield* fs.writeFileString(
    config,
    text.replace(/^home\s*=.*$/mu, () => `home = ${path.dirname(interpreter)}`),
  );
});

/** The interpreter the environment of `toolbelt` links to, were the toolbelt the payload's at `root`. */
const interpreterOf = Effect.fnUntraced(function* (
  toolbelt: string,
  root: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const link = yield* fs.readLink(path.join(toolbelt, ...BIN, "python"));
  return path.resolve(path.join(root, TOOLBELT_DIR, ...BIN), link);
});

const hasEnvironment = Effect.fnUntraced(function* (toolbelt: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return yield* fs.exists(path.join(toolbelt, ...CONFIG));
});

/**
 * Binds the toolbelt's Python environment to where its payload lives. The environment's interpreter
 * link is relative, but Python finds that interpreter's platform libraries through the `home` its
 * `pyvenv.cfg` names by absolute path, so a payload carries the path it was built at until it is
 * bound. `files` holds the payload now; `root` is where it will run from, when it is staged
 * elsewhere first.
 */
export const bindToolbelt = Effect.fnUntraced(function* (
  files: string,
  root: string = files,
) {
  const path = yield* Path.Path;
  const toolbelt = path.join(files, TOOLBELT_DIR);
  if (yield* hasEnvironment(toolbelt)) {
    yield* setHome(toolbelt, yield* interpreterOf(toolbelt, root));
  }
});

/**
 * Points `copy`, a copy of the toolbelt of the payload at `root`, at that payload's interpreter: its
 * environment's link, relative to the payload, and the `home` it names become absolute paths into it.
 */
export const relocateToolbelt = Effect.fnUntraced(function* (
  copy: string,
  root: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (yield* hasEnvironment(copy)) {
    const interpreter = yield* interpreterOf(copy, root);
    const link = path.join(copy, ...BIN, "python");
    yield* fs.remove(link);
    yield* fs.symlink(interpreter, link);
    yield* setHome(copy, interpreter);
  }
});
