/** Python, in a session run by bayma's own harness, which the payload's Python runs. */
import {
  asset,
  execute,
  type Language,
  probing,
  PROMPT,
  PROMPT_LINE,
} from "@bayma/languages";
import { JSON_CODEC, LEFT_OUT, MESSAGE_BYTES } from "@bayma/model";
import { Payload } from "@bayma/payload";
import { Effect, FileSystem, Option } from "effect";

import harness from "../session/harness.py" with { type: "text" };

const CODEC = {
  codecId: "python-pickle-protocol5-v1",
  codecVersion: 1,
  payloadKind: "binary-sidecar",
} as const;

/** What the harness has with its server, as Python, which reads what JSON this is as JSON does. */
const BRIDGE = `MAX_MESSAGE_BYTES = ${MESSAGE_BYTES}
LEFT_OUT = ${JSON.stringify(LEFT_OUT)}
CHECKPOINT_CODEC = ${JSON.stringify(CODEC)}
`;

export const python: Language = {
  runtimeId: "python",
  displayName: "Python",
  heading: "Python",
  description:
    "Preserves Python globals and imports. Imports, packages available from the session working directory, and top-level await in async code are available. Checkpointed recovery preserves explicit bayma_write_checkpoint(...) state using Bayma's pickle codec. bayma_display_image(image) shows the model a PNG, JPEG, GIF, or WebP image, from a path, bytes, or an object that renders as one, such as a PIL image or a matplotlib figure.",
  checkpointCodecs: [JSON_CODEC, CODEC],
  keepsOfEachCell: Option.none(),
  probe: "40 + 2",
  profile: {
    command: Effect.fnUntraced(function* () {
      const { value } = yield* (yield* Payload).supplied("python");
      return {
        file: yield* value("BAYMA_PYTHON_BIN"),
        args: [
          "-u",
          yield* asset("python", "python-harness.py", `${BRIDGE}${harness}`),
        ],
        env: { PYTHONNOUSERSITE: "1", PYTHONUNBUFFERED: "1" },
      };
    }),
    prompt: PROMPT_LINE,
    interrupt: "sigint",
    interruptProbe: probing,
    snapshots: true,
  },
  prompts: [PROMPT],
  submit: Effect.fnUntraced(function* (running, files, prefix) {
    const fs = yield* FileSystem.FileSystem;
    const source = files.at("submission.py");
    yield* fs.writeFileString(source, `${running.code}\n`);
    const submission = {
      event_prefix: prefix,
      code: running.code,
      source_path: source,
      durability_mode: running.durabilityMode,
      checkpoint: Option.match(running.checkpoint, {
        onNone: () => null,
        onSome: ({ manifest, payload }) => ({
          codec_id: manifest.codecId,
          payload_kind: manifest.payloadKind,
          inline_json:
            manifest.payloadKind === "json-inline"
              ? manifest.inlineJson
              : undefined,
          payload_path: Option.getOrUndefined(payload),
          sha256: manifest.sha256,
          codec_version: manifest.codecVersion,
          compatibility: manifest.compatibility,
        }),
      }),
      checkpoint_output_path: files.at("checkpoint.pkl"),
      checkpoint_reuse: running.checkpointReuse,
    };
    return yield* execute(files, submission);
  }),
};
