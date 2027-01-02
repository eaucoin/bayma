/** What each session ran, and what it said: a file for each session, and its images beside it. */
import { ExecHistory } from "@bayma/model";
import {
  Context,
  Effect,
  FileSystem,
  Layer,
  Option,
  Path,
  type PlatformError,
  Schema,
} from "effect";

import { StateDirectory } from "./directory.ts";
import { asText, readIfThere, reading, replaceFile } from "./files.ts";

const SCHEMA_VERSION = 1;

/** A session's history, as its file holds it. */
export const HistoryFile = Schema.Struct({
  /** Those from before it was said say none. */
  schemaVersion: Schema.Literal(SCHEMA_VERSION).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(SCHEMA_VERSION)),
  ),
  history: ExecHistory,
});

/**
 * `execs` as a history holds them: without why a snapshot could not be restored, which the exec's
 * result told, as the versions of bayma from before notices said it read no history that holds it,
 * and one may take this one's place again.
 */
const asWritten = (execs: ExecHistory): ExecHistory =>
  execs.map((exec) => {
    if (exec.notice?.unrestorable === undefined) {
      return exec;
    }
    const { unrestorable: _told, ...notice } = exec.notice;
    return { ...exec, notice };
  });

export class Histories extends Context.Service<
  Histories,
  {
    /** What `sessionId` ran: nothing, where it has no history. */
    readonly read: (
      sessionId: string,
    ) => Effect.Effect<
      ExecHistory,
      PlatformError.PlatformError | Schema.SchemaError
    >;
    readonly write: (
      sessionId: string,
      execs: ExecHistory,
    ) => Effect.Effect<void, PlatformError.PlatformError>;
    /** Keeps the bytes of the image that the message `messageId` shows. */
    readonly writeImage: (
      sessionId: string,
      messageId: string,
      bytes: Uint8Array,
    ) => Effect.Effect<void, PlatformError.PlatformError>;
    readonly readImage: (
      sessionId: string,
      messageId: string,
    ) => Effect.Effect<Uint8Array, PlatformError.PlatformError>;
    readonly remove: (
      sessionId: string,
    ) => Effect.Effect<void, PlatformError.PlatformError>;
    /** Where each session's images are, in a directory of its own. */
    readonly images: string;
    /** Where what each exec runs is written, for its runtime to read. */
    readonly bundles: string;
  }
>()("@bayma/persistence/Histories") {}

export const layer = Layer.effect(
  Histories,
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { directory } = yield* StateDirectory;
    const histories = path.join(directory, "histories");
    const bundles = path.join(directory, "execs");
    const images = path.join(directory, "images");
    yield* fs.makeDirectory(histories, { recursive: true });
    yield* fs.makeDirectory(bundles, { recursive: true });
    const fileOf = (sessionId: string) =>
      path.join(histories, `${sessionId}.json`);

    return Histories.of({
      images,
      bundles,
      read: (sessionId) =>
        readIfThere(fileOf(sessionId)).pipe(
          Effect.flatMap(
            Option.match({
              onNone: () => Effect.succeed([]),
              onSome: (text) =>
                Effect.map(
                  reading(HistoryFile)(text),
                  ({ history }): ExecHistory => history,
                ),
            }),
          ),
          Effect.provideService(FileSystem.FileSystem, fs),
        ),
      write: (sessionId, execs) =>
        replaceFile(
          fileOf(sessionId),
          asText({ schemaVersion: SCHEMA_VERSION, history: asWritten(execs) }),
        ).pipe(Effect.provideService(FileSystem.FileSystem, fs)),
      writeImage: (sessionId, messageId, bytes) =>
        fs
          .makeDirectory(path.join(images, sessionId), { recursive: true })
          .pipe(
            Effect.andThen(
              replaceFile(path.join(images, sessionId, messageId), bytes),
            ),
            Effect.provideService(FileSystem.FileSystem, fs),
          ),
      readImage: (sessionId, messageId) =>
        fs.readFile(path.join(images, sessionId, messageId)),
      remove: (sessionId) =>
        Effect.andThen(
          fs.remove(fileOf(sessionId), { force: true }),
          fs.remove(path.join(images, sessionId), {
            recursive: true,
            force: true,
          }),
        ),
    });
  }),
);
