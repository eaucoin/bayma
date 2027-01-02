/** What is kept of what an exec says, and shows. */
import { type Envelope, type Exec, type ImageMimeType } from "@bayma/model";
import { expect, live, slow } from "@bayma/testing";
import { Effect, FileSystem } from "effect";

import { MOST } from "../src/index.ts";
import {
  begun,
  makeWorld,
  opened,
  ran,
  refusal,
  serve,
  until,
} from "@bayma/sessions/testing";

const LATE = `Bayma stopped retaining runtime output after ${MOST.bytes} bytes or ${MOST.messages} messages.`;

const bytesOf = (text: string) => new TextEncoder().encode(text).length;

const stdout = (text: string): Envelope => ({ kind: "stdout", text });

/** What is kept of an exec that says `envelopes`. */
const keptOf = (...envelopes: ReadonlyArray<Envelope>) =>
  Effect.gen(function* () {
    const world = yield* makeWorld();
    const server = yield* serve(world);
    return yield* ran(server, world, yield* opened(server), ...envelopes);
  });

/** What is kept of an exec that shows images of `contents`, each in a file. */
const shownOf = (...contents: ReadonlyArray<Uint8Array>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped();
    return yield* keptOf(
      ...(yield* Effect.forEach(contents, (content, index) => {
        const payloadPath = `${directory}/${index}`;
        return Effect.as(fs.writeFile(payloadPath, content), {
          kind: "image",
          payloadPath,
        } as const);
      })),
    );
  });

const bytes = (text: string, length = text.length) => {
  const made = new Uint8Array(length);
  made.set(Uint8Array.from(text, (each) => each.codePointAt(0) ?? 0));
  return made;
};

live(
  "a message longer than is kept loses its middle, and no character is cut",
  Effect.gen(function* () {
    const most = MOST.messageBytes;
    const { messages } = yield* keptOf(
      stdout("a".repeat(most)),
      stdout("a".repeat(most) + "b".repeat(most)),
      ...["é", "a😀", "aé", "aaé"].map((each) => stdout(each.repeat(most))),
    );
    const [whole, cut, ...others] = messages.map(({ text }) => text);
    expect(whole).toBe("a".repeat(most));
    expect(cut).toMatch(/^a+…Bayma truncated runtime message…b+$/u);
    expect(others).toHaveLength(4);
    for (const text of others) {
      expect(bytesOf(text)).toBeWithin(most - 8, most + 1);
      expect(text).not.toContain("\uFFFD");
    }
  }),
);

live(
  "an exec's text is kept until it is too much, and then one error, so that one that fails does not read as one that did not",
  Effect.gen(function* () {
    const { status, messages } = yield* keptOf(
      ...Array.from({ length: 66 }, () =>
        stdout("x".repeat(MOST.messageBytes)),
      ),
      { kind: "error", text: "it failed" },
      { kind: "error", text: "again" },
      stdout("more"),
    );
    expect(status).toBe("error");
    const texts = messages.map(({ text }) => text);
    expect(texts.slice(-2)).toEqual([LATE, "it failed"]);
    expect(bytesOf(texts.slice(0, -2).join(""))).toBe(MOST.bytes);
  }),
);

slow(
  "an exec's messages are kept until they are too many",
  "as many are said",
  Effect.gen(function* () {
    const { status, messages } = yield* keptOf(
      ...Array.from({ length: MOST.messages + 5 }, () => stdout(".")),
    );
    expect(status).toBe("ok");
    expect(messages).toHaveLength(MOST.messages + 1);
    expect(messages.at(-1)?.text).toBe(LATE);
  }),
);

live(
  "an image's format is what its bytes say, and what is none is not shown",
  Effect.gen(function* () {
    const formats: ReadonlyArray<readonly [string, ImageMimeType]> = [
      ["\u0089PNG\r\n\u001A\n", "image/png"],
      ["\u00FF\u00D8\u00FF\u00E0JFIF", "image/jpeg"],
      ["GIF87a...", "image/gif"],
      ["GIF89a...", "image/gif"],
      ["RIFF....WEBPVP8 ", "image/webp"],
    ];
    const { messages } = yield* shownOf(
      ...formats.map(([text]) => bytes(text)),
      ...["RIFF....WAVEfmt ", "<svg/>", ""].map((text) => bytes(text)),
    );
    expect(
      messages.flatMap((each) =>
        each.kind === "image" ? [each.image.mimeType] : [],
      ),
    ).toEqual(formats.map(([, format]) => format));
    expect(messages.slice(formats.length).map(({ text }) => text)).toEqual(
      Array.from(
        { length: 3 },
        () =>
          "Bayma did not show an image: it is not a PNG, JPEG, GIF, or WebP image\n",
      ),
    );
  }),
);

