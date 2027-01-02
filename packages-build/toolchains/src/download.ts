/** A pinned archive, had from where it is pinned to, and proven before anything reads it. */
import { ATTRIBUTE, downloaded } from "@bayma/development";
import { failureMessage } from "@bayma/core/failure";
import {
  Duration,
  Effect,
  FileSystem,
  Path,
  Ref,
  Schema,
  Stream,
} from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";

import { digestOfFile } from "./digest.ts";
import { type PinnedArchive } from "./pins.ts";
import { Workshop } from "./workshop.ts";

/** The most a download may be whose pin does not say its size. */
const MOST_BYTES = 512 * 1024 * 1024;
/** How often a download is tried before what the network did fails it. */
const TRIES = 3;

/** What came is not what was pinned, which asking again does not help. */
export class PinMismatch extends Schema.TaggedError<PinMismatch>()(
  "PinMismatch",
  { reason: Schema.String },
) {
  override get message(): string {
    return this.reason;
  }
}

export class NotDownloaded extends Schema.TaggedError<NotDownloaded>()(
  "NotDownloaded",
  { label: Schema.String, url: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `${this.label} was not downloaded from ${this.url} in ${TRIES} tries: ${failureMessage(this.cause)}`;
  }
}

const isPinMismatch = Schema.is(PinMismatch);

const received = Effect.fnUntraced(function* (
  { url, bytes = MOST_BYTES }: PinnedArchive,
  file: string,
  label: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const response = yield* Effect.flatMap(
    HttpClient.get(url),
    HttpClientResponse.filterStatusOk,
  );
  const sum = yield* Ref.make(0);
  yield* response.stream.pipe(
    Stream.tap((chunk) =>
      Effect.flatMap(
        Ref.updateAndGet(sum, (before) => before + chunk.byteLength),
        (now) =>
          now <= bytes
            ? Effect.void
            : new PinMismatch({ reason: `${label} exceeds ${bytes} bytes` }),
      ),
    ),
    Stream.run(fs.sink(file)),
  );
});

/**
 * Where `archive` is in the work directory, downloaded there unless it was. A download that the
 * network broke off is tried again; one that is not what was pinned is not.
 */
export const download = (archive: PinnedArchive, label: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { work } = yield* Workshop;
    const downloads = path.join(work, "downloads");
    yield* fs.makeDirectory(downloads, { recursive: true });
    const file = path.join(downloads, archive.sha256);
    const isHad =
      (yield* fs.exists(file)) &&
      (yield* digestOfFile(file)) === archive.sha256;
    yield* Effect.annotateCurrentSpan({ [ATTRIBUTE.downloadCached]: isHad });
    if (isHad) {
      return { file, isHad };
    }
    const staged = `${file}.part`;
    yield* received(archive, staged, label).pipe(
      Effect.retry({
        times: TRIES - 1,
        while: (error) => !isPinMismatch(error),
      }),
      Effect.mapError((cause) =>
        isPinMismatch(cause)
          ? cause
          : new NotDownloaded({ label, url: archive.url, cause }),
      ),
    );
    const digest = yield* digestOfFile(staged);
    if (digest !== archive.sha256) {
      yield* fs.remove(staged);
      return yield* new PinMismatch({
        reason: `${label} is ${digest}, and was pinned as ${archive.sha256}`,
      });
    }
    yield* fs.rename(staged, file);
    return { file, isHad };
  }).pipe(
    Effect.timed,
    Effect.tap(([took, { file, isHad }]) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { size } = yield* fs.stat(file);
        yield* downloaded(label, {
          bytes: Number(size),
          took: Duration.toSeconds(took),
          cached: isHad,
        });
      }),
    ),
    Effect.map(([, { file }]) => file),
    Effect.withSpan(`download ${label}`, {
      attributes: {
        [ATTRIBUTE.downloadLabel]: label,
        [ATTRIBUTE.urlFull]: archive.url,
      },
    }),
  );
