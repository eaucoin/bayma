/** `value` without the keys that hold undefined, as its JSON is written. */
export function withoutUndefined(value: unknown): unknown {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return Array.isArray(value) ? value.map(withoutUndefined) : value;
  }
  return Object.fromEntries(
    Object.entries(value).flatMap(([key, held]) =>
      held === undefined ? [] : [[key, withoutUndefined(held)]],
    ),
  );
}
