/**
 * A conversation with what differs from one run to the next taken out: identifiers become the order
 * they first appeared in, and times, folders and the version become their names. A text of many
 * lines becomes its lines, so that a recording's own changes read as a diff.
 */
import { type Schema } from "effect";

type Json = Schema.Json;

/** What was asked, and what was answered. */
export interface Exchange {
  readonly step: string;
  readonly asked: Json;
  readonly answered: Json;
}

/** Texts that are this run's own, each with the name it is recorded under. */
export type Places = ReadonlyArray<readonly [text: string, name: string]>;

const IDENTIFIER = /\b(?<kind>sess|exec)_[0-9a-f]{32}/gu;
const TIME_KEY =
  /^(?:\w*AtMs|\w*_at_ms|idleSinceMs|durationMs|wall_time_seconds)$/u;
const TIME_IN_TEXT =
  /"(?<key>\w*AtMs|\w*_at_ms|idleSinceMs|durationMs|wall_time_seconds)": ?\d+(?:\.\d+)?/gu;
const INSTANT = /\b\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z/gu;
/** Other texts that are one run's own, in what runtimes say of an error. */
const CHANCE: ReadonlyArray<readonly [RegExp, string]> = [
  [/\/bayma-execs\/[0-9a-f]{24}\/[0-9a-f]{24}/gu, "/bayma-execs/<exec>"],
  [/(?<=\/assets\/[a-z-]+\/)[0-9a-f]{24}/gu, "<digest>"],
  // Where a language's own harness was as a cell failed, which is no cell's concern.
  [/(?<=-harness\.py\\*", line )\d+|(?<=-harness\.csx:line )\d+/gu, "<line>"],
  [/(?<=\(\[repl\]:)\d+:\d+(?=\))/gu, "<line>"],
  [/(?<=thread '[^']*' )\(\d+\)/gu, "(<thread>)"],
];
const KINDS: Readonly<Record<string, string>> = {
  sess: "session",
  exec: "exec",
};

/** Each identifier in `text`, named by its kind and its place among those of its kind. */
const namesOf = (text: string): ReadonlyMap<string, string> => {
  const names = new Map<string, string>();
  const counts = new Map<string, number>();
  for (const { 0: id, groups } of text.matchAll(IDENTIFIER)) {
    const kind = KINDS[groups?.["kind"] ?? ""] ?? "";
    if (!names.has(id)) {
      const count = (counts.get(kind) ?? 0) + 1;
      counts.set(kind, count);
      names.set(id, `<${kind} ${count}>`);
    }
  }
  return names;
};

/** `value` with each text in it rewritten, and each number a key says is a time. */
const walked = (
  value: Json,
  rewrite: (text: string) => string,
  key?: string,
): Json => {
  if (typeof value === "string") {
    const text = rewrite(value);
    return text.includes("\n") ? { lines: text.split("\n") } : text;
  }
  if (typeof value === "number") {
    return key !== undefined && TIME_KEY.test(key) ? "<time>" : value;
  }
  if (value === null || typeof value === "boolean") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((each: Json) => walked(each, rewrite));
  }
  return Object.fromEntries(
    Object.entries(value).map(([name, each]) => [
      rewrite(name),
      walked(each, rewrite, name),
    ]),
  );
};

/** `value` as it is recorded, told which texts are this run's own. */
export const normal = (value: Json, places: Places): Json => {
  const names = namesOf(JSON.stringify(value));
  const named = [...places, ...CHANCE];
  return walked(value, (text) =>
    named
      .reduce(
        (now, [own, name]) => now.replaceAll(own, name),
        text.replaceAll(IDENTIFIER, (id) => names.get(id) ?? id),
      )
      .replaceAll(TIME_IN_TEXT, '"$<key>": "<time>"')
      .replaceAll(INSTANT, "<time>"),
  );
};
