/**
 * The requests a client sends, as OpenTelemetry's semantic conventions for MCP describe them: a
 * server span for each, and how long each took.
 * https://github.com/open-telemetry/semantic-conventions-genai/blob/main/docs/gen-ai/mcp.md
 *
 * A request continues the trace its client propagated: in its params' _meta, as the specification
 * has it (SEP-414), or else, over HTTP, in a `traceparent` header. One that carries neither starts a
 * trace of its own.
 */
import { STATUS } from "@bayma/telemetry";
import {
  isJSONRPCErrorResponse,
  isJSONRPCRequest,
  isJSONRPCResultResponse,
  type JSONRPCMessage,
  type JSONRPCRequest,
  type MessageExtraInfo,
  TRACEPARENT_META_KEY,
  type Transport,
} from "@modelcontextprotocol/server";
import {
  Clock,
  Context,
  Effect,
  Exit,
  Metric,
  Option,
  Predicate,
  type Tracer,
} from "effect";
import { Headers, HttpTraceContext } from "effect/http";

type Labels = Readonly<Record<string, string>>;

/** Seconds, as the conventions advise for MCP's durations. */
const SECONDS = [
  0.01, 0.02, 0.05, 0.1, 0.2, 0.5, 1, 2, 5, 10, 30, 60, 120, 300,
];

const operationDuration = Metric.histogram("mcp.server.operation.duration", {
  description: "How long bayma took to answer an MCP request.",
  boundaries: SECONDS,
  attributes: { unit: "s" },
});
const sessionDuration = Metric.histogram("mcp.server.session.duration", {
  description: "How long an MCP client's connection to bayma lasted.",
  boundaries: SECONDS,
  attributes: { unit: "s" },
});

/**
 * The errors that are the client's to fix, which the conventions do not count as the server's
 * failures: a malformed message, an unknown method, invalid params, or a resource there is not.
 */
const CLIENT_ERROR_CODES = new Set([
  -32_700, -32_600, -32_601, -32_602, -32_002,
]);

/** How a transport carries messages: over a pipe (stdio) or TCP (HTTP). */
export type NetworkTransport = "pipe" | "tcp";

/** The trace a request continues. */
const propagated = (
  { params }: JSONRPCRequest,
  extra: MessageExtraInfo | undefined,
): Option.Option<Tracer.AnySpan> => {
  const given =
    // eslint-disable-next-line no-underscore-dangle -- the protocol's name for it
    params?._meta?.[TRACEPARENT_META_KEY] ??
    extra?.request?.headers.get("traceparent");
  return typeof given === "string"
    ? HttpTraceContext.w3c(Headers.fromInput({ traceparent: given }))
    : Option.none();
};

const textIn = (
  params: JSONRPCRequest["params"],
  key: string,
): string | undefined => {
  const value = Predicate.hasProperty(params, key) ? params[key] : undefined;
  return typeof value === "string" ? value : undefined;
};

/** What a request is, in the conventions' attributes: its span's, and its metric's. */
const described = (
  request: JSONRPCRequest,
  sessionId: string | undefined,
  network: NetworkTransport,
): {
  readonly name: string;
  readonly span: Labels;
  readonly metric: Labels;
} => {
  const { method, id, params } = request;
  const metric = { "mcp.method.name": method, "network.transport": network };
  const span = {
    ...metric,
    "jsonrpc.request.id": String(id),
    ...(sessionId !== undefined && { "mcp.session.id": sessionId }),
  };
  const tool = method === "tools/call" ? textIn(params, "name") : undefined;
  if (tool !== undefined) {
    const called = { "gen_ai.tool.name": tool };
    return {
      name: `tools/call ${tool}`,
      span: { ...span, ...called, "gen_ai.operation.name": "execute_tool" },
      metric: { ...metric, ...called },
    };
  }
  const uri = method === "resources/read" ? textIn(params, "uri") : undefined;
  return {
    name: method,
    span: uri === undefined ? span : { ...span, "mcp.resource.uri": uri },
    metric,
  };
};

