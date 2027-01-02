/** Sessions of the server as it ships, talked to cell after cell. */
import { type Came, home, type Home, told } from "@bayma/trial";
import { Effect, FileSystem, Path } from "effect";

/** Writes `files` into `place`, each under the name it has there. */
export const put = Effect.fn("put")(function* (
  place: Home,
  files: Readonly<Record<string, Uint8Array | string>>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* Effect.forEach(
    Object.entries(files),
    Effect.fnUntraced(function* ([name, holds]) {
      const file = path.join(place.directory, name);
      yield* fs.makeDirectory(path.dirname(file), { recursive: true });
      yield* typeof holds === "string"
        ? fs.writeFileString(file, holds)
        : fs.writeFile(file, holds);
    }),
    { discard: true },
  );
});

/** `text`, said in `place`, without what is one run's own. */
export const lasting = (place: Home, text: string): string =>
  text
    .replaceAll(place.directory, "<home>")
    .replaceAll(/\bsess_[0-9a-f]{32}/gu, "<session>")
    .replaceAll(/[^\s(]*\/bayma-execs\/[^\s(]*/gu, "<submission>")
    .replaceAll(/(?<=thread '<unnamed>' )\(\d+\)/gu, "(<id>)")
    .replaceAll(/(?<=@| at )0x[0-9a-f]+/gu, "<where>")
    .replaceAll(/\b\d+(?= MiB more)/gu, "<many>")
    // As the machine lets one be dumped.
    .replaceAll(" (core dumped)", "")
    .replaceAll(/\b\d{4}-\d\d-\d\dT[\d:.]+Z/gu, "<when>");

/** A failure as it is named and explained, without the calls that led to it. */
const reasonIn = (error: string): string => {
  const lines = error.trim().split("\n");
  return error.startsWith("Traceback")
    ? (lines.at(-1) ?? "")
    : lines.filter((line) => !/^ *at |^--- End of /u.test(line)).join("\n");
};

/** What each of `comes` was, a line each. */
export const transcript = (place: Home, comes: ReadonlyArray<Came>): string => {
  const lines = comes.map(({ error, ...came }) =>
    lasting(
      place,
      told({ ...came, ...(error !== undefined && { error: reasonIn(error) }) }),
    ),
  );
  return `\n${lines.join("\n")}\n`;
};

/** How a server is started, and what its home holds then. */
export interface Setting {
  readonly files?: Readonly<Record<string, Uint8Array | string>>;
  readonly args?: ReadonlyArray<string>;
  readonly env?: Readonly<Record<string, string>>;
}

/** What each of `cells` comes to in a session of `runtime`, one after another. */
export const talk = Effect.fn("talk")(function* (
  runtime: string,
  cells: ReadonlyArray<string>,
  { files = {}, ...serving }: Setting = {},
) {
  const place = yield* home;
  yield* put(place, files);
  const bayma = yield* place.serve(serving);
  const session = yield* bayma.create(runtime);
  return transcript(place, yield* Effect.forEach(cells, session.run));
});
