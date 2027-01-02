/** Where toolchains are made, what they are made with, and how what is made is known again. */
import {
  ATTRIBUTE,
  provisionLookedUp,
  runToSuccess,
  type RunOptions,
  type Words,
} from "@bayma/development";
import {
  Config,
  Context,
  Effect,
  FileSystem,
  Option,
  Path,
  Schema,
} from "effect";

export class Workshop extends Context.Service<
  Workshop,
  {
    /** This repository, whose sources the toolchains are built with. */
    readonly repository: string;
    /** Where they are built, and left. */
    readonly work: string;
  }
>()("@bayma/toolchains/Workshop") {}

/** A toolchain is not what it is to be. */
export class NotProvisioned extends Schema.TaggedError<NotProvisioned>()(
  "NotProvisioned",
  { reason: Schema.String },
) {
  override get message(): string {
    return this.reason;
  }
}

/** What a directory was made of, in the file it has once it was made whole. */
export const MARKER = ".provisioned";

/** Whether `directory` was made whole, of what `identity` names. */
export const isProvisioned = Effect.fnUntraced(function* (
  directory: string,
  identity: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { work } = yield* Workshop;
  const made = yield* Effect.option(
    fs.readFileString(path.join(directory, MARKER)),
  );
  const isMade = Option.exists(made, (of) => of.trim() === identity);
  yield* provisionLookedUp(path.relative(work, directory), isMade);
  return isMade;
});

/**
 * `directory`, made by `make` of what `identity` names unless it already was: from nothing, and
 * marked only once it is whole.
 */
export const provisioned = <E, R>(
  directory: string,
  identity: string,
  make: Effect.Effect<unknown, E, R>,
) =>
  Effect.gen(function* () {
    if (yield* isProvisioned(directory, identity)) {
      return;
    }
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    yield* fs.remove(directory, { recursive: true, force: true });
    yield* fs.makeDirectory(directory, { recursive: true });
    yield* make;
    yield* fs.writeFileString(path.join(directory, MARKER), `${identity}\n`);
  }).pipe(
    Effect.withSpan("provisioned", {
      attributes: { [ATTRIBUTE.provisionDirectory]: directory },
    }),
  );

/** PATH, with `directories` before what it has. */
export const pathWith = (...directories: ReadonlyArray<string>) =>
  Effect.map(Config.String("PATH").pipe(Config.withDefault("")), (path) =>
    [...directories, path].join(":"),
  );

/** Unpacks `archive`, whatever it is compressed with, into `directory`, as `options` ask tar. */
export const unpack = (
  archive: string,
  directory: string,
  ...options: ReadonlyArray<string>
) =>
  runToSuccess([
    "tar",
    "--extract",
    `--file=${archive}`,
    `--directory=${directory}`,
    ...options,
  ]);

/** Has tar read what zstd compressed with a larger window than it reads unasked. */
export const ZSTD = "--use-compress-program=zstd --long=31";

/** The files under `root`, in order. */
export const filesIn = Effect.fnUntraced(function* (root: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const names = (yield* fs.readDirectory(root, { recursive: true })).toSorted();
  return yield* Effect.filter(
    names.map((name) => path.join(root, name)),
    // A link is a file here, whatever it leads to.
    (file) =>
      Effect.flatMap(Effect.option(fs.readLink(file)), (link) =>
        Option.isSome(link)
          ? Effect.succeed(true)
          : Effect.map(fs.stat(file), ({ type }) => type === "File"),
      ),
  );
});

/**
 * Copies the tree `from` into `to`, which may hold something already: links as they are, and files
 * `linked` where they may be one with the original's, being large and never written again.
 */
export const copyTree = Effect.fnUntraced(function* (
  from: string,
  to: string,
  { linked = false }: { readonly linked?: boolean } = {},
) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs.makeDirectory(to, { recursive: true });
  yield* runToSuccess([
    "cp",
    "--archive",
    ...(linked ? ["--link"] : []),
    `${from}/.`,
    to,
  ]);
});

/** Writes `lines` to `file`, as a program. */
export const writeProgram = Effect.fnUntraced(function* (
  file: string,
  lines: ReadonlyArray<string>,
) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs.writeFileString(file, [...lines, ""].join("\n"));
  yield* fs.chmod(file, 0o755);
});

/** Fails unless what `command` answers begins with `expected`. */
export const reports = Effect.fnUntraced(function* (
  command: Words,
  expected: string,
  options: RunOptions = {},
) {
  const { out } = yield* runToSuccess(command, options);
  // Followed by something else or nothing: 1.2 is no 1.20.
  if (!new RegExp(`^${RegExp.escape(expected)}(?![\\w.])`, "u").test(out)) {
    yield* new NotProvisioned({
      reason: `${command.join(" ")} reports ${out.trim()}, not ${expected}`,
    });
  }
});
