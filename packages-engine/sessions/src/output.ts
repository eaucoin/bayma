/**
 * What an exec says as it runs, kept within bounds: its messages, the images they show, and what it
 * commits as its session's checkpoint.
 */
import { failureMessage } from "@bayma/core/failure";
import {
  type CheckpointCommit,
  type Envelope,
  type Exec,
  type ImageMimeType,
  JSON_CODEC,
  MESSAGE_BYTES,
  type RuntimeId,
  type Said,
  saying,
} from "@bayma/model";
import { Option, Result, Schema } from "effect";

import { bounded } from "./text.ts";

/** The most that is kept of an exec. */
export const MOST = {
  messageBytes: MESSAGE_BYTES,
  bytes: 4 * 1024 * 1024,
  messages: 4096,
  // An image's base64, as a client is sent it, stays within the 5 MB a model accepts of one, and an
  // exec's images within one reasonable reply.
  imageBytes: 3 * 1024 * 1024,
  images: 8,
  imagesBytes: 8 * 1024 * 1024,
} as const;

/** What an exec made of its session's checkpoint. */
export type Outcome =
  | { readonly is: "committed"; readonly commit: CheckpointCommit }
  | { readonly is: "preserved" | "unchanged" }
  /** It said so more than once, or what it committed is no JSON. */
  | { readonly is: "conflicting" | "unreadable" };

/** An exec that runs, and what of it has been kept. */
export interface Output {
  readonly exec: Exec;
  /** Whether it said that it failed. */
  readonly failed: boolean;
  readonly outcome: Option.Option<Outcome>;
  readonly bytes: number;
  readonly messages: number;
  readonly images: number;
  readonly imagesBytes: number;
  /** How much more is kept: all within the bounds, one error once they are met, or nothing. */
  readonly keeps: "all" | "error" | "nothing";
}

export const outputOf = (exec: Exec): Output => ({
  exec,
  failed: false,
  outcome: Option.none(),
  bytes: 0,
  messages: 0,
  images: 0,
  imagesBytes: 0,
  keeps: "all",
});

const say = (output: Output, said: Said, atMs: number): Output => ({
  ...output,
  exec: saying(output.exec, said, atMs)[0],
});

/** `output`, no more of it kept but one error, so that an exec that fails does not read as one that did not. */
const atBounds = (output: Output, atMs: number): Output =>
  output.bytes >= MOST.bytes || output.messages >= MOST.messages
    ? {
        ...say(
          output,
          {
            kind: "stderr",
            text: `Bayma stopped retaining runtime output after ${MOST.bytes} bytes or ${MOST.messages} messages.`,
          },
          atMs,
        ),
        keeps: "error",
      }
    : output;

type Text = Extract<Envelope, { readonly text: string }>;

const sayText = (
  output: Output,
  {
    kind,
    text,
  }: {
    readonly kind: Exclude<Text["kind"], "checkpoint">;
    readonly text: string;
  },
  atMs: number,
): Output => {
  if (output.keeps !== "all") {
    return kind === "error" && output.keeps === "error"
      ? {
          ...say(
            output,
            { kind, text: bounded(text, MOST.messageBytes) },
            atMs,
          ),
          keeps: "nothing",
        }
      : output;
  }
  const kept = bounded(
    text,
    Math.min(MOST.bytes - output.bytes, MOST.messageBytes),
  );
  return atBounds(
    {
      ...say(output, { kind, text: kept }, atMs),
      bytes: output.bytes + new TextEncoder().encode(kept).length,
      messages: output.messages + 1,
    },
    atMs,
  );
};

const parsed = Schema.decodeUnknownResult(
  Schema.fromJsonString(Schema.Unknown),
);

/** What `runtimeId` says it did with the session's checkpoint, in a line of its own. */
const settle = (
  output: Output,
  outcome: Outcome,
  runtimeId: RuntimeId,
  atMs: number,
): Output =>
  Option.isNone(output.outcome)
    ? { ...output, outcome: Option.some(outcome) }
    : {
        ...say(
          output,
          {
            kind: "error",
            text: `runtime ${runtimeId} emitted more than one checkpoint outcome for one exec`,
          },
          atMs,
        ),
        failed: true,
        outcome: Option.some({ is: "conflicting" }),
      };

