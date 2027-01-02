import type {
  McpServer,
  StandardSchemaWithJSON,
} from "@modelcontextprotocol/server";
import type { ToJSONSchemaParams } from "zod/v4/core";
import { z } from "../zod.ts";
import { SAFE_PERSISTED_ID_PATTERN } from "../ids.ts";
import { RUNTIME_IDS, type RuntimeId } from "../runtime/id.ts";
import { EXEC_IMAGE_MIME_TYPES, EXEC_STATUSES } from "../session/exec-types.ts";
import { SESSION_STATUSES, type SessionSummary } from "../session/model.ts";
import type { SessionManager } from "../session/session-manager.ts";
import { sessionAttributes } from "../session/telemetry.ts";
import { activeSpan } from "../telemetry/record.ts";
import {
  collectExecSnapshot,
  MAX_EXEC_YIELD_TIME_MS,
  MAX_SNAPSHOT_OUTPUT_TOKENS,
  renderExecSnapshotText,
  type ExecSnapshot,
} from "./exec-snapshot.ts";

// The tool surface. Every tool declares its input and output schema; results
// are snake_case projections of the session model. The schemas are zod's mini
// API, whose schemas carry no methods of their own: each of the classic API's
// holds some forty closures, which a server's heap holds for as long as it runs.

/** What the MCP SDK gives a schema's Standard JSON Schema converter. */
type JsonSchemaOptions = Parameters<
  StandardSchemaWithJSON["~standard"]["jsonSchema"]["input"]
>[0];

/** `value`, and every object and array it holds, frozen. */
function frozen<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const entry of Object.values(value)) frozen(entry);
    Object.freeze(value);
  }
  return value;
}

/**
 * `schema` with its JSON Schema under `~standard`, where the MCP SDK reads a
 * tool's (Standard JSON Schema), converted with the options it is given as
 * zod's classic API converts them: the classic API puts this on every
 * schema, its mini API on none.
 *
 * The SDK converts a tool's schemas as each server registers the tool, and
 * again as each client lists the tools, with a target and no other options:
 * so the JSON Schema for each target is made once, frozen, and shared by
 * every server, where a server for each MCP session made its own as it
 * started. One asked for with options of zod's, which may hold functions no
 * key compares, is made anew.
 */
function withJsonSchema<T extends z.ZodMiniType>(
  schema: T,
): T & StandardSchemaWithJSON<z.input<T>, z.output<T>> {
  const converted = (io: "input" | "output") => {
    const byTarget = new Map<string, Record<string, unknown>>();
    return ({ target, libraryOptions }: JsonSchemaOptions) => {
      if (libraryOptions !== undefined) {
        return z.toJSONSchema(schema, {
          ...(libraryOptions as ToJSONSchemaParams),
          target,
          io,
        });
      }
      let json = byTarget.get(target);
      if (json === undefined) {
        json = frozen(z.toJSONSchema(schema, { target, io }));
        byTarget.set(target, json);
      }
      return json;
    };
  };
  Object.assign(schema["~standard"], {
    jsonSchema: { input: converted("input"), output: converted("output") },
  });
  return schema as T & StandardSchemaWithJSON<z.input<T>, z.output<T>>;
}

/** `schema` described as `description`, in its JSON Schema. */
function described<T extends z.ZodMiniType>(schema: T, description: string): T {
  return schema.check(z.describe(description));
}

const RuntimeIdSchema = z.enum(RUNTIME_IDS);
const IdSchema = z.string().check(z.regex(SAFE_PERSISTED_ID_PATTERN));
const SessionIdSchema = IdSchema.check(
  z.describe("Identifier of the Bayma session."),
);
const SequenceSchema = z
  .number()
  .check(z.int(), z.positive(), z.lte(Number.MAX_SAFE_INTEGER));
const NonNegativeSchema = z.number().check(z.nonnegative());

