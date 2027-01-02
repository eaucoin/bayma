/** A session of the server tried: what its execs are asked, and what each came to. */
import { Effect, Schema } from "effect";

import { type Server, ServerFailed } from "./server.ts";

/** The longest the server waits for an exec at once. */
const LONGEST_MS = 300_000;

const Snapshot = Schema.Struct({
  exec_id: Schema.String,
  status: Schema.String,
  done: Schema.Boolean,
  next_seq: Schema.Number,
  truncated: Schema.Boolean,
  stdout_text: Schema.String,
  stderr_text: Schema.String,
  result_text: Schema.String,
  error_text: Schema.String,
  images: Schema.Array(
    Schema.Struct({ mime_type: Schema.String, uri: Schema.String }),
  ),
  notice: Schema.optionalKey(Schema.String),
});
type Snapshot = typeof Snapshot.Type;

const Answered = Schema.Struct({ structuredContent: Snapshot });
const Refused = Schema.Struct({
  isError: Schema.Literal(true),
  content: Schema.NonEmptyArray(Schema.Struct({ text: Schema.String })),
});
const Created = Schema.Struct({
  structuredContent: Schema.Struct({
    session: Schema.Struct({ session_id: Schema.String }),
  }),
});
const Contents = Schema.Struct({
  contents: Schema.NonEmptyArray(
    Schema.Struct({
      text: Schema.optionalKey(Schema.String),
      blob: Schema.optionalKey(Schema.String),
    }),
  ),
});

/** What an exec came to, what it has none of left out. */
export interface Came {
  /** How it ended, or `refused` where the server did not take it. */
  readonly status: string;
  readonly result?: string;
  readonly stdout?: string;
  readonly stderr?: string;
  readonly error?: string;
  /** How the session had come back before it ran, where it is told. */
  readonly notice?: string;
  /** Where each image it showed is read. */
  readonly images?: ReadonlyArray<string>;
  /** Whether what it said was too long to be told in full. */
  readonly cut?: true;
}

const joined = (parts: ReadonlyArray<Snapshot>): Came => {
  const text = (key: "stdout_text" | "stderr_text" | "result_text") =>
    parts.map((part) => part[key]).join("");
  const last = parts.at(-1);
  const result = text("result_text");
  const stdout = text("stdout_text");
  const stderr = text("stderr_text");
  const error = parts.map(({ error_text }) => error_text).join("");
  const notice = parts.find((part) => part.notice !== undefined)?.notice;
  const images = parts.flatMap((part) => part.images.map(({ uri }) => uri));
  return {
    status: last?.status ?? "never ran",
    ...(result !== "" && { result }),
    ...(stdout !== "" && { stdout }),
    ...(stderr !== "" && { stderr }),
    ...(error !== "" && { error }),
    ...(notice !== undefined && { notice }),
    ...(images.length > 0 && { images }),
    ...(parts.some(({ truncated }) => truncated) && { cut: true as const }),
  };
};

/** An exec that runs, or waits to. */
export interface Exec {
  readonly id: string;
  /** Waits for its end. */
  readonly ends: Effect.Effect<Came, ServerFailed>;
}

export interface Session {
  readonly id: string;
  /** Runs `code` to its end. */
  readonly run: (code: string) => Effect.Effect<Came, ServerFailed>;
  /** Submits `code`, which has run for `millis` and goes on. */
  readonly start: (
    code: string,
    millis?: number,
  ) => Effect.Effect<Exec, ServerFailed>;
  readonly interrupt: Effect.Effect<void, ServerFailed>;
  readonly close: Effect.Effect<void, ServerFailed>;
}

const unexpected = (doing: string) => (error: Schema.SchemaError) =>
  new ServerFailed({ doing, said: error.message });

/** Calls a tool of `server`, which fails where the tool does. */
export const call = Effect.fn("call")(function* (
  server: Server,
  name: string,
  args: { readonly [key: string]: Schema.Json },
) {
  const answered = yield* server.ask("tools/call", { name, arguments: args });
  if (Schema.is(Refused)(answered)) {
    return yield* new ServerFailed({
      doing: name,
      said: answered.content[0].text,
    });
  }
  return answered;
});

/** What `uri` holds: its text, or its bytes in base64. */
export const read = Effect.fn("read")(function* (server: Server, uri: string) {
  const answered = yield* server.ask("resources/read", { uri });
  const { contents } = yield* Schema.decodeUnknownEffect(Contents)(
    answered,
  ).pipe(
    Effect.mapError(
      () => new ServerFailed({ doing: uri, said: JSON.stringify(answered) }),
    ),
  );
  return contents[0].text ?? contents[0].blob ?? "";
});

/** The session `id` of `server`, which this client controls. */
export const sessionOf = (server: Server, id: string): Session => {
  const asked = Effect.fnUntraced(function* (
    name: "exec" | "wait",
    args: { readonly [key: string]: Schema.Json },
  ) {
    const answered = yield* call(server, name, { session_id: id, ...args });
    const { structuredContent } = yield* Schema.decodeUnknownEffect(Answered)(
      answered,
    ).pipe(Effect.mapError(unexpected(name)));
    return structuredContent;
  });
  const settled = Effect.fnUntraced(function* (first: Snapshot) {
    const parts = [first];
    let last = first;
    while (!last.done) {
      last = yield* asked("wait", {
        exec_id: last.exec_id,
        from_seq: last.next_seq,
        yield_time_ms: LONGEST_MS,
      });
      parts.push(last);
    }
    return joined(parts);
  });
  return {
    id,
    run: (code) =>
      Effect.flatMap(
        asked("exec", { code, yield_time_ms: LONGEST_MS }),
        settled,
      ).pipe(
        Effect.catchTag("ServerFailed", (error) =>
          error.doing === "exec"
            ? Effect.succeed({ status: "refused", error: error.said })
            : Effect.fail(error),
        ),
      ),
    start: (code, millis = 0) =>
      Effect.map(asked("exec", { code, yield_time_ms: millis }), (first) => ({
        id: first.exec_id,
        ends: settled(first),
      })),
    interrupt: Effect.asVoid(
      call(server, "session.interrupt", { session_id: id }),
    ),
    close: Effect.asVoid(call(server, "session.close", { session_id: id })),
  };
};

/** Creates a session of `runtime` in `cwd`. */
export const createSession = Effect.fn("createSession")(function* (
  server: Server,
  runtime: string,
  cwd: string,
) {
  const created = yield* call(server, "session.create", {
    runtime,
    title: runtime,
    cwd,
  });
  const { structuredContent } = yield* Schema.decodeUnknownEffect(Created)(
    created,
  ).pipe(Effect.mapError(unexpected("session.create")));
  return sessionOf(server, structuredContent.session.session_id);
});

/** What `came` reads as, on a line. */
export const told = ({
  status,
  result,
  stdout,
  stderr,
  error,
  notice,
  images,
  cut,
}: Came): string =>
  [
    status,
    ...(result === undefined ? [] : [result]),
    ...(stdout === undefined ? [] : [`stdout ${JSON.stringify(stdout)}`]),
    ...(stderr === undefined ? [] : [`stderr ${JSON.stringify(stderr)}`]),
    ...(error === undefined ? [] : [`because ${JSON.stringify(error)}`]),
    ...(images === undefined ? [] : [`${images.length} images`]),
    ...(cut === undefined ? [] : ["cut"]),
    ...(notice === undefined ? [] : [`told ${JSON.stringify(notice)}`]),
  ].join("; ");