const committing = (
  output: Output,
  text: string,
  runtimeId: RuntimeId,
  atMs: number,
): Output =>
  Result.match(parsed(text), {
    onSuccess: (inlineJson) =>
      settle(
        output,
        { is: "committed", commit: { runtimeId, ...JSON_CODEC, inlineJson } },
        runtimeId,
        atMs,
      ),
    onFailure: (error) => ({
      ...say(
        settle(output, { is: "unreadable" }, runtimeId, atMs),
        { kind: "error", text: failureMessage(error) },
        atMs,
      ),
      failed: true,
    }),
  });

/** `output`, once its runtime said `envelope`, which shows no image, at `atMs`. */
export const heard = (
  output: Output,
  envelope: Exclude<Envelope, { readonly kind: "image" }>,
  runtimeId: RuntimeId,
  atMs: number,
): Output => {
  if (envelope.kind === "done") {
    return output;
  }
  if (envelope.kind === "checkpoint") {
    return "text" in envelope
      ? committing(output, envelope.text, runtimeId, atMs)
      : settle(
          output,
          { is: "committed", commit: envelope.checkpoint },
          runtimeId,
          atMs,
        );
  }
  if (!("text" in envelope)) {
    return settle(
      output,
      {
        is:
          envelope.kind === "checkpoint-preserved" ? "preserved" : "unchanged",
      },
      runtimeId,
      atMs,
    );
  }
  return {
    ...sayText(output, envelope, atMs),
    failed: output.failed || envelope.kind === "error",
  };
};

const startsWith = (bytes: Uint8Array, at: number, text: string): boolean =>
  Array.from(text).every(
    (character, index) => bytes[at + index] === character.codePointAt(0),
  );

/** How each image format's files begin. */
const SIGNATURES: ReadonlyArray<
  readonly [ImageMimeType, (bytes: Uint8Array) => boolean]
> = [
  ["image/png", (bytes) => startsWith(bytes, 0, "\u0089PNG\r\n\u001A\n")],
  ["image/jpeg", (bytes) => startsWith(bytes, 0, "\u00FF\u00D8\u00FF")],
  [
    "image/gif",
    (bytes) => startsWith(bytes, 0, "GIF87a") || startsWith(bytes, 0, "GIF89a"),
  ],
  [
    "image/webp",
    (bytes) => startsWith(bytes, 0, "RIFF") && startsWith(bytes, 8, "WEBP"),
  ],
];

/** The format `bytes` are an image in, as they say, if it is one a model reads. */
export const imageFormat = (bytes: Uint8Array): Option.Option<ImageMimeType> =>
  Option.fromNullishOr(SIGNATURES.find(([, matches]) => matches(bytes))?.[0]);

/** Why no image of `size` bytes is shown after what `output` has shown, if none is. */
export const imageRefusal = (
  { images, imagesBytes }: Output,
  size: number,
): Option.Option<string> => {
  if (images >= MOST.images) {
    return Option.some(`an exec shows at most ${MOST.images} images`);
  }
  if (size > MOST.imageBytes) {
    return Option.some(`an image holds at most ${MOST.imageBytes} bytes`);
  }
  return imagesBytes + size > MOST.imagesBytes
    ? Option.some(
        `an exec's images hold at most ${MOST.imagesBytes} bytes together`,
      )
    : Option.none();
};

/** `output`, having shown an image of `byteLength` bytes. */
export const shown = (
  output: Output,
  mimeType: ImageMimeType,
  byteLength: number,
  atMs: number,
): Output => ({
  ...say(
    output,
    { kind: "image", text: "", image: { mimeType, byteLength } },
    atMs,
  ),
  images: output.images + 1,
  imagesBytes: output.imagesBytes + byteLength,
});

/** `output`, saying why an image was not shown. */
export const notShown = (
  output: Output,
  reason: string,
  atMs: number,
): Output =>
  sayText(
    output,
    { kind: "stderr", text: `Bayma did not show an image: ${reason}\n` },
    atMs,
  );
