/**
 * `bayma sandbox-hook [MODE] --state-dir PATH [--leave-running]`: what a host runs in the sandbox. It
 * starts as a process of its own on the path of every save and restore, so it is loaded by itself,
 * with none of the server. What it could not do it says as its words alone, as bayma's image's own
 * hook does, which a host shows as the reason its save or restore failed.
 */
import { parseOptions, UsageError } from "@bayma/core/options";
import { Config, Console, Effect, Option } from "effect";

import { askServer } from "./asking.ts";
import {
  type HookRefused,
  type HookRequest,
  type Mode,
  parseMode,
  parseStopReason,
} from "./protocol.ts";

/** Where gVisor names the mode of the command it runs. */
export const MODE_VARIABLE = "GVISOR_SAVE_RESTORE_AUTO_EXEC_MODE";

/**
 * Where a host names why it stopped the sandbox it restores, as the end of a sentence: "it ran out of
 * its memory (4Gi)".
 */
export const STOP_REASON_VARIABLE = "BAYMA_SANDBOX_STOP_REASON";

/**
 * What a host gives the hook of a save that leaves the sandbox running. runsc runs the hook with the
 * save's arguments at the restore or resume that follows it too, which take nothing of it.
 */
const LEAVE_RUNNING = "--leave-running";
const STATE_DIR = "--state-dir";

const given = (variable: string) =>
  Effect.map(Effect.option(Config.String(variable)), Option.getOrUndefined);

const requestOf = (
  mode: Mode,
  leavesRunning: boolean,
): Effect.Effect<HookRequest, HookRefused> => {
  if (mode === "save") {
    return Effect.succeed({ mode, leavesRunning, hostSyncs: false });
  }
  return mode === "restore"
    ? given(STOP_REASON_VARIABLE).pipe(
        Effect.flatMap((reason) =>
          parseStopReason(reason, STOP_REASON_VARIABLE),
        ),
        Effect.map((stopReason) => ({ mode, stopReason })),
      )
    : Effect.succeed({ mode });
};

/**
 * Tells the server what `args`, those after the command's name, say of its sandbox, and prints what it
 * answers, if anything. The server records what the hook sets off: this exports no telemetry.
 */
export const sandboxHook = Effect.fnUntraced(function* (
  args: ReadonlyArray<string>,
) {
  const options = args.filter((arg) => arg !== LEAVE_RUNNING);
  if (args.length - options.length > 1) {
    return yield* new UsageError({
      reason: `option ${LEAVE_RUNNING} may be provided only once`,
    });
  }
  const isNamed = options.length % 2 === 1;
  const parsed = yield* parseOptions(isNamed ? options.slice(1) : options, [
    STATE_DIR,
  ]);
  // A host runs the hook from a directory of its own, as the sandbox's root, not the server's.
  const stateDir = parsed.get(STATE_DIR);
  if (stateDir === undefined) {
    return yield* new UsageError({
      reason: `sandbox-hook needs ${STATE_DIR}, its server's`,
    });
  }
  const mode = yield* parseMode(
    isNamed ? options[0] : yield* given(MODE_VARIABLE),
  );
  const answer = yield* askServer(
    stateDir,
    yield* requestOf(mode, options.length < args.length),
  );
  return yield* Option.match(answer, {
    onNone: () => Effect.void,
    onSome: (caught) => Console.log(caught),
  });
});
