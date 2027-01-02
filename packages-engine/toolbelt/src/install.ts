/** Installing the toolbelt where the skills name it. */
import { failureMessage, systemMessage } from "@bayma/core/failure";
import { PAYLOAD_MANIFEST } from "@bayma/payload";
import { lockFile, removeTree } from "@bayma/persistence";
import { report } from "@bayma/telemetry";
import { Effect, FileSystem, Option, Path, Predicate, Schema } from "effect";

import { copyTree } from "./copying.ts";
import { relocateToolbelt, TOOLBELT_DIR } from "./environment.ts";

/** The file in an installed toolbelt naming the version it was copied from. */
export const TOOLBELT_VERSION_FILE = ".bayma-toolbelt-version";

/** The lock, beside the toolbelt, that a bayma holds while it installs the toolbelt there. */
export const TOOLBELT_INSTALL_LOCK = ".bayma-toolbelt-install.sqlite";

const LOCK_POLL = "1 second";
// How many files and directories an install copies between reports.
const PROGRESS_INTERVAL = 5000;

/** The toolbelt was not installed. */
export class ToolbeltNotInstalled extends Schema.TaggedError<ToolbeltNotInstalled>()(
  "ToolbeltNotInstalled",
  { reason: Schema.String },
) {
  override get message(): string {
    return this.reason;
  }
}

const tell = (line: string) => report(line, {}, "Info");

const versionFrom = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ version: Schema.NonEmptyString })),
);

const payloadVersion = Effect.fnUntraced(function* (payload: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const manifest = yield* fs.readFileString(
    path.join(payload, PAYLOAD_MANIFEST),
  );
  return yield* Option.match(versionFrom(manifest), {
    onNone: () =>
      new ToolbeltNotInstalled({
        reason: `${PAYLOAD_MANIFEST} names no version: ${payload}`,
      }),
    onSome: ({ version }) => Effect.succeed(version),
  });
});

/**
 * What installs left beside `target`, `toolbelt.XXXXXX`: the directories they assembled toolbelts
 * in, and the toolbelts they moved aside, `toolbelt.XXXXXX.replaced`.
 */
const leftBeside = Effect.fnUntraced(function* (target: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const parent = path.dirname(target);
  const ours = `${path.basename(target)}.`;
  const names = yield* Effect.orElseSucceed(
    fs.readDirectory(parent),
    (): ReadonlyArray<string> => [],
  );
  return names.flatMap((name) =>
    name.startsWith(ours) &&
    /^[A-Za-z0-9]{6}(?:\.replaced)?$/u.test(name.slice(ours.length))
      ? [path.join(parent, name)]
      : [],
  );
});

/** Holds the lock installs at `target` are made under, once no other bayma holds it. */
const lockInstalls = Effect.fnUntraced(function* (target: string) {
  const path = yield* Path.Path;
  const lock = lockFile(path.join(path.dirname(target), TOOLBELT_INSTALL_LOCK));
  const waiting = tell(
    `bayma: waiting for another bayma to finish installing the toolbelt at ${target}`,
  );
  // Whoever holds it is a live bayma installing: it ends with the process that has it.
  yield* lock.pipe(
    Effect.catchTag("FileLocked", () =>
      Effect.andThen(
        waiting,
        Effect.retry(Effect.andThen(Effect.sleep(LOCK_POLL), lock), {
          while: Predicate.isTagged("FileLocked"),
        }),
      ),
    ),
  );
});

/**
 * Copies the toolbelt at `source`, of the payload at `payload` and of `version`, beside `target`, and
 * renames the copy into place. What it staged there is gone as it ends, however it ends.
 */
const stage = Effect.fnUntraced(function* (
  source: string,
  payload: string,
  version: string,
  target: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const discarding = (staged: string) =>
    Effect.catch(removeTree(staged), (error) =>
      tell(
        `bayma: could not remove ${staged}, which the toolbelt's install staged: ${systemMessage(error)}`,
      ),
    );
  const staging = yield* Effect.acquireRelease(
    fs.makeTempDirectory({
      directory: path.dirname(target),
      prefix: `${path.basename(target)}.`,
    }),
    (staged) =>
      Effect.andThen(discarding(staged), discarding(`${staged}.replaced`)),
  );
  yield* tell(`bayma: installing the ${version} toolbelt at ${target}`);
  let copied = 0;
  yield* copyTree(
    source,
    staging,
    Effect.suspend(() => {
      copied += 1;
      return copied % PROGRESS_INTERVAL === 0
        ? tell(
            `bayma: copied ${copied} of the toolbelt's files and directories`,
          )
        : Effect.void;
    }),
  );
  yield* relocateToolbelt(staging, payload);
  yield* fs.writeFileString(
    path.join(staging, TOOLBELT_VERSION_FILE),
    `${version}\n`,
  );
  // Whatever held the path before, an older toolbelt or the link an earlier install made, moves
  // aside first: a directory is not renamed over.
  if (yield* Effect.isSuccess(fs.lstat(target))) {
    yield* fs.rename(target, `${staging}.replaced`);
  }
  yield* fs.rename(staging, target);
});

/**
 * Installs the toolbelt of the payload at `payload` at `target` unless the toolbelt there is already
 * this version's: whether it did. The copy is assembled beside the path and renamed into place, so
 * a reader never sees half of it. Interrupted, it ends once what it assembled is removed.
 */
export const installToolbelt = (payload: string, target: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const source = path.join(payload, TOOLBELT_DIR);
    if (!(yield* fs.exists(source))) {
      return false;
    }
    const version = yield* payloadVersion(payload);
    const current = fs
      .readFileString(path.join(target, TOOLBELT_VERSION_FILE))
      .pipe(
        Effect.map((text) => text.trim() === version),
        Effect.orElseSucceed(() => false),
      );
    // A current toolbelt with nothing left beside it is only read, so data no one may write to,
    // such as some baked into an image, serves as is.
    if ((yield* current) && (yield* leftBeside(target)).length === 0) {
      return false;
    }

    yield* fs.makeDirectory(path.dirname(target), { recursive: true });
    yield* lockInstalls(target);
    return yield* Effect.gen(function* () {
      // Only a bayma holding the lock installs, so what is left beside the path was left by one
      // that died installing.
      for (const left of yield* leftBeside(target)) {
        yield* removeTree(left).pipe(
          Effect.matchEffect({
            onFailure: (error) =>
              tell(
                `bayma: could not remove ${left}, which an interrupted install left: ${systemMessage(error)}`,
              ),
            onSuccess: () =>
              tell(`bayma: removed ${left}, which an interrupted install left`),
          }),
        );
      }
      if (yield* current) {
        return false;
      }
      yield* Effect.scoped(stage(source, payload, version, target));
      yield* tell(`bayma: installed the ${version} toolbelt at ${target}`);
      return true;
    }).pipe(Effect.withSpan("bayma.toolbelt.install"));
  }).pipe(
    Effect.scoped,
    Effect.mapError(
      (error) =>
        new ToolbeltNotInstalled({
          reason: Predicate.isTagged(error, "PlatformError")
            ? systemMessage(error)
            : failureMessage(error),
        }),
    ),
  );
