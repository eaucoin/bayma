/**
 * The MCP clients bayma registers itself with, through their own commands, and what each has
 * registered, read from what it keeps.
 */
import {
  Effect,
  FileSystem,
  Option,
  Path,
  Result,
  Schema,
  Stream,
} from "effect";
import { Toml } from "effect/encoding";
import { ChildProcess } from "effect/process";

import { type Environment, Invocation } from "./invocation.ts";

/** The name bayma is registered under in every client. */
export const SERVER_NAME = "bayma";

/** What an MCP client launches to start bayma's stdio server. */
const Launched = Schema.Struct({
  command: Schema.String,
  args: Schema.Array(Schema.String).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed([])),
  ),
});
export type Launched = typeof Launched.Type;

/** An MCP client with a command that registers servers. */
export interface McpClient {
  readonly name: string;
  readonly executable: string;
  /** The arguments that register `launched`, for the whole of the user. */
  readonly add: (launched: Launched) => ReadonlyArray<string>;
  readonly remove: ReadonlyArray<string>;
  /** Where it keeps what it has registered. */
  readonly kept: (
    home: string,
    env: Environment,
  ) => { readonly directory: string; readonly file: string };
  /** What it has registered as bayma, of what it keeps. */
  readonly registered: (
    kept: string,
  ) => Result.Result<Option.Option<Launched>, { readonly message: string }>;
}

/** Where `name` is a directory, set in `env`. */
const directoryIn = (env: Environment, name: string): string | undefined =>
  env[name] === "" ? undefined : env[name];

const ClaudeKept = Schema.fromJsonString(
  Schema.Struct({
    mcpServers: Schema.optionalKey(
      Schema.Struct({ [SERVER_NAME]: Schema.optionalKey(Launched) }),
    ),
  }),
);
const CodexKept = Schema.Struct({
  mcp_servers: Schema.optionalKey(
    Schema.Struct({ [SERVER_NAME]: Schema.optionalKey(Launched) }),
  ),
});

const add = ({ command, args }: Launched): ReadonlyArray<string> => [
  SERVER_NAME,
  "--",
  command,
  ...args,
];

export const MCP_CLIENTS: ReadonlyArray<McpClient> = [
  {
    name: "Claude Code",
    executable: "claude",
    add: (launched) => ["mcp", "add", "--scope", "user", ...add(launched)],
    remove: ["mcp", "remove", "--scope", "user", SERVER_NAME],
    kept: (home, env) => ({
      directory: directoryIn(env, "CLAUDE_CONFIG_DIR") ?? home,
      file: ".claude.json",
    }),
    registered: (kept) =>
      Result.map(Schema.decodeResult(ClaudeKept)(kept), ({ mcpServers }) =>
        Option.fromUndefinedOr(mcpServers?.[SERVER_NAME]),
      ),
  },
  {
    name: "Codex",
    executable: "codex",
    add: (launched) => ["mcp", "add", ...add(launched)],
    remove: ["mcp", "remove", SERVER_NAME],
    kept: (home, env) => ({
      directory: directoryIn(env, "CODEX_HOME") ?? `${home}/.codex`,
      file: "config.toml",
    }),
    registered: (kept) =>
      Toml.parse(kept).pipe(
        Result.flatMap(
          (
            read,
          ): Result.Result<
            typeof CodexKept.Type,
            { readonly message: string }
          > => Schema.decodeUnknownResult(CodexKept)(read),
        ),
        Result.map((read) =>
          Option.fromUndefinedOr(read.mcp_servers?.[SERVER_NAME]),
        ),
      ),
  },
];

/** What a client keeps could not be read. */
export class Unreadable extends Schema.TaggedError<Unreadable>()("Unreadable", {
  path: Schema.String,
  reason: Schema.String,
}) {
  override get message(): string {
    return `${this.path} cannot be read: ${this.reason}`;
  }
}

/** What `client` has registered as bayma. */
export const registrationOf = Effect.fn("registrationOf")(function* (
  client: McpClient,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { home, env } = yield* Invocation;
  const { directory, file } = client.kept(home, env);
  const at = path.join(directory, file);
  if (!(yield* fs.exists(at))) {
    return Option.none<Launched>();
  }
  return yield* Effect.flatMap(fs.readFileString(at), (kept) =>
    Effect.fromResult(client.registered(kept)),
  ).pipe(
    Effect.mapError(
      ({ message }) => new Unreadable({ path: at, reason: message }),
    ),
  );
});

const isExecutable = Effect.fnUntraced(function* (at: string) {
  const fs = yield* FileSystem.FileSystem;
  const info = yield* Effect.option(fs.stat(at));
  return Option.exists(
    info,
    ({ type, mode }) => type === "File" && (mode & 0o111) !== 0,
  );
});

/** Where `name` is on PATH, or `name` itself where it is a path. */
export const findExecutable = Effect.fn("findExecutable")(function* (
  name: string,
) {
  const path = yield* Path.Path;
  const { env } = yield* Invocation;
  const candidates = name.includes("/")
    ? [name]
    : (env["PATH"] ?? "")
        .split(":")
        .flatMap((directory) =>
          directory === "" ? [] : [path.join(directory, name)],
        );
  return yield* Effect.findFirst(candidates, isExecutable);
});

/** What a client's command came to: its status, and what it wrote. */
export interface Ran {
  readonly status: number;
  readonly output: string;
}

/** Runs `executable` with `args` to its end. */
export const runClient = Effect.fn("runClient")(function* (
  executable: string,
  args: ReadonlyArray<string>,
) {
  const { env } = yield* Invocation;
  const child = yield* ChildProcess.make(executable, args, {
    env: { ...env },
    stdin: "ignore",
  });
  const [output, status] = yield* Effect.all(
    [
      Stream.mkString(Stream.decodeText(child.all)),
      // One that was killed has none.
      Effect.orElseSucceed(child.exitCode, () => 1),
    ],
    { concurrency: 2 },
  );
  return { status, output } satisfies Ran;
}, Effect.scoped);

/** Registers `launched` with `client` in place of what it had as bayma. */
export const register = Effect.fn("register")(function* (
  client: McpClient,
  executable: string,
  launched: Launched,
) {
  // Neither client replaces a server by adding it again, so whatever is registered as bayma goes
  // first; there being none is no failure.
  yield* runClient(executable, client.remove);
  return yield* runClient(executable, client.add(launched));
});

/** Why `launched` would not start bayma, where it would not. */
export const registrationProblem = Effect.fn("registrationProblem")(function* ({
  command,
  args,
}: Launched) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (Option.isNone(yield* findExecutable(command))) {
    return Option.some(
      path.isAbsolute(command)
        ? `${command} is not there to run`
        : `${command} is not on PATH`,
    );
  }
  for (const each of args) {
    if (path.isAbsolute(each) && !(yield* fs.exists(each))) {
      return Option.some(`${each} is not there`);
    }
  }
  return args.includes("mcp-stdio")
    ? Option.none()
    : Option.some("it does not run mcp-stdio");
});
