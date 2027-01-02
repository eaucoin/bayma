/** How many sessions may be live, and which goes where there is no room for another. */
import { Array as Arr, type Option, Order } from "effect";

export interface Retention {
  readonly maxSessions: number;
  /** From how full, in percent, clients are warned. */
  readonly warnUsagePercent: number;
}

/** A live session, as it may have to go. */
export interface Evictable {
  readonly createdAtMs: number;
  /** Whether it waits at its prompt, and nobody has control of it. */
  readonly idle: boolean;
}

/** Whether clients are warned at `live` live sessions. */
export const warnsAt = (
  { maxSessions, warnUsagePercent }: Retention,
  live: number,
): boolean =>
  live >= Math.max(1, Math.ceil((maxSessions * warnUsagePercent) / 100));

/** Those of `live` that may go, the one created first before the others. */
export const evictable = <A extends Evictable>(
  live: ReadonlyArray<A>,
): ReadonlyArray<A> =>
  Arr.sort(
    live.filter(({ idle }) => idle),
    Order.mapInput(Order.Number, ({ createdAtMs }: A) => createdAtMs),
  );

/** What goes first of `live`, if any may. */
export const firstToGo = <A extends Evictable>(
  live: ReadonlyArray<A>,
): Option.Option<A> => Arr.head(evictable(live));
