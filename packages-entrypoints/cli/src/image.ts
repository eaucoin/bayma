/**
 * The image the command runs: its release's, pinned by digest, or, for bayma's own tests and CI,
 * the one BAYMA_IMAGE names, such as the bayma:<version> that `bun run image` builds. An image
 * BAYMA_IMAGE names is never pulled, nor removed by uninstall.
 */
import { Docker } from "@bayma/docker";
import { Effect, Option, Schema, Stdio, Stream } from "effect";

import { Invocation } from "./invocation.ts";
import { pullingSaid } from "./pulling.ts";
import { IMAGE_DIGEST, IMAGE_REPOSITORY, VERSION } from "./release.ts";
import { write } from "./say.ts";

const OVERRIDE = "BAYMA_IMAGE";

/** An image, and whether it is the release's. */
export interface Image {
  readonly reference: string;
  readonly pinned: boolean;
}

/** This is no release, and was told no image to run. */
export class NoImage extends Schema.TaggedError<NoImage>()("NoImage", {}) {
  override get message(): string {
    return `this bayma ${VERSION} is a development build, with no image pinned: set ${OVERRIDE} to an image such as bayma:${VERSION}, which bun run image builds`;
  }
}

/** Docker does not have the image. */
export class MissingImage extends Schema.TaggedError<MissingImage>()(
  "MissingImage",
  { reference: Schema.String, pinned: Schema.Boolean },
) {
  override get message(): string {
    return this.pinned
      ? `bayma's image ${this.reference} is not here: run npx bayma-repl@${VERSION} init`
      : `${OVERRIDE} names ${this.reference}, which Docker does not have`;
  }
}

/** The image BAYMA_IMAGE names, where it names one. */
export const override = Effect.map(Invocation, ({ env }) =>
  Option.filter(
    Option.fromUndefinedOr(env[OVERRIDE]),
    (reference) => reference !== "",
  ),
);

/** The image to run. */
export const image = Effect.flatMap(
  override,
  Option.match({
    onSome: (reference) => Effect.succeed<Image>({ reference, pinned: false }),
    onNone: () =>
      IMAGE_DIGEST === ""
        ? new NoImage()
        : Effect.succeed<Image>({
            reference: `${IMAGE_REPOSITORY}@${IMAGE_DIGEST}`,
            pinned: true,
          }),
  }),
);

/** Pulls the release's image unless Docker has it, saying how it goes on stderr: which it was. */
export const ensureImage = Effect.fn("ensureImage")(function* (wanted: Image) {
  const docker = yield* Docker;
  if (Option.isSome(yield* docker.inspectImage(wanted.reference))) {
    return "present";
  }
  if (!wanted.pinned) {
    return yield* new MissingImage(wanted);
  }
  const { stderrIsTerminal } = yield* Stdio.Stdio;
  yield* docker.pull(IMAGE_REPOSITORY, IMAGE_DIGEST).pipe(
    pullingSaid(yield* stderrIsTerminal),
    Stream.runForEach((said) => write("stderr", said)),
  );
  return "pulled";
});