/** What error a response carries, and whether the server failed. */
const outcomeOf = (
  message: JSONRPCMessage,
): { readonly labels: Labels; readonly failed: boolean } => {
  if (isJSONRPCErrorResponse(message)) {
    const code = String(message.error.code);
    return {
      labels: { "error.type": code, "rpc.response.status_code": code },
      failed: !CLIENT_ERROR_CODES.has(message.error.code),
    };
  }
  return isJSONRPCResultResponse(message) &&
    Predicate.hasProperty(message.result, "isError") &&
    message.result.isError === true
    ? { labels: { "error.type": "tool_error" }, failed: true }
    : { labels: {}, failed: false };
};

interface Pending {
  readonly span: Tracer.Span;
  readonly metric: Labels;
  readonly startedAt: bigint;
}

const secondsBetween = (from: bigint, to: bigint): number =>
  Number(to - from) / 1e9;

/** The spans of the requests a connection carries, by their ids. */
export interface Requests {
  readonly spanOf: (id: JSONRPCRequest["id"]) => Option.Option<Tracer.Span>;
}

/**
 * Records the requests `transport` carries, and how long each and the connection took. It wraps the
 * handlers a server installs as it connects, as the transport is started, so it is called before the
 * server connects.
 */
export const recordRequests = (
  transport: Transport,
  network: NetworkTransport,
): Effect.Effect<Requests> =>
  Effect.gen(function* () {
    const services = yield* Effect.context();
    const tracer = yield* Effect.tracer;
    const clock = yield* Clock.Clock;
    const openedAt = clock.currentTimeNanosUnsafe();
    const pending = new Map<JSONRPCRequest["id"], Pending>();

    const begin = (
      message: JSONRPCRequest,
      extra: MessageExtraInfo | undefined,
    ): void => {
      const { name, span, metric } = described(
        message,
        transport.sessionId,
        network,
      );
      const parent = propagated(message, extra);
      const startedAt = clock.currentTimeNanosUnsafe();
      const started = tracer.span({
        name,
        parent,
        annotations: Context.empty(),
        links: [],
        startTime: startedAt,
        kind: "server",
        root: Option.isNone(parent),
        sampled: Option.match(parent, {
          onNone: () => true,
          onSome: ({ sampled }) => sampled,
        }),
      });
      for (const [key, value] of Object.entries(span)) {
        started.attribute(key, value);
      }
      pending.set(message.id, { span: started, metric, startedAt });
    };
    const finish = (
      { span, metric, startedAt }: Pending,
      labels: Labels,
      failed: boolean,
    ): void => {
      const endedAt = clock.currentTimeNanosUnsafe();
      for (const [key, value] of Object.entries(labels)) {
        span.attribute(key, value);
      }
      if (failed) {
        span.attribute(STATUS, "ERROR");
      }
      span.end(endedAt, Exit.void);
      Metric.withAttributes(operationDuration, {
        ...metric,
        ...labels,
      }).updateUnsafe(secondsBetween(startedAt, endedAt), services);
    };

    const ended = (): void => {
      for (const request of pending.values()) {
        finish(request, {}, false);
      }
      pending.clear();
      Metric.withAttributes(sessionDuration, {
        "network.transport": network,
      }).updateUnsafe(
        secondsBetween(openedAt, clock.currentTimeNanosUnsafe()),
        services,
      );
    };
    const start = transport.start.bind(transport);
    transport.start = async () => {
      const { onmessage, onclose } = transport;
      // eslint-disable-next-line unicorn/prefer-add-event-listener -- a transport has no other way to be listened to
      transport.onmessage = (message, extra) => {
        if (isJSONRPCRequest(message)) {
          begin(message, extra);
        }
        onmessage?.(message, extra);
      };
      // eslint-disable-next-line unicorn/prefer-add-event-listener -- as above
      transport.onclose = () => {
        ended();
        onclose?.();
      };
      await start();
    };
    const send = transport.send.bind(transport);
    transport.send = async (message, options) => {
      if (
        (isJSONRPCResultResponse(message) || isJSONRPCErrorResponse(message)) &&
        message.id !== undefined
      ) {
        const request = pending.get(message.id);
        if (request !== undefined) {
          pending.delete(message.id);
          const { labels, failed } = outcomeOf(message);
          finish(request, labels, failed);
        }
      }
      await send(message, options);
    };
    return {
      spanOf: (id) =>
        Option.map(Option.fromUndefinedOr(pending.get(id)), ({ span }) => span),
    };
  });
