/** What an exec has said so far, as a model is given it: bounded, by channel. */
import {
  type Exec,
  type ExecMessage,
  ImageMimeType,
  ExecStatus,
  isPending,
  PersistedId,
  RuntimeId,
} from "@bayma/model";
import { SessionFailed, type Sessions } from "@bayma/sessions";
import { Clock, Effect, Schema } from "effect";

import { told } from "./notices.ts";
import {
  byteLength,
  bytesOfTokens,
  shares,
  tokenCount,
  truncated,
} from "./truncation.ts";
import { imageUri } from "./uris.ts";

/** How often an exec waited for is looked at. */
const LOOK_MILLIS = 25;
const DEFAULT_YIELD_MILLIS = 10_000;

const Sequence = Schema.Int.check(
  Schema.isGreaterThan(0),
  Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER),
);

export const ExecSnapshot = Schema.Struct({
  session_id: PersistedId,
  exec_id: PersistedId,
  runtime: RuntimeId,
  status: ExecStatus,
  done: Schema.Boolean,
  wall_time_seconds: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
  from_seq: Sequence,
  next_seq: Sequence,
  changed: Schema.Boolean,
  truncated: Schema.Boolean,
  original_token_count: Schema.optionalKey(
    Schema.Int.check(
      Schema.isGreaterThan(0),
      Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER),
    ),
  ),
  stdout_text: Schema.String,
  stderr_text: Schema.String,
  result_text: Schema.String,
  error_text: Schema.String,
  /** The images the exec showed, whose content follows the snapshot's text. */
  images: Schema.Array(
    Schema.Struct({
      seq: Sequence,
      mime_type: ImageMimeType,
      uri: Schema.String,
    }),
  ),
  /** How the session came back before the exec ran, which its text opens with. */
  notice: Schema.optionalKey(Schema.String),
});
export type ExecSnapshot = typeof ExecSnapshot.Type;

/** What is asked of an exec: from which of its messages on, by when, and how much. */
export interface Asking {
  readonly fromSeq?: number | undefined;
  readonly yieldMillis?: number | undefined;
  readonly tokens: number;
}

const CHANNELS = ["stdout", "stderr", "result", "error"] as const;

/** What a model reads: each text's lines, one after another's. */
const lined = (texts: ReadonlyArray<string>): string =>
  texts
    .flatMap((text) => {
      const lines = text.split("\n");
      return lines.length > 1 && lines.at(-1) === ""
        ? lines.slice(0, -1)
        : lines;
    })
    .join("\n");

/** What `channel` was told in `messages`: what a program printed as it came, each result on a line. */
const textOf = (
  messages: ReadonlyArray<ExecMessage>,
  channel: (typeof CHANNELS)[number],
): string => {
  const printed = channel === "stdout" || channel === "stderr";
  let text = "";
  for (const message of messages) {
    if (message.kind === channel) {
      const apart =
        printed ||
        text === "" ||
        text.endsWith("\n") ||
        message.text.startsWith("\n");
      text += apart ? message.text : `\n${message.text}`;
    }
  }
  return text.replaceAll(/\r\n?/gu, "\n");
};

const channelsOf = (
  messages: ReadonlyArray<ExecMessage>,
  tokens: number,
): Pick<
  ExecSnapshot,
  | "error_text"
  | "original_token_count"
  | "result_text"
  | "stderr_text"
  | "stdout_text"
  | "truncated"
> => {
  const whole = CHANNELS.map((channel) => textOf(messages, channel));
  const lengths = whole.map(byteLength);
  const most = bytesOfTokens(tokens);
  const isCut = lengths.reduce((sum, length) => sum + length, 0) > most;
  const budgets = isCut ? shares(lengths, most) : lengths;
  const [stdout = "", stderr = "", result = "", error = ""] = whole.map(
    (text, index) => truncated(text, budgets[index] ?? 0),
  );
  return {
    truncated: isCut,
    ...(isCut && {
      original_token_count: tokenCount(
        lined(whole.filter((text) => text !== "")),
      ),
    }),
    stdout_text: stdout,
    stderr_text: stderr,
    result_text: result,
    error_text: error,
  };
};

/** A snapshot, as a model reads it. */
export const textOfSnapshot = ({
  notice,
  stdout_text,
  stderr_text,
  result_text,
  error_text,
}: ExecSnapshot): string => {
  const said = lined(
    [stdout_text, stderr_text, result_text, error_text].filter(
      (text) => text !== "",
    ),
  );
  return [notice, said === "" ? undefined : said]
    .flatMap((each) => (each === undefined ? [] : [each]))
    .join("\n");
};

/** `exec`, once it has ended, or `millis` have passed. */
const endedWithin = <E>(exec: Effect.Effect<Exec, E>, millis: number) =>
  Effect.gen(function* () {
    const until = (yield* Clock.currentTimeMillis) + millis;
    let now = yield* exec;
    let left = millis;
    while (isPending(now) && left > 0) {
      yield* Effect.sleep(Math.min(LOOK_MILLIS, left));
      now = yield* exec;
      left = until - (yield* Clock.currentTimeMillis);
    }
    return now;
  });

/** What `execId` has said, waited for as `asking` says. */
export const snapshotOf = Effect.fnUntraced(function* (
  sessions: Sessions["Service"],
  sessionId: string,
  execId: string,
  { fromSeq = 1, yieldMillis = DEFAULT_YIELD_MILLIS, tokens }: Asking,
) {
  const from = yield* Clock.currentTimeMillis;
  const { status, notice, messages } = yield* endedWithin(
    sessions.exec(sessionId, execId),
    yieldMillis,
  );
  const { runtimeId } = yield* sessions.detail(sessionId);
  if (runtimeId === undefined) {
    return yield* new SessionFailed({
      sessionId,
      reason: `session ${sessionId} has no runtime`,
    });
  }
  const since = messages.filter(({ seq }) => seq >= fromSeq);
  const channels = channelsOf(since, tokens);
  const snapshot: ExecSnapshot = {
    session_id: sessionId,
    exec_id: execId,
    runtime: runtimeId,
    status,
    done: !isPending({ status }),
    wall_time_seconds:
      Math.max(0, (yield* Clock.currentTimeMillis) - from) / 1000,
    from_seq: fromSeq,
    next_seq: (since.at(-1)?.seq ?? fromSeq - 1) + 1,
    changed: since.length > 0,
    ...channels,
    images: since.flatMap((message) =>
      message.kind === "image"
        ? [
            {
              seq: message.seq,
              mime_type: message.image.mimeType,
              uri: imageUri(sessionId, execId, message.seq),
            },
          ]
        : [],
    ),
    ...(notice !== undefined && { notice: told(notice) }),
  };
  return snapshot;
});
