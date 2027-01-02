/** What a runtime says of an exec, told from all else that it prints. */
import { Envelope, MESSAGE_BYTES } from "@bayma/model";
import { type Prepared } from "@bayma/sessions";
import { Option, Schema } from "effect";

// JSON may say one byte in six characters, as \uXXXX: this much holds the longest message a runtime may
// say, said so, and what is around it. What else is printed with no end of line means nothing here, and
// is not kept.
const LONGEST_LINE = MESSAGE_BYTES * 6 + 4096;

// eslint-disable-next-line no-control-regex -- what a terminal is told begins with a control character
const TERMINAL = /\u001b\[[0-9;?]*[ -/]*[@-~]/gu;

/** The text of `printed` alone, its lines ended by line feeds. */
const plain = (printed: string): string =>
  printed.replace(TERMINAL, "").replaceAll("\r", "\n");

/** What an exec's envelopes begin with: of a nonce, for no code to say one by mistake. */
export const eventPrefix = (): string =>
  `__BAYMA_EVENT_${crypto.randomUUID().replaceAll("-", "")}__`;

const read = Schema.decodeUnknownOption(Schema.fromJsonString(Envelope), {
  onExcessProperty: "error",
});

/** What the line `line` says, if anything: a terminal's echo may hold part of what would. */
const saidIn = (line: string, prefix: string): Option.Option<Envelope> => {
  const at = line.indexOf(prefix);
  return at === -1
    ? Option.none()
    : read(line.slice(at + prefix.length).trim());
};

/**
 * Hears what a runtime prints while it runs an exec whose envelopes begin with `prefix`. The exec is
 * over once it was said to be and the runtime prompts again, with one of `prompts`.
 */
export const hearing = (
  prefix: string,
  prompts: ReadonlyArray<string>,
): Prepared["hear"] => {
  const prompt = new Set(prompts.map((each) => each.trim()));
  let unended = "";
  let saidDone = false;
  let prompted = false;
  return (text) => {
    const lines = (unended + plain(text)).split("\n");
    unended = (lines.pop() ?? "").slice(-LONGEST_LINE);
    const envelopes: Array<Envelope> = [];
    for (const line of lines) {
      const said = saidIn(line, prefix);
      if (Option.isSome(said) && said.value.kind === "done") {
        saidDone = true;
      } else if (Option.isSome(said)) {
        envelopes.push(said.value);
      } else {
        prompted ||= saidDone && prompt.has(line.trim());
      }
    }
    return {
      done: prompted || (saidDone && prompt.has(unended.trim())),
      envelopes,
    };
  };
};
