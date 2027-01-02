/** The tools clients run code with, each with what it takes, what it answers, and how it is told of. */
import {
  type Answer,
  type Caller,
  type Content,
  type Tool,
  tool,
} from "@bayma/mcp";
import {
  PersistedId,
  type RuntimeId,
  SessionRole,
  type SessionSummary,
} from "@bayma/model";
import { type NotDone, type Sessions } from "@bayma/sessions";
import { Effect, Schema } from "effect";

import { CreatedSession, projected, SessionAnswer } from "./projections.ts";
import {
  type Asking,
  ExecSnapshot,
  snapshotOf,
  textOfSnapshot,
} from "./snapshots.ts";

/** The most tokens an answer may be asked to be of. */
export const MOST_TOKENS = 1_048_576;
const MOST_YIELD_MILLIS = 300_000;

const MUTATING = {
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: false,
};
const READ_ONLY = { ...MUTATING, destructiveHint: false };

const SessionId = PersistedId.annotate({
  description: "Identifier of the Bayma session.",
});
const Size = Schema.Int.check(
  Schema.isGreaterThan(0),
  Schema.isLessThanOrEqualTo(65_535),
);

const waiting = (until: string, tokens: string) => ({
  yield_time_ms: Schema.optionalKey(
    Schema.Int.check(
      Schema.isGreaterThanOrEqualTo(0),
      Schema.isLessThanOrEqualTo(MOST_YIELD_MILLIS),
    ).annotate({ description: until }),
  ),
  max_output_tokens: Schema.optionalKey(
    Schema.Int.check(
      Schema.isGreaterThan(0),
      Schema.isLessThanOrEqualTo(MOST_TOKENS),
    ).annotate({ description: tokens }),
  ),
});

/** Says, in the span of the request, which session, and which exec, it concerns. */
const concerning = (
  sessionId: string,
  more: {
    readonly runtimeId?: RuntimeId | undefined;
    readonly execId?: string;
  },
): Effect.Effect<void> =>
  Effect.annotateCurrentSpan({
    "bayma.session.id": sessionId,
    ...(more.runtimeId !== undefined && { "bayma.runtime": more.runtimeId }),
    ...(more.execId !== undefined && { "bayma.exec.id": more.execId }),
  });

const answerOf = <A>(structured: A): Answer<A> => ({
  structured,
  content: [{ type: "text", text: JSON.stringify(structured, undefined, 2) }],
});

/** What the tools are given. */
export interface Offering {
  readonly sessions: Sessions["Service"];
  /** The runtimes the server hosts, in the product's order. */
  readonly runtimeIds: readonly [RuntimeId, ...ReadonlyArray<RuntimeId>];
  /** How many tokens an answer is of, unless asked otherwise. */
  readonly tokens: number;
  readonly durabilityMode: "checkpointed" | "ephemeral";
  /** The actor a caller is. */
  readonly actorOf: (caller: Caller) => string;
}