const SessionSummarySchema = z.strictObject({
  session_id: IdSchema,
  runtime: z.optional(RuntimeIdSchema),
  title: z.string(),
  cwd: z.string().check(z.minLength(1)),
  status: z.enum(SESSION_STATUSES),
  quarantine_reason: z.optional(z.string()),
  created_at_ms: NonNegativeSchema,
  updated_at_ms: NonNegativeSchema,
  controller_actor_id: z.optional(z.string()),
  observer_actor_ids: z.array(z.string()),
  history_length: z.number().check(z.int(), z.nonnegative()),
});
const SessionResultSchema = withJsonSchema(
  z.strictObject({ session: SessionSummarySchema }),
);
const CreatedSessionResultSchema = withJsonSchema(
  z.strictObject({
    session: z.extend(SessionSummarySchema, { runtime: RuntimeIdSchema }),
  }),
);
const ExecSnapshotSchema = withJsonSchema(
  z.strictObject({
    session_id: IdSchema,
    exec_id: IdSchema,
    runtime: RuntimeIdSchema,
    status: z.enum(EXEC_STATUSES),
    done: z.boolean(),
    wall_time_seconds: NonNegativeSchema,
    from_seq: SequenceSchema,
    next_seq: SequenceSchema,
    changed: z.boolean(),
    truncated: z.boolean(),
    original_token_count: z.optional(z.number().check(z.int(), z.positive())),
    stdout_text: z.string(),
    stderr_text: z.string(),
    result_text: z.string(),
    error_text: z.string(),
    images: z.array(
      z.strictObject({
        seq: SequenceSchema,
        mime_type: z.enum(EXEC_IMAGE_MIME_TYPES),
        uri: z.string(),
      }),
    ),
    notice: z.optional(z.string()),
  }),
);

const YieldTimeSchema = z.optional(
  z.number().check(z.int(), z.nonnegative(), z.lte(MAX_EXEC_YIELD_TIME_MS)),
);
const MaxOutputTokensSchema = z.optional(
  z.number().check(z.int(), z.positive(), z.lte(MAX_SNAPSHOT_OUTPUT_TOKENS)),
);
const TerminalSizeSchema = z
  .number()
  .check(z.int(), z.positive(), z.lte(65_535));

/**
 * Each tool's input and output schemas for a server that hosts `runtimeIds`
 * and answers with snapshots of `snapshotTokenLimit` tokens by default.
 */
function buildToolSchemas(
  runtimeIds: readonly RuntimeId[],
  snapshotTokenLimit: number,
) {
  // Only runtimes this server hosts can be selected; a restored session may
  // still name another, which the projections above admit.
  const [first, ...rest] = runtimeIds;
  const HostedRuntimeSchema = z.enum([first!, ...rest]);
  const sessionOnly = {
    input: withJsonSchema(z.strictObject({ session_id: SessionIdSchema })),
    output: SessionResultSchema,
  };
  return {
    "session.create": {
      input: withJsonSchema(
        z.strictObject({
          runtime: described(
            HostedRuntimeSchema,
            "Language runtime for the new session. The selected runtime is fixed for the lifetime of the session.",
          ),
          title: described(
            z.string(),
            "Human-readable label for the session. This appears in resource names and client UIs.",
          ),
          cwd: described(
            z.string().check(z.minLength(1)),
            "Working directory for the session. Relative paths, imports, packages, modules, script references, and local dependencies resolve from this directory according to the selected runtime.",
          ),
          role: described(
            z.optional(z.enum(["controller", "observer"])),
            "Use controller to execute code and mutate session state. Use observer for read-only access.",
          ),
        }),
      ),
      output: CreatedSessionResultSchema,
    },
    "session.acquire_controller": sessionOnly,
    "session.release_controller": sessionOnly,
    exec: {
      input: withJsonSchema(
        z.strictObject({
          session_id: described(
            SessionIdSchema,
            "Identifier of the Bayma session in which to execute the code.",
          ),
          code: described(
            z.string(),
            "Source code to execute in the session's selected language runtime. Provide raw source text without Markdown code fences.",
          ),
          yield_time_ms: described(
            YieldTimeSchema,
            "How long to wait for inline output before yielding. Defaults to 10000 ms.",
          ),
          max_output_tokens: described(
            MaxOutputTokensSchema,
            `Output token budget for this exec call. Defaults to ${snapshotTokenLimit} tokens.`,
          ),
        }),
      ),
      output: ExecSnapshotSchema,
    },
    wait: {
      input: withJsonSchema(
        z.strictObject({
          session_id: described(
            SessionIdSchema,
            "Identifier of the session that owns the running exec.",
          ),
          exec_id: described(
            IdSchema,
            "Identifier of the running exec to resume.",
          ),
          from_seq: described(
            z.optional(z.number().check(z.int(), z.positive())),
            "First output sequence number to return. Use next_seq from the preceding exec or wait result.",
          ),
          yield_time_ms: described(
            YieldTimeSchema,
            "How long to wait for more output before yielding again. Defaults to 10000 ms.",
          ),
          max_output_tokens: described(
            MaxOutputTokensSchema,
            `Output token budget for this wait call. Defaults to ${snapshotTokenLimit} tokens.`,
          ),
        }),
      ),
      output: ExecSnapshotSchema,
    },
    "session.interrupt": sessionOnly,
    "session.resize": {
      input: withJsonSchema(
        z.strictObject({
          session_id: SessionIdSchema,
          cols: described(TerminalSizeSchema, "Terminal width in columns."),
          rows: described(TerminalSizeSchema, "Terminal height in rows."),
        }),
      ),
      output: SessionResultSchema,
    },
    "session.close": sessionOnly,
  };
}

