/** What a server is told of how it serves, as its command's options say it. */
import { parseOptions, UsageError } from "@bayma/core/options";
import { MOST_TOKENS, type HttpOptions, STATUS_PATH } from "@bayma/mcp-surface";
import { type DurabilityMode, RuntimeId } from "@bayma/model";
import {
  DEFAULT_MEMORY_BUDGET_BYTES,
  type MemoryBudget,
  type Settings,
} from "@bayma/sessions";
import { Duration, Effect, Option, Schema } from "effect";

type Given = ReadonlyMap<string, string>;

const SERVER_OPTIONS = [
  "--state-dir",
  "--max-sessions",
  "--warn-usage-percent",
  "--snapshot-token-limit",
  "--cols",
  "--rows",
  "--default-durability",
  "--runtime-memory-budget-mb",
  "--checkpoint-reuse",
];

const HTTP_OPTIONS = [
  "--host",
  "--port",
  "--path",
  "--client-idle-timeout-ms",
  "--client-ping-ms",
  "--keep-alive-ms",
  "--token-file",
  "--telemetry-token-file",
  "--stop-wait-ms",
  ...SERVER_OPTIONS,
];

/** A timer's longest delay. */
const MOST_MILLIS = 2_147_483_647;

/** A connection kept alive is timed for a second more than it is kept, which a timer's delay bounds. */
const MOST_KEEP_ALIVE_MILLIS = MOST_MILLIS - 1000;

const refuse = (reason: string) => new UsageError({ reason });

/** The number an option gives, or `fallback` where it is not given: whole, and of a range. */
const whole = (
  given: Given,
  option: string,
  fallback: number,
  [least, most]: readonly [number, number],
  reason: string,
): Effect.Effect<number, UsageError> => {
  const text = given.get(option);
  const value = text === undefined ? fallback : Number(text);
  return Number.isSafeInteger(value) && value >= least && value <= most
    ? Effect.succeed(value)
    : Effect.fail(refuse(reason));
};

/** As much of a duration, named as its refusal names it. */
const millis = (
  given: Given,
  option: string,
  fallback: number,
  [least, most]: readonly [number, number],
  name: string,
): Effect.Effect<Duration.Duration, UsageError> =>
  Effect.map(
    whole(
      given,
      option,
      fallback,
      [least, most],
      `MCP HTTP ${name} must be an integer between ${least} and ${most} ms`,
    ),
    Duration.millis,
  );

/** Which of two words an option gives, the first where it is not given. */
const oneOf = <A extends string>(
  given: Given,
  option: string,
  words: readonly [A, A],
  reason: string,
): Effect.Effect<A, UsageError> => {
  const text = given.get(option);
  const word = words.find((each) => each === (text ?? words[0]));
  return word === undefined
    ? Effect.fail(refuse(reason))
    : Effect.succeed(word);
};

/** The runtime `name` names. */
export const runtimeNamed = (
  name: string,
): Effect.Effect<RuntimeId, UsageError> =>
  Effect.mapError(
    Effect.fromOption(Schema.decodeUnknownOption(RuntimeId)(name)),
    () => refuse(`unsupported runtime: ${name}`),
  );

/**
 * The runtime memory budget `text` gives, in MiB: a list, each item a budget for the runtimes that
 * keep something of each cell (N), for every runtime (all=N), or for one (RUNTIME=N), 0 for none.
 */
export const memoryBudgetOf = Effect.fnUntraced(function* (text: string) {
  let keeping: number | undefined;
  let all: number | undefined;
  const runtimes: Partial<Record<RuntimeId, number>> = {};
  for (const item of text.split(",")) {
    const { name, mebibytes } =
      /^(?:(?<name>[a-z-]+)=)?(?<mebibytes>\d+)$/u.exec(item.trim())?.groups ??
      {};
    const bytes = Number(mebibytes) * 1024 ** 2;
    if (!Number.isSafeInteger(bytes)) {
      return yield* refuse(
        `--runtime-memory-budget-mb takes a list of whole numbers of MiB, each alone, as all=N, or as RUNTIME=N, not ${JSON.stringify(item)}`,
      );
    }
    if (name === undefined) {
      keeping = bytes;
    } else if (name === "all") {
      all = bytes;
    } else {
      runtimes[yield* runtimeNamed(name)] = bytes;
    }
  }
  return { keeping, all, runtimes } satisfies MemoryBudget;
});

export interface ServerSettings extends Settings {
  /** Where the server keeps its state, where it is told. */
  readonly stateDir: Option.Option<string>;
  /** How many tokens an answer is of, unless asked otherwise. */
  readonly tokens: number;
  /** Sessions outlive the server unless it is told otherwise. */
  readonly durabilityMode: DurabilityMode;
}

