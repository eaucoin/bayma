/** What the command is asked to do, by its arguments. */
import { Result, Schema } from "effect";

/** The image's commands this one runs as they are, with what options they are given. */
const LAUNCHED = ["mcp-stdio", "mcp-http", "doctor"] as const;

export type Request =
  | { readonly _tag: "Help" }
  | { readonly _tag: "Version" }
  | {
      readonly _tag: "Launch";
      readonly command: (typeof LAUNCHED)[number];
      readonly args: ReadonlyArray<string>;
    }
  | { readonly _tag: "SetUp"; readonly upgrade: boolean }
  | { readonly _tag: "Status" }
  | { readonly _tag: "Uninstall"; readonly purge: boolean };

/** It has no such command. */
export class NoSuchCommand extends Schema.TaggedError<NoSuchCommand>()(
  "NoSuchCommand",
  { command: Schema.String },
) {
  override get message(): string {
    return USAGE;
  }
}

/** A command was given what it does not take. */
export class NotTaken extends Schema.TaggedError<NotTaken>()("NotTaken", {
  command: Schema.String,
  argument: Schema.String,
}) {
  override get message(): string {
    return `${this.command} takes no ${this.argument}; see npx bayma-repl help`;
  }
}

export const USAGE = `Usage: npx bayma-repl <command>

bayma is a durable engine for REPL sessions, served to agents by its MCP
servers. This command sets it up on Linux (x64) with Docker, and runs it in
bayma's image of its own version.

Commands:
  init
      pull bayma's image, install the toolbelt bundled with bayma, check
      each runtime with bayma's doctor, and register bayma with Claude Code
      and Codex, as an MCP server they launch over stdio
  upgrade
      set up this version of bayma in place of the one set up now; run it
      as npx bayma-repl@latest upgrade
  status
      show what is set up of bayma here, and what of it would not work
  mcp-stdio [OPTIONS]
      serve MCP over stdio, as MCP clients launch bayma
  mcp-http [OPTIONS]
      serve MCP over Streamable HTTP; its default host, 127.0.0.1, is this
      machine's loopback
  doctor [OPTIONS]
      check that each runtime works here
  uninstall [--purge]
      remove bayma's registrations, its commands for MCP clients, its
      images, its toolbelt, and its cache; with --purge, REPL sessions'
      state too
  version
      print the version
  help
      show this help

OPTIONS are those of the same command in bayma's image, passed to it as
given. bayma's servers export OpenTelemetry traces, metrics, and logs where
the OTEL_* variables set here say.`;

/** What `args` ask for. */
export const requestOf = ([
  command = "help",
  ...args
]: ReadonlyArray<string>): Result.Result<Request, NoSuchCommand | NotTaken> => {
  const launched = LAUNCHED.find((each) => each === command);
  if (launched !== undefined) {
    return Result.succeed({ _tag: "Launch", command: launched, args });
  }
  const taking = (
    allowed: ReadonlyArray<string>,
    request: Request,
  ): Result.Result<Request, NotTaken> => {
    const argument = args.find((each) => !allowed.includes(each));
    return argument === undefined
      ? Result.succeed(request)
      : Result.fail(new NotTaken({ command, argument }));
  };
  switch (command) {
    case "help":
    case "--help":
    case "-h":
      return Result.succeed({ _tag: "Help" });
    case "version":
    case "--version":
    case "-V":
      return Result.succeed({ _tag: "Version" });
    case "init":
      return taking([], { _tag: "SetUp", upgrade: false });
    case "upgrade":
      return taking([], { _tag: "SetUp", upgrade: true });
    case "status":
      return taking([], { _tag: "Status" });
    case "uninstall":
      return taking(["--purge"], {
        _tag: "Uninstall",
        purge: args.includes("--purge"),
      });
    default:
      return Result.fail(new NoSuchCommand({ command }));
  }
};