type ToolSchemas = ReturnType<typeof buildToolSchemas>;

let builtToolSchemas:
  { readonly key: string; readonly schemas: ToolSchemas } | undefined;

/**
 * Each tool's schemas, built once for every server of the process, as each
 * hosts the same runtimes with the same token limit; servers share them and
 * change none, so a server for each MCP session adds none to the heap.
 */
export function toolSchemas(
  runtimeIds: readonly RuntimeId[],
  snapshotTokenLimit: number,
): ToolSchemas {
  const key = JSON.stringify([runtimeIds, snapshotTokenLimit]);
  if (builtToolSchemas?.key !== key) {
    builtToolSchemas = {
      key,
      schemas: buildToolSchemas(runtimeIds, snapshotTokenLimit),
    };
  }
  return builtToolSchemas.schemas;
}

const MUTATING = {
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: false,
} as const;
const READ_ONLY = {
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
} as const;

interface ToolContext {
  sessionId?: string;
}

/**
 * Names the session, and the exec, a call concerns on the span of its
 * request (mcp/telemetry.ts).
 */
function concerns(
  session: { sessionId: string; runtimeId?: string },
  execId?: string,
): void {
  activeSpan().setAttributes({
    ...sessionAttributes(session),
    ...(execId ? { "bayma.exec.id": execId } : {}),
  });
}

function projectSession(session: SessionSummary) {
  return {
    session_id: session.sessionId,
    runtime: session.runtimeId,
    title: session.title,
    cwd: session.cwd,
    status: session.status,
    quarantine_reason: session.quarantineReason,
    created_at_ms: session.createdAtMs,
    updated_at_ms: session.updatedAtMs,
    controller_actor_id: session.controllerActorId,
    observer_actor_ids: session.observerActorIds,
    history_length: session.historyLength,
  };
}

function sessionResult(session: SessionSummary) {
  const value = { session: projectSession(session) };
  return {
    content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }],
    structuredContent: value,
  };
}

/** A snapshot's text, then each image the exec showed, for the model to see. */
async function execSnapshotResult(
  manager: SessionManager,
  snapshot: ExecSnapshot,
) {
  const images = await Promise.all(
    snapshot.images.map(async ({ seq, mime_type }) => {
      const { bytes } = await manager.execImage(
        snapshot.session_id,
        snapshot.exec_id,
        seq,
      );
      return {
        type: "image" as const,
        data: Buffer.from(bytes).toString("base64"),
        mimeType: mime_type,
      };
    }),
  );
  return {
    content: [
      { type: "text" as const, text: renderExecSnapshotText(snapshot) },
      ...images,
    ],
    structuredContent: { ...snapshot },
  };
}

