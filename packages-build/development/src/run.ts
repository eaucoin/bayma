/**
 * A program run to its end. Where telemetry is exported it is a span, each line it says is a log
 * record of that span, its duration is a metric, and it is told the trace, which one that records
 * telemetry continues.
 */
import { STATUS, STATUS_MESSAGE } from "@bayma/telemetry";
import {
  Console,
  Context,
  Duration,
  Effect,
  Option,
  type PlatformError,
  Schema,
  Stream,
} from "effect";
import { HttpTraceContext } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { processTook } from "./measures.ts";
import { ATTRIBUTE } from "./names.ts";
import { shownOf } from "./terminal.ts";

/** Whether what is recorded is exported anywhere. */
export class Recorded extends Context.Reference<boolean>(
  "@bayma/development/Recorded",
  { defaultValue: () => false },
) {}

/** A program and its arguments. */
export type Words = readonly [string, ...ReadonlyArray<string>];

export interface RunOptions {
  readonly cwd?: string;
  /** Added to this process's environment; `undefined` takes a variable away. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Written to the program's standard input, which otherwise is empty. */
  readonly input?: string;
  /**
   * Shows what the program says as it says it. Where nothing is recorded it says it to this
   * process's own streams, and none of it is returned.
   */
  readonly shown?: boolean;
}

/** What a program ended with, and what it said, without the last line's end. */
export interface Ran {
  readonly code: number;
  readonly out: string;
  readonly err: string;
}

/** The last lines of what was said: where a failing tool puts its verdict. */
const tail = (said: string): string =>
  said.trim().split("\n").slice(-60).join("\n");

/** A program that must succeed did not. */
export class CommandFailed extends Schema.TaggedError<CommandFailed>()(
  "CommandFailed",
  {
    command: Schema.Array(Schema.String),
    code: Schema.Number,
    /** The end of what it said: a test runner reports its failures on stdout. */
    said: Schema.String,
  },
) {
  override get message(): string {
    const failed = `${this.command.join(" ")} failed with status ${this.code}`;
    return this.said === "" ? failed : `${failed}\n${this.said}`;
  }
}

/** Fails unless `command`, which came to `ran`, succeeded. */
export const succeeded = (
  command: Words,
  { code, out, err }: Ran,
): Effect.Effect<void, CommandFailed> =>
  code === 0
    ? Effect.void
    : new CommandFailed({
        command,
        code,
        said: [tail(out), tail(err)].filter((said) => said !== "").join("\n"),
      });

/** The trace a program started now is part of, in the variable that says so. */
const traceVariables = Effect.map(
  Effect.option(Effect.currentSpan),
  Option.match({
    onNone: () => ({}),
    onSome: (span) => {
      const { traceparent } = HttpTraceContext.toHeaders(span);
      return traceparent === undefined ? {} : { TRACEPARENT: traceparent };
    },
  }),
);

/** Runs a program to its end, whatever that is. */
export const run = (command: Words, options: RunOptions = {}) => {
  const [program, ...args] = command;
  const executable = program.slice(program.lastIndexOf("/") + 1);
  const shown = options.shown === true;
  return Effect.gen(function* () {
    const recorded = yield* Recorded;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const direct = shown && !recorded;

    const said = (
      iostream: "stdout" | "stderr",
      stream: Stream.Stream<Uint8Array, PlatformError.PlatformError>,
    ) =>
      stream.pipe(
        Stream.decodeText,
        Stream.splitLines,
        Stream.tap(
          Effect.fnUntraced(function* (line) {
            if (shown && !direct) {
              yield* iostream === "stdout"
                ? Console.log(line)
                : Console.error(line);
            }
            const text = shownOf(line);
            if (recorded && text !== "") {
              yield* Effect.logInfo(text).pipe(
                Effect.annotateLogs({
                  [ATTRIBUTE.processExecutableName]: executable,
                  [ATTRIBUTE.logIostream]: iostream,
                }),
              );
            }
          }),
        ),
        Stream.runCollect,
        Effect.map((lines) => lines.join("\n")),
      );

    const [took, ran] = yield* Effect.scoped(
      Effect.gen(function* () {
        const output = direct ? "inherit" : "pipe";
        const child = yield* spawner.spawn(
          ChildProcess.make(program, args, {
            ...(options.cwd !== undefined && { cwd: options.cwd }),
            extendEnv: true,
            env: {
              // A program that is shown where colours are keeps its own.
              ...(shown &&
                !direct &&
                Bun.enableANSIColors && {
                  FORCE_COLOR: "1",
                }),
              ...options.env,
              ...(recorded && (yield* traceVariables)),
            },
            stdin:
              options.input === undefined
                ? "ignore"
                : Stream.encodeText(Stream.make(options.input)),
            stdout: output,
            stderr: output,
          }),
        );
        yield* Effect.annotateCurrentSpan({
          [ATTRIBUTE.processPid]: Number(child.pid),
        });
        const [out, err, code] = yield* Effect.all(
          [
            direct ? Effect.succeed("") : said("stdout", child.stdout),
            direct ? Effect.succeed("") : said("stderr", child.stderr),
            child.exitCode,
          ],
          { concurrency: 3 },
        );
        return { code: Number(code), out, err } satisfies Ran;
      }),
    ).pipe(Effect.timed);
    yield* Effect.annotateCurrentSpan({
      [ATTRIBUTE.processExitCode]: ran.code,
      ...(ran.code !== 0 && {
        [STATUS]: "ERROR",
        [STATUS_MESSAGE]: `exited with status ${ran.code}`,
      }),
    });
    yield* processTook(executable, Duration.toSeconds(took), ran.code);
    return ran;
  }).pipe(
    Effect.withSpan(executable, {
      attributes: {
        [ATTRIBUTE.processExecutableName]: executable,
        [ATTRIBUTE.processCommandArgs]: command,
        ...(options.cwd !== undefined && {
          [ATTRIBUTE.processWorkingDirectory]: options.cwd,
        }),
      },
    }),
  );
};

/** Runs a program that must succeed: what it said. */
export const runToSuccess = (command: Words, options: RunOptions = {}) =>
  Effect.tap(run(command, options), (ran) => succeeded(command, ran));

/** What a program that must succeed said on stdout, without the space around it. */
export const answerOf = (command: Words, options: RunOptions = {}) =>
  Effect.map(runToSuccess(command, options), ({ out }) => out.trim());

/** The command that gives what `from` says to `to`, and fails where either does. */
export const piped = (from: Words, to: Words): Words => [
  "bash",
  "-o",
  "pipefail",
  "-c",
  '"${@:2:$1}" | "${@:$1+2}"',
  "piped",
  String(from.length),
  ...from,
  ...to,
];
