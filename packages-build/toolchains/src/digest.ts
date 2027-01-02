/** What a text or a file is known by. */
import { Effect, FileSystem, Stream } from "effect";

export const digestOf = (text: string): string =>
  Bun.CryptoHasher.hash("sha256", text, "hex");

/** The digest of `file`, read a piece at a time. */
export const digestOfFile = Effect.fnUntraced(function* (file: string) {
  const fs = yield* FileSystem.FileSystem;
  const hasher = new Bun.CryptoHasher("sha256");
  yield* Stream.runForEach(fs.stream(file), (chunk) =>
    Effect.sync(() => hasher.update(chunk)),
  );
  return hasher.digest("hex");
});
