/** Bun, whose own REPL runs a session: each cell is loaded into it, in a program that says what comes of it. */
import { type Language } from "@bayma/languages";
import { JSON_CODEC, LEFT_OUT, MESSAGE_BYTES } from "@bayma/model";
import { Payload } from "@bayma/payload";
import { Effect, FileSystem, Option } from "effect";

// eslint-disable-next-line import/default -- it is the program's text that is imported
import cell from "../session/cell.js" with { type: "text" };

const CODEC = {
  codecId: "bun-jsc-structured-clone-v1",
  codecVersion: 1,
  payloadKind: "binary-sidecar",
} as const;

/** How much of a value is shown. */
export const INSPECTION = {
  maxDepth: 6,
  maxEntries: 100,
  maxStringCharacters: 16_384,
  maxVisitedNodes: 1000,
  maxRenderedBytes: MESSAGE_BYTES,
} as const;

/** A line that runs `code`, and then prints `nonce` in base64. */
const printing = (code: string, nonce: string) => ({
  input: `${code}process.stdout.write(Buffer.from(${JSON.stringify(nonce)}).toString("base64") + "\\n"); void 0\n`,
  expectedOutput: new TextEncoder().encode(nonce).toBase64(),
});

export const bun: Language = {
  runtimeId: "bun",
  displayName: "Bun",
  heading: "Bun",
  description:
    "Runs JavaScript or TypeScript in Bun. Bun.*, top-level await, fetch, imports, and packages available from the session working directory are available. Checkpointed recovery preserves explicit $checkpoint state using Bayma's structured-clone codec. $displayImage(image) shows the model a PNG, JPEG, GIF, or WebP image, from a path, a file URL, or bytes.",
  checkpointCodecs: [JSON_CODEC, CODEC],
  keepsOfEachCell: Option.none(),
  probe: "40 + 2",
  profile: {
    command: Effect.fnUntraced(function* () {
      const { value } = yield* (yield* Payload).supplied("bun");
      return { file: yield* value("BAYMA_BUN_BIN"), args: ["repl"], env: {} };
    }),
    // `> ` and `❯ `, the latter escaped: the build keeps the program's source Latin-1, and leaves
    // every regular expression's as it is written.
    prompt: /(?:^|[\r\n])(?:> |\u276f )/gu,
    interrupt: "write_ctrl_c",
    interruptProbe: (nonce) => printing("", nonce),
    // A full collection takes about a quarter off what a save of the sandbox holds of a session that
    // worked, for some 75 ms.
    garbageProbe: (nonce) => printing("Bun.gc(true); ", nonce),
    // Bun's editor can take the end of a line before it is done with the rest of it: held back, a
    // whole .load does not wait there for whatever is written next.
    lineSubmitDelay: "10 millis",
    snapshots: true,
  },
  prompts: [">", "❯", "..."],
  submit: Effect.fnUntraced(function* (running, files, prefix) {
    const fs = yield* FileSystem.FileSystem;
    const { checkpoint } = running;
    const given = {
      eventPrefix: prefix,
      durabilityMode: running.durabilityMode,
      manifest: Option.getOrNull(
        Option.map(checkpoint, ({ manifest }) => manifest),
      ),
      payloadPath: Option.getOrNull(
        Option.flatMap(checkpoint, ({ payload }) => payload),
      ),
      outputPath: files.at("checkpoint.bin"),
      checkpointReuse: running.checkpointReuse,
      codec: CODEC,
      directory: files.directory,
      inspection: INSPECTION,
      leftOut: LEFT_OUT,
      code: running.code,
    };
    const file = files.at("x.ts");
    yield* fs.writeFileString(
      file,
      `const __baymaGiven = ${JSON.stringify(given)};\n${cell}`,
    );
    return `.load ${file}\n`;
  }),
};
