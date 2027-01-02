/** Text kept within a bound, its middle left out. */

const LEFT_OUT = new TextEncoder().encode("…Bayma truncated runtime message…");

const isContinuation = (byte: number | undefined): boolean =>
  byte !== undefined && (byte & 0xc0) === 0x80;

/** The last place at or before `target` where a character of `bytes` begins. */
const startBefore = (bytes: Uint8Array, target: number): number => {
  let at = target;
  while (at > 0 && isContinuation(bytes[at])) {
    at -= 1;
  }
  return at;
};

/** The first place at or after `target` where a character of `bytes` begins. */
const startAfter = (bytes: Uint8Array, target: number): number => {
  let at = target;
  while (isContinuation(bytes[at])) {
    at += 1;
  }
  return at;
};

const decode = (part: Uint8Array): string => new TextDecoder().decode(part);

/** `text` in at most `most` bytes of UTF-8: what it begins and ends with, where it is longer. */
export const bounded = (text: string, most: number): string => {
  const bytes = new TextEncoder().encode(text);
  if (bytes.length <= most) {
    return text;
  }
  const kept = most - LEFT_OUT.length;
  if (kept <= 0) {
    return decode(LEFT_OUT.subarray(0, startBefore(LEFT_OUT, most)));
  }
  const before = Math.floor(kept / 2);
  return (
    decode(bytes.subarray(0, startBefore(bytes, before))) +
    decode(LEFT_OUT) +
    decode(bytes.subarray(startAfter(bytes, bytes.length - (kept - before))))
  );
};