const serverSettings = Effect.fnUntraced(function* (given: Given) {
  const durabilityMode = yield* oneOf(
    given,
    "--default-durability",
    ["checkpointed", "ephemeral"],
    "--default-durability must be ephemeral or checkpointed",
  );
  const memoryBudget = yield* memoryBudgetOf(
    given.get("--runtime-memory-budget-mb") ??
      String(DEFAULT_MEMORY_BUDGET_BYTES / 1024 ** 2),
  );
  const reuse = yield* oneOf(
    given,
    "--checkpoint-reuse",
    ["off", "on"],
    "--checkpoint-reuse must be on or off",
  );
  const tokens = yield* whole(
    given,
    "--snapshot-token-limit",
    10_000,
    [1, MOST_TOKENS],
    `snapshot token limit must be an integer between 1 and ${MOST_TOKENS}`,
  );
  const maxSessions = yield* whole(
    given,
    "--max-sessions",
    32,
    [1, Number.MAX_SAFE_INTEGER],
    "maxSessions must be a positive safe integer",
  );
  const warnUsagePercent = Number(given.get("--warn-usage-percent") ?? "75");
  if (!(warnUsagePercent >= 0 && warnUsagePercent <= 100)) {
    return yield* refuse("warnUsagePercent must be between 0 and 100");
  }
  const size = (option: string, fallback: number, name: string) =>
    whole(
      given,
      option,
      fallback,
      [1, 65_535],
      `${name} must be an integer between 1 and 65535`,
    );
  return {
    stateDir: Option.fromUndefinedOr(given.get("--state-dir")),
    tokens,
    durabilityMode,
    maxSessions,
    warnUsagePercent,
    cols: yield* size("--cols", 120, "defaultCols"),
    rows: yield* size("--rows", 40, "defaultRows"),
    memoryBudget,
    checkpointReuse: reuse === "on",
  } satisfies ServerSettings;
});

/** What `args` have a server over stdio do. */
export const stdioSettings = (
  args: ReadonlyArray<string>,
): Effect.Effect<ServerSettings, UsageError> =>
  Effect.flatMap(parseOptions(args, SERVER_OPTIONS), serverSettings);

export interface HttpSettings {
  readonly server: ServerSettings;
  readonly http: HttpOptions;
  /** How long SIGTERM's stop is held for a save of the sandbox. */
  readonly stopWait: Duration.Duration;
  /** The file whose token each export of its telemetry carries. */
  readonly telemetryTokenFile: Option.Option<string>;
}

const pathOf = (path: string): Effect.Effect<string, UsageError> => {
  const url = URL.parse(path, "http://bayma.invalid");
  if (
    !path.startsWith("/") ||
    url?.pathname !== path ||
    url.search !== "" ||
    url.hash !== ""
  ) {
    return Effect.fail(
      refuse("MCP HTTP path must be one absolute URL pathname"),
    );
  }
  return path === STATUS_PATH
    ? Effect.fail(refuse(`MCP HTTP path must not be ${STATUS_PATH}`))
    : Effect.succeed(path);
};

/** What `args` have a server over HTTP do. */
export const httpSettings = Effect.fnUntraced(function* (
  args: ReadonlyArray<string>,
) {
  const given = yield* parseOptions(args, HTTP_OPTIONS);
  const server = yield* serverSettings(given);
  const port = yield* whole(
    given,
    "--port",
    7290,
    [0, 65_535],
    "MCP HTTP port must be an integer between 0 and 65535",
  );
  const host = given.get("--host") ?? "127.0.0.1";
  if (host.trim() === "") {
    return yield* refuse("MCP HTTP host must not be empty");
  }
  return {
    server,
    http: {
      host,
      port,
      path: yield* pathOf(given.get("--path") ?? "/mcp"),
      // A client that exits without ending its MCP session, as Claude Code does, leaves it behind.
      // What it controls is open to takeover well before, so this only bounds how long an abandoned
      // one is kept, and five minutes spares a client that holds no stream open across ordinary
      // pauses.
      idle: yield* millis(
        given,
        "--client-idle-timeout-ms",
        300_000,
        [1, MOST_MILLIS],
        "client idle timeout",
      ),
      ping: yield* millis(
        given,
        "--client-ping-ms",
        30_000,
        [1, MOST_MILLIS],
        "client ping interval",
      ),
      // As a host's proxy keeps its connections to the server open across the gaps between an agent's
      // turns: a new connection into a sandbox costs a request more than one kept.
      keepAlive: yield* millis(
        given,
        "--keep-alive-ms",
        600_000,
        [1, MOST_KEEP_ALIVE_MILLIS],
        "keep-alive timeout",
      ),
      tokenFile: Option.fromUndefinedOr(given.get("--token-file")),
    },
    stopWait: yield* millis(
      given,
      "--stop-wait-ms",
      0,
      [0, MOST_MILLIS],
      "stop wait",
    ),
    telemetryTokenFile: Option.fromUndefinedOr(
      given.get("--telemetry-token-file"),
    ),
  } satisfies HttpSettings;
});
