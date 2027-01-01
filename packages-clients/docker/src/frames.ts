/**
 * What a container without a terminal writes, out of the frames Docker sends it in: a header of 8
 * bytes, the stream at byte 0 (1 for stdout, 2 for stderr) and the size, big-endian, at byte 4,
 * then what was written.
 */
import { Bytes } from "effect";

/** What was written, and to which stream. */
export interface Frame {
  readonly stream: "stdout" | "stderr";
  readonly data: Uint8Array;
}

const HEADER = 8;

/**
 * The frames that end in `chunk`, which comes after `pending`, and what is left of one that does
 * not yet.
 */
export const framesOf = (
  pending: Uint8Array,
  chunk: Uint8Array,
): readonly [pending: Uint8Array, frames: ReadonlyArray<Frame>] => {
  const bytes = pending.length === 0 ? chunk : Bytes.concat([pending, chunk]);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const frames: Array<Frame> = [];
  let from = 0;
  while (from + HEADER <= bytes.length) {
    const start = from + HEADER;
    const end = start + view.getUint32(from + 4);
    if (end > bytes.length) {
      break;
    }
    frames.push({
      stream: bytes[from] === 2 ? "stderr" : "stdout",
      data: bytes.subarray(start, end),
    });
    from = end;
  }
  return [bytes.subarray(from), frames];
};
