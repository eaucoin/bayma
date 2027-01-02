/** What is said over the hook's socket: a line asked, and a line answered. */
import { Effect, Option, Path, Schema } from "effect";

/**
 * What its sandbox is at, as its host tells a server: about to be saved, restored, or running on after
 * a save; or that the stop the server holds is to go on.
 */
export const MODES = ["save", "restore", "resume", "stop"] as const;
export type Mode = (typeof MODES)[number];

/** The longest reason a restore passes on, in bytes. */
export const MAX_STOP_REASON_BYTES = 256;

/** The longest line asked: its mode, a restore's reason after a space, and a newline. */
export const MAX_REQUEST_BYTES = 16 + MAX_STOP_REASON_BYTES;

/** What the hook was asked, or what it asked, cannot be done. */
export class HookRefused extends Schema.TaggedError<HookRefused>()(
  "HookRefused",
  { reason: Schema.String },
) {
  override get message(): string {
    return this.reason;
  }
}

/** What the hook asks the server. */
export type HookRequest =
  | {
      readonly mode: "restore";
      /** Why its host stopped the sandbox, where it says: the end of a sentence. */
      readonly stopReason: Option.Option<string>;
    }
  | {
      readonly mode: "save";
      /** Whether the sandbox runs on after the save. */
      readonly leavesRunning: boolean;
      /** Whether its host syncs the sandbox's filesystems once the server has answered. */
      readonly hostSyncs: boolean;
    }
  | { readonly mode: "resume" | "stop" };

// What a save is told past its mode, in this order.
const LEAVES_RUNNING = "leave-running";
const HOST_SYNCS = "syncs";

/** The socket the server of `stateDir` hears the hook on. */
export const hookSocket = (
  stateDir: string,
): Effect.Effect<string, never, Path.Path> =>
  Effect.map(Path.Path, (path) => path.join(stateDir, "sandbox-hook.sock"));

const refuse = (reason: string): Effect.Effect<never, HookRefused> =>
  Effect.fail(new HookRefused({ reason }));

export const parseMode = (
  value: string | undefined,
): Effect.Effect<Mode, HookRefused> => {
  const mode = MODES.find((each) => each === value);
  return mode === undefined
    ? refuse(
        `the sandbox hook's mode must be ${MODES.join(", ")}, not ${value ?? "none"}`,
      )
    : Effect.succeed(mode);
};

/**
 * The reason a host gave why it stopped the sandbox: none where it gave none, or an empty one. What is
 * wrong with one names where it was given, `from`, where it says.
 */
export const parseStopReason = (
  value: string | undefined,
  from?: string,
): Effect.Effect<Option.Option<string>, HookRefused> => {
  if (value === undefined || value === "") {
    return Effect.succeed(Option.none());
  }
  const of = from === undefined ? "" : ` (${from})`;
  if (/[\r\n]/u.test(value)) {
    return refuse(`the reason the sandbox stopped must be one line${of}`);
  }
  return new TextEncoder().encode(value).byteLength > MAX_STOP_REASON_BYTES
    ? refuse(
        `the reason the sandbox stopped must be at most ${MAX_STOP_REASON_BYTES} bytes${of}`,
      )
    : Effect.succeed(Option.some(value));
};

/** The line that asks `request`, but for its newline. */
export const formatRequest = (request: HookRequest): string => {
  if (request.mode === "save") {
    return [
      request.mode,
      ...(request.leavesRunning ? [LEAVES_RUNNING] : []),
      ...(request.hostSyncs ? [HOST_SYNCS] : []),
    ].join(" ");
  }
  return request.mode === "restore"
    ? [request.mode, ...Option.toArray(request.stopReason)].join(" ")
    : request.mode;
};

const parseSave = (told: string | undefined) => {
  const words = told === undefined ? [] : told.split(" ");
  const leavesRunning = words[0] === LEAVES_RUNNING;
  const hostSyncs = words[leavesRunning ? 1 : 0] === HOST_SYNCS;
  return words.length === Number(leavesRunning) + Number(hostSyncs)
    ? Effect.succeed({ mode: "save", leavesRunning, hostSyncs } as const)
    : refuse(
        `a save is told nothing past its mode but ${LEAVES_RUNNING}, ${HOST_SYNCS}, or both, in that order`,
      );
};

/** What a line asks. */
export const parseRequest = (
  line: string,
): Effect.Effect<HookRequest, HookRefused> => {
  const space = line.indexOf(" ");
  const told = space === -1 ? undefined : line.slice(space + 1);
  return Effect.flatMap(
    parseMode(space === -1 ? line : line.slice(0, space)),
    (mode): Effect.Effect<HookRequest, HookRefused> => {
      if (mode === "save") {
        return parseSave(told);
      }
      if (mode === "restore") {
        return Effect.map(parseStopReason(told), (stopReason) => ({
          mode,
          stopReason,
        }));
      }
      return told === undefined
        ? Effect.succeed({ mode })
        : refuse(`a ${mode} is told nothing past its mode`);
    },
  );
};

/** The line that answers what was done, with what there is to say of it. */
export const formatDone = (said: Option.Option<string>): string =>
  `${["ok", ...Option.toArray(said)].join(" ")}\n`;

/** What was answered, where what was asked was done. */
export const parseDone = (
  answer: string,
): Option.Option<Option.Option<string>> => {
  if (answer === "ok\n") {
    return Option.some(Option.none());
  }
  return answer.startsWith("ok ") && answer.endsWith("\n")
    ? Option.some(Option.some(answer.slice("ok ".length, -1)))
    : Option.none();
};
