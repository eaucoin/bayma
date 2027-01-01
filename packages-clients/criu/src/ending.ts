/** How a run of CRIU that failed ended, and why, in words. */
import { Data } from "effect";

/** How a run of CRIU ended. */
export type Ending = Data.TaggedEnum<{
  /** It could not start, for what the system says. */
  NotStarted: { readonly code: string; readonly message: string };
  /** A dump, as nothing else is timed, ran out of time. */
  TimedOut: { readonly millis: number };
  Killed: { readonly signal: string };
  Exited: { readonly status: number | null };
}>;
export const Ending = Data.taggedEnum<Ending>();

// What bayma's container is run with for CRIU to run in it, as the README's command runs it.
const CONTAINER_OPTIONS =
  "--cap-add CHECKPOINT_RESTORE --cap-add SYS_PTRACE --security-opt seccomp=unconfined";

/**
 * How a run of CRIU that failed ended, and, where the environment kept it from running, what changes
 * that.
 */
export const describeEnding: (ending: Ending) => string = Ending.$match({
  TimedOut: ({ millis }) => `CRIU did not finish within ${millis} ms`,
  // CRIU's binary holds the capabilities it runs with, and the kernel refuses to execute it for a
  // process whose bounding set lacks any of them.
  NotStarted: ({ code, message }) =>
    code === "EPERM"
      ? `CRIU could not start (${message}): the capabilities it runs with are not all in this process's bounding set; run bayma's container with ${CONTAINER_OPTIONS}`
      : `CRIU could not start: ${message}`,
  Killed: ({ signal }) => `CRIU was killed by ${signal}`,
  Exited: ({ status }) => `CRIU exited with status ${status}`,
});

/** How much of what CRIU printed a failure's message keeps, as of its log. */
const FAILURE_LINES = 6;

const lastLines = (text: string): string =>
  text.trim().split("\n").slice(-FAILURE_LINES).join("\n");

/** CRIU's errors from its `log`, or its last lines where it says none. */
const errorsIn = (log: string): string => {
  const errors = log.split("\n").filter((line) => line.includes("Error"));
  return lastLines(errors.length > 0 ? errors.join("\n") : log);
};

/**
 * Why a run of CRIU failed, for a failure's message: how it `ended`, what it printed, where it
 * reports what fails before its log is open, and the errors in its log.
 */
export const failureOf = (ended: string, output: string, log: string): string =>
  [ended, lastLines(output), errorsIn(log)].filter(Boolean).join("\n");

/**
 * Whether a restore's `failure` is that a PID its tree needs was taken, by a process started since
 * it was dumped: CRIU places each at its PID with clone3's set_tid, which the kernel refuses with
 * EEXIST where it is in use, as CRIU logs it, "Can't fork for 27: File exists".
 */
export const lostPids = (failure: string): boolean =>
  /Can't fork for \d+: File exists/u.test(failure);
