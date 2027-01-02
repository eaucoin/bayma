/** bayma's command line: what each command says, and how it ends. */
import { Effect, type Schema, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { type Exchange } from "./normal.ts";
import { ServerFailed } from "@bayma/trial";

/**
 * Each command told or asked wrongly or rightly, whose answer depends on nothing but bayma. None
 * is left out: an image told none serves.
 */
export const COMMANDS: ReadonlyArray<ReadonlyArray<string>> = [
  ["help"],
  ["--help"],
  ["version"],
  ["--version"],
  ["nothing"],
  ["mcp-stdio", "--nothing", "1"],
  ["mcp-stdio", "--max-sessions"],
  ["mcp-stdio", "--max-sessions", "none"],
  ["mcp-stdio", "--max-sessions", "1", "--max-sessions", "2"],
  ["mcp-stdio", "--default-durability", "forever"],
  ["mcp-stdio", "--runtime-memory-budget-mb", "much"],
  ["mcp-stdio", "--runtime-memory-budget-mb", "cobol=1"],
  ["mcp-stdio", "--checkpoint-reuse", "maybe"],
  ["mcp-http", "--port", "none"],
  ["mcp-http", "--path", "none"],
  ["mcp-http", "--token-file", "/nothing/token"],
  ["mcp-http", "--client-ping-ms", "none"],
  ["mcp-http", "--stop-wait-ms", "none"],
  ["sandbox-hook"],
  ["sandbox-hook", "save"],
  ["sandbox-hook", "nothing", "--state-dir", "/nothing"],
  ["sandbox-hook", "save", "--state-dir", "/nothing"],
  ["doctor", "--runtime", "cobol"],
  ["doctor", "--format", "xml"],
  ["doctor", "--runtime", "bun", "--format", "json"],
  ["doctor", "--runtime", "bun"],
  ["install-toolbelt"],
  ["install-toolbelt"],
];

/**
 * Without where in bayma's own code an error came from, which is no part of what it says, and
 * without that it stopped the toolbelt's install, which a command that fails may not have begun.
 */
const withoutChance = (text: string): string =>
  text
    .replaceAll(/^ +at .*\n?/gmu, "")
    .replaceAll(/^bayma: stopped installing the toolbelt.*\n/gmu, "");

/** Runs each of `commands`, one after another, on the bayma that `command` makes of its arguments. */
export const commandLine = Effect.fn("commandLine")(function* (
  commands: ReadonlyArray<ReadonlyArray<string>>,
  command: (args: ReadonlyArray<string>) => ChildProcess.StandardCommand,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  return yield* Effect.forEach(commands, (args) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { command: program, args: given, options } = command(args);
        const child = yield* spawner.spawn(
          ChildProcess.make(program, given, { ...options, stdin: "ignore" }),
        );
        const [out, err, code] = yield* Effect.all(
          [
            Stream.mkString(Stream.decodeText(child.stdout)),
            Stream.mkString(Stream.decodeText(child.stderr)),
            child.exitCode,
          ],
          { concurrency: 3 },
        );
        return {
          step: ["bayma", ...args].join(" "),
          asked: [...args] satisfies Schema.Json,
          answered: { code, out, err: withoutChance(err) },
        } satisfies Exchange;
      }),
    ).pipe(
      Effect.timeout("5 minutes"),
      Effect.mapError(
        ({ message }) =>
          new ServerFailed({
            doing: `running bayma ${args.join(" ")}`,
            said: message,
          }),
      ),
    ),
  );
});
