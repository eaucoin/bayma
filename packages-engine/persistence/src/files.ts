/** How the files of the state directory are written, and read. */
import {
  Effect,
  FileSystem,
  type Option,
  type PlatformError,
  Schema,
} from "effect";

/**
 * Writes `content` to `file` whole, or not at all: a reader finds what it held before, or all of
 * this.
 */
export const replaceFile = Effect.fnUntraced(function* (
  file: string,
  content: Uint8Array | string,
) {
  const fs = yield* FileSystem.FileSystem;
  const written = `${file}.tmp`;
  yield* typeof content === "string"
    ? fs.writeFileString(written, content)
    : fs.writeFile(written, content);
  yield* fs.rename(written, file);
});

/** What `file` holds, where there is one. */
export const readIfThere = (
  file: string,
): Effect.Effect<
  Option.Option<string>,
  PlatformError.PlatformError,
  FileSystem.FileSystem
> =>
  Effect.flatMap(FileSystem.FileSystem, (fs) =>
    Effect.asSome(fs.readFileString(file)).pipe(
      Effect.catchReason("PlatformError", "NotFound", () => Effect.succeedNone),
    ),
  );

/** Reads what a file holds as `schema`, which says every field it may have. */
export const reading = <S extends Schema.ConstraintDecoder<unknown>>(
  schema: S,
) =>
  Schema.decodeUnknownEffect(Schema.fromJsonString(schema), {
    onExcessProperty: "error",
  });

/** `value` as the files hold it, for a person to read too. */
export const asText = (value: Schema.Json): string =>
  `${JSON.stringify(value, null, 2)}\n`;