export function registerMcpTools(
  server: McpServer,
  manager: SessionManager,
  resolveActorId: (context: ToolContext) => string,
  snapshotTokenLimit: number,
): void {
  const schemas = toolSchemas(manager.runtimeIds(), snapshotTokenLimit);

  server.registerTool(
    "session.create",
    {
      title: "Create Session",
      description:
        "Start a long-lived Bayma session in exactly one language runtime. The selected runtime is fixed for the lifetime of the session.",
      inputSchema: schemas["session.create"].input,
      outputSchema: schemas["session.create"].output,
      annotations: MUTATING,
    },
    async ({ runtime, title, cwd, role }, context) => {
      const session = await manager.create(
        resolveActorId(context),
        title,
        cwd,
        role ?? "controller",
        runtime,
      );
      concerns(session);
      return sessionResult(session);
    },
  );

  server.registerTool(
    "session.acquire_controller",
    {
      title: "Acquire Session Control",
      description:
        "Take exclusive control of a known session so this client can execute code, interrupt, resize, recover, or close it. Succeeds when the session has no controller, or its controller's client has no connection open, as when that client exited or reconnected as a new client; if that client lost its connections only moments ago, waits the few seconds it has to reconnect before taking over. Fails while another connected client controls it.",
      inputSchema: schemas["session.acquire_controller"].input,
      outputSchema: schemas["session.acquire_controller"].output,
      annotations: READ_ONLY,
    },
    async ({ session_id }, context) => {
      concerns({ sessionId: session_id });
      return sessionResult(
        await manager.attach(session_id, resolveActorId(context), "controller"),
      );
    },
  );

  server.registerTool(
    "session.release_controller",
    {
      title: "Release Session Control",
      description:
        "Release exclusive control while keeping the session available for reconnect or observation.",
      inputSchema: schemas["session.release_controller"].input,
      outputSchema: schemas["session.release_controller"].output,
      annotations: READ_ONLY,
    },
    async ({ session_id }, context) => {
      concerns({ sessionId: session_id });
      return sessionResult(
        await manager.detach(session_id, resolveActorId(context)),
      );
    },
  );

  server.registerTool(
    "exec",
    {
      title: "Execute In Session",
      description: [
        "Run code in a persistent Bayma session.",
        "- Evaluates the provided source in the session's selected language runtime.",
        "- State from previous exec calls in the same live session remains available.",
        "- The code field contains raw source text. Do not include Markdown code fences.",
        "- yield_time_ms asks exec to wait for an inline first snapshot. Defaults to 10000 ms.",
        `- max_output_tokens sets the approximate content-token budget for returned output. Defaults to ${snapshotTokenLimit} tokens.`,
        "- Images the code shows with its runtime's image helper follow the text as image content.",
        "- If the result has done: false, use wait with its session_id, exec_id, and next_seq.",
      ].join("\n"),
      inputSchema: schemas["exec"].input,
      outputSchema: schemas["exec"].output,
      annotations: {
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async ({ session_id, code, yield_time_ms, max_output_tokens }, context) => {
      concerns({ sessionId: session_id });
      const { execId } = await manager.submitExec(
        session_id,
        resolveActorId(context),
        code,
      );
      concerns({ sessionId: session_id }, execId);
      return execSnapshotResult(
        manager,
        await collectExecSnapshot(manager, session_id, execId, {
          fromSeq: 1,
          yieldTimeMs: yield_time_ms,
          maxOutputTokens: max_output_tokens ?? snapshotTokenLimit,
          defaultMaxOutputTokens: snapshotTokenLimit,
        }),
      );
    },
  );

  server.registerTool(
    "wait",
    {
      title: "Wait For Execution",
      description: [
        "Waits on a yielded exec and returns new output or completion.",
        "- Use wait only after exec returns done: false.",
        "- session_id and exec_id identify the running execution to resume.",
        "- from_seq selects the first output sequence to return. Use next_seq from the preceding snapshot.",
        "- yield_time_ms controls how long to wait for more output before yielding again. Defaults to 10000 ms.",
        `- max_output_tokens limits how much output this wait call returns. Defaults to ${snapshotTokenLimit} tokens.`,
        "- wait returns only output at or after from_seq, or the terminal result when execution finishes.",
        "- If execution is still running, wait may yield again with the same session_id and exec_id.",
      ].join("\n"),
      inputSchema: schemas["wait"].input,
      outputSchema: schemas["wait"].output,
      annotations: READ_ONLY,
    },
    async ({
      session_id,
      exec_id,
      from_seq,
      yield_time_ms,
      max_output_tokens,
    }) => {
      concerns({ sessionId: session_id }, exec_id);
      return execSnapshotResult(
        manager,
        await collectExecSnapshot(manager, session_id, exec_id, {
          fromSeq: from_seq,
          yieldTimeMs: yield_time_ms,
          maxOutputTokens: max_output_tokens ?? snapshotTokenLimit,
          defaultMaxOutputTokens: snapshotTokenLimit,
        }),
      );
    },
  );

  server.registerTool(
    "session.interrupt",
    {
      title: "Interrupt Execution",
      description:
        "Try a soft interrupt first. Bayma may recycle the selected language runtime if needed to recover a stuck session.",
      inputSchema: schemas["session.interrupt"].input,
      outputSchema: schemas["session.interrupt"].output,
      annotations: MUTATING,
    },
    async ({ session_id }, context) => {
      concerns({ sessionId: session_id });
      return sessionResult(
        await manager.interrupt(session_id, resolveActorId(context)),
      );
    },
  );

  server.registerTool(
    "session.resize",
    {
      title: "Resize Session Terminal",
      description:
        "Update the terminal size for a session when output depends on PTY dimensions.",
      inputSchema: schemas["session.resize"].input,
      outputSchema: schemas["session.resize"].output,
      annotations: READ_ONLY,
    },
    async ({ session_id, cols, rows }, context) => {
      concerns({ sessionId: session_id });
      return sessionResult(
        await manager.resize(session_id, resolveActorId(context), cols, rows),
      );
    },
  );

  server.registerTool(
    "session.close",
    {
      title: "Close Session",
      description:
        "Permanently close the session and discard its live language state, persisted checkpoint, runtime scratch state, and execution history.",
      inputSchema: schemas["session.close"].input,
      outputSchema: schemas["session.close"].output,
      annotations: MUTATING,
    },
    async ({ session_id }, context) => {
      concerns({ sessionId: session_id });
      return sessionResult(
        await manager.close(session_id, resolveActorId(context)),
      );
    },
  );
}
