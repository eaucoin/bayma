/** What a runtime's output says of it: that it is at its prompt, and that it answered a probe. */

// eslint-disable-next-line no-control-regex -- terminal control is made of control characters
const CONTROL = /\u001B\[[\d;?]*[ -/]*[@-~]/gu;

/** How much of what was read is looked at again with what comes next, as a prompt may come in parts. */
const TAIL_CHARACTERS = 1024;

/** `text` without what only a terminal reads. */
export const plain = (text: string): string => text.replace(CONTROL, "");

const promptsIn = (text: string, prompt: RegExp): number =>
  [...plain(text).matchAll(prompt)].length;

/** What has been read of a runtime's output. */
export interface Screen {
  readonly tail: string;
  /** How many times it has prompted. */
  readonly prompts: number;
}

export const BLANK: Screen = { tail: "", prompts: 0 };

/** `screen` once `text` has come, of a runtime whose prompt `prompt`, a global expression, matches. */
export const read = (
  { tail, prompts }: Screen,
  text: string,
  prompt: RegExp,
): Screen => {
  const window = tail + text;
  return {
    tail: window.slice(-TAIL_CHARACTERS),
    prompts:
      prompts +
      Math.max(0, promptsIn(window, prompt) - promptsIn(tail, prompt)),
  };
};

/** What has been heard of a probe's answer. */
export interface Hearing {
  readonly expected: string;
  readonly tail: string;
  /** It has printed what was expected of it. */
  readonly acknowledged: boolean;
  /** And then prompted. */
  readonly answered: boolean;
}

/** A probe that is to be answered with `expected`. */
export const listening = (expected: string): Hearing => ({
  expected,
  tail: "",
  acknowledged: false,
  answered: false,
});

/** `hearing` once `text` has come. */
export const hear = (
  hearing: Hearing,
  text: string,
  prompt: RegExp,
): Hearing => {
  const window = hearing.tail + text;
  if (hearing.acknowledged) {
    return {
      ...hearing,
      tail: window.slice(-TAIL_CHARACTERS),
      answered: promptsIn(window, prompt) > 0,
    };
  }
  const at = window.indexOf(hearing.expected);
  if (at !== -1) {
    return hear(
      { ...hearing, tail: "", acknowledged: true },
      window.slice(at + hearing.expected.length),
      prompt,
    );
  }
  // Of what does not hold it, only what it may begin in is kept.
  const overlap = hearing.expected.length - 1;
  return { ...hearing, tail: overlap === 0 ? "" : window.slice(-overlap) };
};
