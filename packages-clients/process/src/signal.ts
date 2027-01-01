/** Signals, to processes that are no children of this one's to signal. */
import { Effect } from "effect";

/** A signal the server sends. */
export type Signal = "SIGINT" | "SIGKILL" | "SIGTERM";

/**
 * Sends `signal` to `target`, a process, or a process group by its negated leader: whether there was
 * one to send it to.
 */
export const sendSignal = (
  target: number,
  signal: Signal,
): Effect.Effect<boolean> =>
  Effect.try({
    // eslint-disable-next-line no-restricted-globals -- the one place a process that is no child of this one is signalled
    try: () => process.kill(target, signal),
    catch: () => "gone",
  }).pipe(
    // None is left, or none that is this user's to signal.
    Effect.orElseSucceed(() => false),
  );

/** Sends `signal` to the process group `leader` leads, if any of it is left. */
export const signalGroup = (
  leader: number,
  signal: Signal,
): Effect.Effect<boolean> => sendSignal(-leader, signal);