export const tools = ({
  sessions,
  runtimeIds,
  tokens,
  durabilityMode,
  actorOf,
}: Offering): ReadonlyArray<Tool> => {
  /** A tool that does something to one session, and answers with it. */
  const onSession = (
    name: string,
    about: {
      readonly title: string;
      readonly description: string;
      readonly annotations: typeof MUTATING;
    },
    work: (
      sessionId: string,
      actorId: string,
    ) => Effect.Effect<SessionSummary, NotDone>,
  ): Tool =>
    tool(
      name,
      {
        ...about,
        input: Schema.Struct({ session_id: SessionId }),
        output: SessionAnswer,
      },
      ({ session_id }, caller) =>
        concerning(session_id, {}).pipe(
          Effect.andThen(work(session_id, actorOf(caller))),
          Effect.map((session) => answerOf(projected(session))),
        ),
    );

  /** What `execId` has said, each image it showed after its text, for the model to see. */
  const answering = Effect.fnUntraced(function* (
    sessionId: string,
    execId: string,
    asking: Asking,
  ) {
    const snapshot = yield* snapshotOf(sessions, sessionId, execId, asking);
    const images = yield* Effect.forEach(
      snapshot.images,
      ({ seq, mime_type }) =>
        Effect.map(
          sessions.image(sessionId, execId, seq),
          ({ bytes }): Content => ({
            type: "image",
            bytes,
            mimeType: mime_type,
          }),
        ),
      { concurrency: "unbounded" },
    );
    const answer: Answer<ExecSnapshot> = {
      structured: snapshot,
      content: [{ type: "text", text: textOfSnapshot(snapshot) }, ...images],
    };
    return answer;
  });

  return [
    tool(
      "session.create",
      {
        title: "Create Session",
        description:
          "Start a long-lived Bayma session in exactly one language runtime. The selected runtime is fixed for the lifetime of the session.",
        annotations: MUTATING,
        input: Schema.Struct({
          runtime: Schema.Literals(runtimeIds).annotate({
            description:
              "Language runtime for the new session. The selected runtime is fixed for the lifetime of the session.",
          }),
          title: Schema.String.annotate({
            description:
              "Human-readable label for the session. This appears in resource names and client UIs.",
          }),
          cwd: Schema.String.check(Schema.isMinLength(1)).annotate({
            description:
              "Working directory for the session. Relative paths, imports, packages, modules, script references, and local dependencies resolve from this directory according to the selected runtime.",
          }),
          role: Schema.optionalKey(
            SessionRole.annotate({
              description:
                "Use controller to execute code and mutate session state. Use observer for read-only access.",
            }),
          ),
        }),
        output: CreatedSession,
      },
      Effect.fnUntraced(function* (
        { runtime, title, cwd, role = "controller" },
        caller,
      ) {
        const created = yield* sessions.create({
          actorId: actorOf(caller),
          title,
          cwd,
          role,
          runtimeId: runtime,
          durabilityMode,
        });
        yield* concerning(created.sessionId, { runtimeId: runtime });
        const { session } = projected(created);
        return answerOf({ session: { ...session, runtime } });
      }),
    ),
    onSession(
      "session.acquire_controller",
      {
        title: "Acquire Session Control",
        description:
          "Take exclusive control of a known session so this client can execute code, interrupt, resize, recover, or close it. Succeeds when the session has no controller, or its controller's client has no connection open, as when that client exited or reconnected as a new client; if that client lost its connections only moments ago, waits the few seconds it has to reconnect before taking over. Fails while another connected client controls it.",
        annotations: READ_ONLY,
      },
      (sessionId, actorId) => sessions.attach(sessionId, actorId, "controller"),
    ),
    onSession(
      "session.release_controller",
      {
        title: "Release Session Control",
        description:
          "Release exclusive control while keeping the session available for reconnect or observation.",
        annotations: READ_ONLY,
      },
      sessions.detach,
    ),
    tool(
      "exec",
      {
        title: "Execute In Session",
        description: [
          "Run code in a persistent Bayma session.",
          "- Evaluates the provided source in the session's selected language runtime.",
          "- State from previous exec calls in the same live session remains available.",
          "- The code field contains raw source text. Do not include Markdown code fences.",
          "- yield_time_ms asks exec to wait for an inline first snapshot. Defaults to 10000 ms.",
          `- max_output_tokens sets the approximate content-token budget for returned output. Defaults to ${tokens} tokens.`,
          "- Images the code shows with its runtime's image helper follow the text as image content.",
          "- If the result has done: false, use wait with its session_id, exec_id, and next_seq.",
        ].join("\n"),
        annotations: {
          destructiveHint: true,
          idempotentHint: false,
          openWorldHint: true,
        },
        input: Schema.Struct({
          session_id: PersistedId.annotate({
            description:
              "Identifier of the Bayma session in which to execute the code.",
          }),
          code: Schema.String.annotate({
            description:
              "Source code to execute in the session's selected language runtime. Provide raw source text without Markdown code fences.",
          }),
          ...waiting(
            "How long to wait for inline output before yielding. Defaults to 10000 ms.",
            `Output token budget for this exec call. Defaults to ${tokens} tokens.`,
          ),
        }),
        output: ExecSnapshot,
      },
      Effect.fnUntraced(function* (
        { session_id, code, yield_time_ms, max_output_tokens = tokens },
        caller,
      ) {
        yield* concerning(session_id, {});
        const { execId } = yield* sessions.submit(
          session_id,
          actorOf(caller),
          code,
        );
        yield* concerning(session_id, { execId });
        return yield* answering(session_id, execId, {
          yieldMillis: yield_time_ms,
          tokens: max_output_tokens,
        });
      }),
    ),
    tool(
      "wait",
      {
        title: "Wait For Execution",
        description: [
          "Waits on a yielded exec and returns new output or completion.",
          "- Use wait only after exec returns done: false.",
          "- session_id and exec_id identify the running execution to resume.",
          "- from_seq selects the first output sequence to return. Use next_seq from the preceding snapshot.",
          "- yield_time_ms controls how long to wait for more output before yielding again. Defaults to 10000 ms.",
          `- max_output_tokens limits how much output this wait call returns. Defaults to ${tokens} tokens.`,
          "- wait returns only output at or after from_seq, or the terminal result when execution finishes.",
          "- If execution is still running, wait may yield again with the same session_id and exec_id.",
        ].join("\n"),
        annotations: READ_ONLY,
        input: Schema.Struct({
          session_id: PersistedId.annotate({
            description:
              "Identifier of the session that owns the running exec.",
          }),
          exec_id: PersistedId.annotate({
            description: "Identifier of the running exec to resume.",
          }),
          from_seq: Schema.optionalKey(
            Schema.Int.check(
              Schema.isGreaterThan(0),
              Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER),
            ).annotate({
              description:
                "First output sequence number to return. Use next_seq from the preceding exec or wait result.",
            }),
          ),
          ...waiting(
            "How long to wait for more output before yielding again. Defaults to 10000 ms.",
            `Output token budget for this wait call. Defaults to ${tokens} tokens.`,
          ),
        }),
        output: ExecSnapshot,
      },
      ({
        session_id,
        exec_id,
        from_seq,
        yield_time_ms,
        max_output_tokens = tokens,
      }) =>
        Effect.andThen(
          concerning(session_id, { execId: exec_id }),
          answering(session_id, exec_id, {
            fromSeq: from_seq,
            yieldMillis: yield_time_ms,
            tokens: max_output_tokens,
          }),
        ),
    ),
    onSession(
      "session.interrupt",
      {
        title: "Interrupt Execution",
        description:
          "Try a soft interrupt first. Bayma may recycle the selected language runtime if needed to recover a stuck session.",
        annotations: MUTATING,
      },
      sessions.interrupt,
    ),
    tool(
      "session.resize",
      {
        title: "Resize Session Terminal",
        description:
          "Update the terminal size for a session when output depends on PTY dimensions.",
        annotations: READ_ONLY,
        input: Schema.Struct({
          session_id: SessionId,
          cols: Size.annotate({ description: "Terminal width in columns." }),
          rows: Size.annotate({ description: "Terminal height in rows." }),
        }),
        output: SessionAnswer,
      },
      ({ session_id, cols, rows }, caller) =>
        concerning(session_id, {}).pipe(
          Effect.andThen(
            sessions.resize(session_id, actorOf(caller), cols, rows),
          ),
          Effect.map((session) => answerOf(projected(session))),
        ),
    ),
    onSession(
      "session.close",
      {
        title: "Close Session",
        description:
          "Permanently close the session and discard its live language state, persisted checkpoint, runtime scratch state, and execution history.",
        annotations: MUTATING,
      },
      sessions.close,
    ),
  ];
};
