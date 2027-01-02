/** Texts cut to what a model is given at once, counted in tokens of about four bytes each. */
const BYTES_PER_TOKEN = 4;

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { ignoreBOM: true });

const tokensOf = (bytes: number): number => Math.ceil(bytes / BYTES_PER_TOKEN);

/** About how many tokens `text` is. */
export const tokenCount = (text: string): number =>
  tokensOf(encoder.encode(text).length);

export const bytesOfTokens = (tokens: number): number =>
  tokens * BYTES_PER_TOKEN;

export const byteLength = (text: string): number => encoder.encode(text).length;

/** Whether a character begins at `index`, or the text ends there. */
const isBoundary = (bytes: Uint8Array, index: number): boolean =>
  ((bytes[index] ?? 0) & 0b1100_0000) !== 0b1000_0000;

/**
 * `text` in at most `most` of its own bytes, half of them its first and half its last, no character
 * cut: what stands between them says how much is not there.
 */
export const truncated = (text: string, most: number): string => {
  const bytes = encoder.encode(text);
  if (bytes.length <= most) {
    return text;
  }
  const first = Math.floor(most / 2);
  let head = first;
  while (!isBoundary(bytes, head)) {
    head -= 1;
  }
  let tail = bytes.length - (most - first);
  while (!isBoundary(bytes, tail)) {
    tail += 1;
  }
  return [
    decoder.decode(bytes.subarray(0, head)),
    `…${tokensOf(tail - head)} tokens truncated…`,
    decoder.decode(bytes.subarray(tail)),
  ].join("");
};

/**
 * How many of `total` bytes each of several texts has, of these lengths: each that is no longer than
 * an even share is whole, the shortest first, and the others share what is left by their lengths.
 */
export const shares = (
  lengths: ReadonlyArray<number>,
  total: number,
): ReadonlyArray<number> => {
  const given = lengths.map(() => 0);
  let left = total;
  let waiting = lengths
    .flatMap((length, index) => (length > 0 ? [{ index, length }] : []))
    .toSorted((one, other) => one.length - other.length);
  for (const { index, length } of waiting) {
    if (length > left / waiting.length) {
      break;
    }
    given[index] = length;
    left -= length;
    waiting = waiting.slice(1);
  }
  const together = waiting.reduce((sum, { length }) => sum + length, 0);
  const exact = waiting.map(({ index, length }) => {
    const bytes = (length * left) / together;
    return { index, whole: Math.floor(bytes), part: bytes % 1 };
  });
  let over = left - exact.reduce((sum, { whole }) => sum + whole, 0);
  for (const { index, whole } of exact.toSorted(
    (one, other) => other.part - one.part || one.index - other.index,
  )) {
    given[index] = whole + (over > 0 ? 1 : 0);
    over -= 1;
  }
  return given;
};