const said = ({ messages }: Pick<Exec, "messages">) =>
  messages.map(({ kind, text }) => (kind === "image" ? kind : text));

live(
  "no image is shown that is larger than a client is well sent, or is with those before it, and each that is not says why",
  Effect.gen(function* () {
    const large = bytes("GIF89a", MOST.imageBytes);
    expect(
      said(yield* shownOf(bytes("GIF89a", MOST.imageBytes + 1), large)),
    ).toEqual([
      `Bayma did not show an image: an image holds at most ${MOST.imageBytes} bytes\n`,
      "image",
    ]);
  }),
);

slow(
  "an exec's images are no more than a client is well sent together, and one that is not shown says why",
  "much is written",
  Effect.gen(function* () {
    const large = bytes("GIF89a", MOST.imageBytes);
    expect(said(yield* shownOf(large, large, large))).toEqual([
      "image",
      "image",
      `Bayma did not show an image: an exec's images hold at most ${MOST.imagesBytes} bytes together\n`,
    ]);
  }),
);

live(
  "an exec shows only so many images, and one that is not shown says why",
  Effect.gen(function* () {
    const small = bytes("GIF89a");
    expect(
      said(
        yield* shownOf(...Array.from({ length: MOST.images + 1 }, () => small)),
      ).slice(-2),
    ).toEqual([
      "image",
      `Bayma did not show an image: an exec shows at most ${MOST.images} images\n`,
    ]);
  }),
);

live(
  "an image an exec shows is kept with the session, for as long as it is, and told of without its bytes",
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const world = yield* makeWorld();
    const server = yield* serve(world);
    const sessionId = yield* opened(server);
    const payloadPath = `${world.directory}/image`;
    const shown = bytes("GIF89a and more");
    yield* fs.writeFile(payloadPath, shown);
    const { execId, messages } = yield* ran(
      server,
      world,
      sessionId,
      { kind: "image", payloadPath },
      { kind: "image", payloadPath: `${payloadPath}-nowhere` },
    );
    const image = { mimeType: "image/gif", byteLength: shown.length } as const;
    expect(messages[0]).toMatchObject({ kind: "image", text: "", image });
    expect(messages[1]?.text).toContain("NotFound");
    yield* fs.remove(payloadPath);
    expect(yield* server.image(sessionId, execId, 1)).toEqual({
      ...image,
      bytes: shown,
    });
    expect(yield* refusal(server.image(sessionId, execId, 2))).toBe(
      `exec ${execId} has no image at seq 2`,
    );
    expect(
      world.told.flatMap(({ event }) =>
        event.type === "exec/image" ? [event] : [],
      ),
    ).toMatchObject([{ seq: 1, ...image }]);
    yield* server.close(sessionId, "actor_1");
    expect(yield* fs.readDirectory(`${world.directory}/images`)).toEqual([]);
  }),
);

live(
  "what a runtime prints is told in pieces of no more than 64 KiB, and only so many of the last events are kept",
  Effect.gen(function* () {
    const world = yield* makeWorld();
    const server = yield* serve(world);
    const sessionId = yield* opened(server);
    yield* begun(server, world, sessionId);
    world.told.length = 0;
    yield* world.language.prints(sessionId, new Uint8Array(150_000));
    yield* world.language.says(
      sessionId,
      ...Array.from({ length: 600 }, () => stdout(".")),
    );
    yield* until("all was told", () => world.told.length === 604);
    expect(
      world.told
        .slice(0, 3)
        .map(({ event }) =>
          event.type === "exec/ptyDelta"
            ? Uint8Array.fromBase64(event.dataBase64).length
            : 0,
        ),
    ).toEqual([65_536, 65_536, 18_928]);
    const events = yield* server.events(0, sessionId);
    expect(events).toHaveLength(512);
    expect(events.map(({ seq }) => seq)).toEqual(
      events.map((_, index) => (events[0]?.seq ?? 0) + index),
    );
  }),
);
