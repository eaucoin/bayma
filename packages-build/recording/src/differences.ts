/** Where two recordings differ: each place, what was there, and what is. */
import { type Schema } from "effect";

type Json = Schema.Json;

/** How much of a value a difference shows. */
const SHOWN = 300;

const shown = (value: Json | undefined): string => {
  const text = value === undefined ? "nothing" : JSON.stringify(value);
  return text.length > SHOWN ? `${text.slice(0, SHOWN)}…` : text;
};

const isList = (value: Json | undefined): value is ReadonlyArray<Json> =>
  Array.isArray(value);
const isTable = (
  value: Json | undefined,
): value is Readonly<Record<string, Json>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** What an exchange is found by: its place, and its step where it has one. */
const placeOf = (value: Json | undefined, index: number): string =>
  isTable(value) && typeof value["step"] === "string"
    ? `${index} ${value["step"]}`
    : String(index);

/** Each place under `at` where `now` is not as `was`, a line each. */
export const differences = (
  was: Json | undefined,
  now: Json | undefined,
  at: string,
): ReadonlyArray<string> => {
  if (isList(was) && isList(now)) {
    return Array.from(
      { length: Math.max(was.length, now.length) },
      (_, index) =>
        differences(
          was[index],
          now[index],
          `${at} › ${placeOf(was[index] ?? now[index], index)}`,
        ),
    ).flat();
  }
  if (isTable(was) && isTable(now)) {
    return [...new Set([...Object.keys(was), ...Object.keys(now)])].flatMap(
      (key) => differences(was[key], now[key], `${at} › ${key}`),
    );
  }
  return was === now
    ? []
    : [`${at}\n    was ${shown(was)}\n    is  ${shown(now)}`];
};
