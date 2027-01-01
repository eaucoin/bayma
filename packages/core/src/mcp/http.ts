import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { Buffer } from "node:buffer";
import http from "node:http";
import { finished } from "node:stream";
import {
  localhostHostValidation,
  localhostOriginValidation,
  NodeStreamableHTTPServerTransport,
} from "@modelcontextprotocol/node";
import { isInitializeRequest } from "@modelcontextprotocol/server";
import { aggregateFailure, failureDetail } from "@bayma/core/failure";
import type { RuntimeAdapter } from "../runtime/adapter.ts";
import type { ToolbeltInstall } from "../runtime/toolbelt.ts";
import { createEngine } from "../engine.ts";
import type {
  RuntimeMemoryBudget,
  SessionManagerOptions,
} from "../session/session-manager.ts";
import { createMcpApplication, type McpApplication } from "./application.ts";
import { createModelSurface } from "./model-surface.ts";
import { SubscribedResourceUpdatePublisher } from "./events.ts";
import { shutdownAndExit } from "./shutdown.ts";
import { createOpaqueId } from "../ids.ts";
import { validateSnapshotTokenLimit } from "./exec-snapshot.ts";
import { traceMcpTransport } from "./telemetry.ts";
import { report, SeverityNumber } from "../telemetry/record.ts";
import {
  restoreSandboxServer,
  saveSandboxServer,
  serveSandboxHook,
} from "./sandbox-hook.ts";
import { HeldStop } from "./held-stop.ts";
import { readTokenFile } from "../token-file.ts";
import {
  keepAliveRunning,
  resumesWithin,
  runningTimeout,
  sandboxSaved,
  type RunningTimeout,
} from "../sandbox.ts";

export interface McpHttpConfig extends Pick<
  SessionManagerOptions,
  "resolveCreatePolicy"
> {
  host: string;
  port: number;
  path: string;
  stateDir: string;
  maxSessions: number;
  warnUsagePercent: number;
  snapshotTokenLimit: number;
  defaultCols: number;
  defaultRows: number;
  /** The runtime memory budget, as SessionManagerOptions.runtimeMemoryBudget says. */
  runtimeMemoryBudget?: RuntimeMemoryBudget;
  /** As SessionManagerOptions.checkpointReuse says. */
  checkpointReuse?: boolean;
  /** How long a client session with no request or stream open stays open. */
  clientIdleTimeoutMs: number;
  /**
   * How often a client holding a stream open is pinged, and how long it has
   * to answer before its MCP session is closed: CLIENT_PING_MS unless given.
   */
  clientPingMs?: number;
  /**
   * How long a client's connection is kept open idle for its next request:
   * KEEP_ALIVE_MS unless given.
   */
  keepAliveMs?: number;
  /**
   * When given, every request must carry the token this file holds as
   * `Authorization: Bearer`. The file is read as the server starts, and
   * again as its sandbox is restored, for a restored server to answer its
   * new host's token alone.
   */
  tokenFile?: string;
  /** The toolbelt's install, which the server stops as it shuts down. */
  toolbelt?: ToolbeltInstall;
  /**
   * How long a SIGTERM's stop is held for a save of the sandbox, as a host
   * that ends the sandbox's pod saves it first (HeldStop): none unless given.
   */
  stopWaitMs?: number;
}

interface HttpClientSession {
  application: McpApplication;
  transport: NodeStreamableHTTPServerTransport;
  updates: SubscribedResourceUpdatePublisher;
  /** Count this response as the client's open connection until it ends. */
  track: (response: http.ServerResponse) => void;
  /** Count this response as the client's stream of the server's messages, which it is pinged on, until it ends. */
  trackStream: (response: http.ServerResponse) => void;
  /** Whether the client has a connection open, or had one a moment ago. */
  live: () => boolean;
  /** How long until a client with no connection open is no longer live; 0 when it has one. */
  reconnectWindowMs: () => number;
  /**
   * Restarts the client's reconnect grace and idle timeout from now, as if
   * its last connection had just ended, unless it has one open.
   */
  restartTimers: () => void;
  close: () => Promise<void>;
}

const MAX_MCP_HTTP_BODY_BYTES = 8 * 1024 * 1024;
const MAX_TIMER_DELAY_MS = 2_147_483_647;
// A connected client holds a stream open for its whole MCP session, as Claude
// Code and Codex do, and so stays live however long it idles. A client stays
// live this long after its last connection ends, to reopen a dropped stream;
// after that, its controller leases can be taken over, as when its process
// was replaced or its connections were lost to a sandbox's restore.
const CLIENT_RECONNECT_GRACE_MS = 10_000;
// A client's stream open counts as the client alive only while the client
// answers: one whose process went on holding it but no longer reads it, as a
// client does that took up a new MCP session without ending the old, or whose
// connection is held open by a proxy past the client's end, would hold its
// controller leases for ever. So a client holding a stream open is pinged on
// it this often, and its MCP session closed, its leases with it, where it
// has not answered in as long again: within twice this of its going. A ping
// out as any of the client's streams ends, as a proxy's recycling, a dropped
// connection or a restore ends one, counts for nothing, and the stream open
// next is pinged anew. A timeout runs only after what had come by its end is
// read (runningTimeout), so an answer that came while the server's event
// loop stalled is read first, and a stall alone closes no client that
// answered.
const CLIENT_PING_MS = 30_000;
// A client's connection is kept open idle this long for its next request, as
// a host's proxy keeps its connections to the server open across the gaps
// between an agent's turns: a new connection into a sandbox costs a request
// more than one kept, and node:http's five seconds would close it between most
// turns. node:http counts its headers timeout only from a request's first byte,
// never the idle time before it, so that stays as it has it. A save that
// ends the sandbox ends the idle connections whatever this is (the sandbox
// hook's `ending`), and keepAliveRunning closes one past this only once what
// came on it is read.
const KEEP_ALIVE_MS = 600_000;
// node:http times a connection kept alive for a second more than its keep-alive
// timeout, on a timer that holds no longer than MAX_TIMER_DELAY_MS.
const MAX_KEEP_ALIVE_MS = MAX_TIMER_DELAY_MS - 1_000;
const HTTP_ACTOR_ID_PREFIX = "actor_mcp_http_";
// The longest a request waits for a saved server to run on, of the time it
// runs: long enough for a restored sandbox's hook to reach it.
const REQUEST_HOLD_MS = 10_000;
// Where a host that runs bayma asks whether it has execs to run, to release
// it once it has none: a GET answers the server's ExecActivity as JSON.
const STATUS_PATH = "/status";
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost"]);

/**
 * Whether a request carries the bearer token `tokenFile` holds. Digests are
 * compared, so the comparison takes the same time whatever the token's
 * length or contents.
 */
function bearerAuthorization(
  tokenFile: string,
): (request: http.IncomingMessage) => boolean {
  const token = readTokenFile(tokenFile, "MCP HTTP bearer token");
  const digest = (value: string) => createHash("sha256").update(value).digest();
  const expected = digest(`Bearer ${token}`);
  return (request) => {
    const header = request.headers.authorization;
    return (
      typeof header === "string" && timingSafeEqual(digest(header), expected)
    );
  };
}

/** An MCP session's id, as the server makes one: a UUID. */
const MCP_SESSION_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

class HttpRequestError extends Error {
  readonly statusCode: number;
  readonly rpcCode: number;

  constructor(statusCode: number, rpcCode: number, message: string) {
    super(message);
    this.statusCode = statusCode;
    this.rpcCode = rpcCode;
  }
}

function sendJson(
  response: http.ServerResponse,
  statusCode: number,
  body: { jsonrpc: "2.0"; error: { code: number; message: string }; id: null },
): void {
  if (response.headersSent) return;
  response.statusCode = statusCode;
  response.setHeader("content-type", "application/json");
  response.end(JSON.stringify(body));
}

async function readJsonBody(request: http.IncomingMessage): Promise<unknown> {
  const contentLength = request.headers["content-length"];
  let requestError: HttpRequestError | undefined;
  if (
    contentLength !== undefined &&
    (!/^\d+$/.test(contentLength) ||
      !Number.isSafeInteger(Number(contentLength)))
  ) {
    requestError = new HttpRequestError(
      400,
      -32600,
      "invalid content-length header",
    );
  }
  if (contentLength && Number(contentLength) > MAX_MCP_HTTP_BODY_BYTES) {
    requestError = new HttpRequestError(
      413,
      -32001,
      `MCP request body exceeds ${MAX_MCP_HTTP_BODY_BYTES} bytes`,
    );
  }
  const chunks: Buffer[] = [];
  let byteLength = 0;
  for await (const chunk of request) {
    if (requestError) continue;
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    byteLength += bytes.length;
    if (byteLength > MAX_MCP_HTTP_BODY_BYTES) {
      chunks.length = 0;
      requestError = new HttpRequestError(
        413,
        -32001,
        `MCP request body exceeds ${MAX_MCP_HTTP_BODY_BYTES} bytes`,
      );
      continue;
    }
    chunks.push(bytes);
  }
  if (requestError) throw requestError;
  if (chunks.length === 0) return undefined;
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpRequestError(400, -32700, "invalid JSON request body");
  }
}

export async function serveMcpHttp(
  adapters: readonly RuntimeAdapter[],
  config: McpHttpConfig,
): Promise<never> {
  validateSnapshotTokenLimit(config.snapshotTokenLimit);
  if (
    !Number.isSafeInteger(config.port) ||
    config.port < 0 ||
    config.port > 65_535
  ) {
    throw new Error("MCP HTTP port must be an integer between 0 and 65535");
  }
  if (!config.host.trim()) {
    throw new Error("MCP HTTP host must not be empty");
  }
  const configuredPath = new URL(config.path, "http://bayma.invalid");
  if (
    !config.path.startsWith("/") ||
    configuredPath.pathname !== config.path ||
    configuredPath.search ||
    configuredPath.hash
  ) {
    throw new Error("MCP HTTP path must be one absolute URL pathname");
  }
  if (config.path === STATUS_PATH) {
    throw new Error(`MCP HTTP path must not be ${STATUS_PATH}`);
  }
  if (
    !Number.isSafeInteger(config.clientIdleTimeoutMs) ||
    config.clientIdleTimeoutMs < 1 ||
    config.clientIdleTimeoutMs > MAX_TIMER_DELAY_MS
  ) {
    throw new Error(
      `MCP HTTP client idle timeout must be an integer between 1 and ${MAX_TIMER_DELAY_MS} ms`,
    );
  }
  const clientPingMs = config.clientPingMs ?? CLIENT_PING_MS;
  if (
    !Number.isSafeInteger(clientPingMs) ||
    clientPingMs < 1 ||
    clientPingMs > MAX_TIMER_DELAY_MS
  ) {
    throw new Error(
      `MCP HTTP client ping interval must be an integer between 1 and ${MAX_TIMER_DELAY_MS} ms`,
    );
  }
  const keepAliveMs = config.keepAliveMs ?? KEEP_ALIVE_MS;
  if (
    !Number.isSafeInteger(keepAliveMs) ||
    keepAliveMs < 1 ||
    keepAliveMs > MAX_KEEP_ALIVE_MS
  ) {
    throw new Error(
      `MCP HTTP keep-alive timeout must be an integer between 1 and ${MAX_KEEP_ALIVE_MS} ms`,
    );
  }
  const stopWaitMs = config.stopWaitMs ?? 0;
  if (
    !Number.isSafeInteger(stopWaitMs) ||
    stopWaitMs < 0 ||
    stopWaitMs > MAX_TIMER_DELAY_MS
  ) {
    throw new Error(
      `MCP HTTP stop wait must be an integer between 0 and ${MAX_TIMER_DELAY_MS} ms`,
    );
  }
  const { tokenFile } = config;
  let authorizeRequest =
    tokenFile === undefined ? undefined : bearerAuthorization(tokenFile);

  const sessions = new Map<string, HttpClientSession>();
  const httpClientSession = (actorId: string): HttpClientSession | undefined =>
    actorId.startsWith(HTTP_ACTOR_ID_PREFIX)
      ? sessions.get(actorId.slice(HTTP_ACTOR_ID_PREFIX.length))
      : undefined;

  const engine = await createEngine(
    adapters,
    {
      stateDir: config.stateDir,
      maxSessions: config.maxSessions,
      warnUsagePercent: config.warnUsagePercent,
      defaultCols: config.defaultCols,
      defaultRows: config.defaultRows,
      runtimeMemoryBudget: config.runtimeMemoryBudget,
      checkpointReuse: config.checkpointReuse,
      resolveCreatePolicy: config.resolveCreatePolicy,
      isActorLive: (actorId) => httpClientSession(actorId)?.live() ?? false,
      actorReconnectWindowMs: (actorId) =>
        httpClientSession(actorId)?.reconnectWindowMs() ?? 0,
    },
    (envelope) => {
      for (const session of sessions.values()) {
        session.updates.publish(envelope.event);
      }
    },
  );
  const { manager } = engine;
  const modelSurface = createModelSurface(
    engine.registry,
    config.snapshotTokenLimit,
  );

  // A loopback server refuses requests whose Host or Origin is not local, so
  // a browser page cannot reach it through DNS rebinding.
  const guardLoopbackRequest = LOOPBACK_HOSTS.has(config.host.toLowerCase())
    ? (() => {
        const validateHost = localhostHostValidation();
        const validateOrigin = localhostOriginValidation();
        return (request: http.IncomingMessage, response: http.ServerResponse) =>
          validateHost(request, response) && validateOrigin(request, response);
      })()
    : undefined;

  const server = http.createServer(async (request, response) => {
    // A restored server runs before it hears of the restore, which may
    // replace its token; while it is saved, a request waits for it to run on,
    // and one it does not in time is to be sent again.
    if (sandboxSaved() && !(await resumesWithin(REQUEST_HOLD_MS))) {
      response.statusCode = 503;
      response.setHeader("Retry-After", "1");
      response.end();
      return;
    }
    if (guardLoopbackRequest && !guardLoopbackRequest(request, response))
      return;
    if (authorizeRequest && !authorizeRequest(request)) {
      // A connection is kept alive for a client the server serves alone: one
      // it refuses holds none of its sockets for KEEP_ALIVE_MS.
      response.statusCode = 401;
      response.setHeader("WWW-Authenticate", "Bearer");
      response.setHeader("Connection", "close");
      response.end();
      return;
    }
    if (!request.url) {
      response.statusCode = 404;
      response.end();
      return;
    }

    let url: URL;
    try {
      // Routing depends only on the request target. The Host header is
      // untrusted input and must not participate in URL parsing.
      url = new URL(request.url, "http://bayma.invalid");
    } catch {
      response.statusCode = 400;
      response.end("invalid request target");
      return;
    }
    if (url.pathname === STATUS_PATH) {
      if (request.method !== "GET") {
        response.statusCode = 405;
        response.setHeader("allow", "GET");
        response.end();
        return;
      }
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify(manager.execActivity()));
      return;
    }
    if (url.pathname !== config.path) {
      response.statusCode = 404;
      response.end();
      return;
    }

    const sessionId = request.headers["mcp-session-id"];
    const headerSessionId =
      typeof sessionId === "string" ? sessionId : undefined;

    try {
      if (request.method === "POST") {
        // A request holds its client's MCP session open from when it comes,
        // not once its body has, which may be past the idle timeout.
        const existing =
          headerSessionId === undefined
            ? undefined
            : sessions.get(headerSessionId);
        existing?.track(response);
        const body = await readJsonBody(request);

        // An initialize may name the MCP session it is to open, as a proxy that
        // answered its client before the server ran does: with an id not in
        // use, of the form the server's own have.
        const opensNamed =
          headerSessionId !== undefined &&
          existing === undefined &&
          MCP_SESSION_ID.test(headerSessionId) &&
          isInitializeRequest(body);
        if (headerSessionId && !opensNamed) {
          if (!existing || sessions.get(headerSessionId) !== existing) {
            sendJson(response, 404, {
              jsonrpc: "2.0",
              error: {
                code: -32004,
                message: "unknown MCP session",
              },
              id: null,
            });
            return;
          }
          await existing.transport.handleRequest(request, response, body);
          return;
        }

        if (!isInitializeRequest(body)) {
          sendJson(response, 400, {
            jsonrpc: "2.0",
            error: {
              code: -32000,
              message: "missing MCP session and initialize request",
            },
            id: null,
          });
          return;
        }

        const pendingActorId = createOpaqueId("actor_mcp_http_pending");
        const actorIdForSession = (sessionId?: string): string =>
          sessionId ? `${HTTP_ACTOR_ID_PREFIX}${sessionId}` : pendingActorId;
        let cleanupPromise: Promise<void> | undefined;
        let openResponses = 0;
        let lastResponseEndedAtMs = 0;
        let idleTimer: RunningTimeout | undefined;
        const closeClientSession = (
          closingSessionId?: string,
        ): Promise<void> => {
          if (!closingSessionId) return Promise.resolve();
          idleTimer?.clear();
          pingTimer?.clear();
          cleanupPromise ??= (async () => {
            sessions.delete(closingSessionId);
            await manager.releaseActor(actorIdForSession(closingSessionId));
          })();
          return cleanupPromise;
        };
        let clientSession: HttpClientSession | undefined;
        const transport = new NodeStreamableHTTPServerTransport({
          sessionIdGenerator: () => {
            if (headerSessionId !== undefined) {
              // Opened meanwhile by another initialize that named it.
              if (sessions.has(headerSessionId)) {
                throw new HttpRequestError(
                  409,
                  -32000,
                  "the MCP session named is open already",
                );
              }
              return headerSessionId;
            }
            while (true) {
              const candidate = randomUUID();
              if (!sessions.has(candidate)) return candidate;
            }
          },
          onsessioninitialized: (initializedSessionId) => {
            if (!clientSession) return;
            sessions.set(initializedSessionId, clientSession);
          },
          onsessionclosed: closeClientSession,
        });
        const application = createMcpApplication(
          manager,
          (context) => actorIdForSession(context.sessionId),
          config.snapshotTokenLimit,
          modelSurface,
        );
        // A client that ends its process without ending its MCP session sends
        // nothing more, so bayma closes a session no request or stream has
        // held open for the idle timeout, as if the client had ended it. Its
        // leases were open to takeover once its reconnect grace ran out.
        const closeIdleClientSession = async (): Promise<void> => {
          const cleanup = await Promise.allSettled([
            application.server.close(),
            closeClientSession(transport.sessionId),
          ]);
          for (const result of cleanup) {
            if (result.status === "rejected") {
              report(
                `Failed to close idle MCP HTTP session: ${failureDetail(result.reason)}`,
              );
            }
          }
        };
        const armIdleTimer = () => {
          if (openResponses > 0 || cleanupPromise) return;
          idleTimer = runningTimeout(
            () => void closeIdleClientSession(),
            config.clientIdleTimeoutMs,
          );
        };
        // Pinged while it holds a stream open, on it, each answer timed by a
        // timeout that, as every one of the server's, waits while it is saved.
        let openStreams = 0;
        let pingTimer: RunningTimeout | undefined;
        // The ping out on the stream, until it is answered, given up on, or
        // voided, as the stream's end voids it.
        let outstanding: AbortController | undefined;
        const pingLater = () => {
          if (pingTimer || outstanding || openStreams === 0 || cleanupPromise)
            return;
          pingTimer = runningTimeout(() => {
            pingTimer = undefined;
            void ping();
          }, clientPingMs);
        };
        const ping = async (): Promise<void> => {
          const voided = new AbortController();
          outstanding = voided;
          const unanswered = new AbortController();
          const answerTimer = runningTimeout(
            () => unanswered.abort(),
            clientPingMs,
          );
          try {
            await application.server.server.request(
              { method: "ping" },
              {
                signal: AbortSignal.any([unanswered.signal, voided.signal]),
                timeout: MAX_TIMER_DELAY_MS,
              },
            );
          } catch {
            // An answer, even of an error, is the client's; none in time is
            // not, and one whose stream ended first is no ping's.
          } finally {
            answerTimer.clear();
            outstanding = undefined;
          }
          if (
            unanswered.signal.aborted &&
            !voided.signal.aborted &&
            openStreams > 0 &&
            !cleanupPromise
          ) {
            report(
              `MCP HTTP client session ${transport.sessionId ?? "(uninitialized)"} answered no ping on its open stream within ${clientPingMs} ms: it is closed, and its controller leases with it`,
            );
            await closeIdleClientSession();
            return;
          }
          pingLater();
        };
        clientSession = {
          application,
          transport,
          updates: new SubscribedResourceUpdatePublisher(
            application.server,
            application.subscriptions,
          ),
          track: (trackedResponse) => {
            idleTimer?.clear();
            openResponses += 1;
            // A response ends when it completes, and when its connection is
            // closed, reset, or fails, however cleanly or not.
            finished(trackedResponse, () => {
              openResponses -= 1;
              lastResponseEndedAtMs = Date.now();
              armIdleTimer();
            });
          },
          trackStream: (trackedResponse) => {
            clientSession!.track(trackedResponse);
            openStreams += 1;
            finished(trackedResponse, () => {
              openStreams -= 1;
              outstanding?.abort();
              if (openStreams > 0) return;
              pingTimer?.clear();
              pingTimer = undefined;
            });
            pingLater();
          },
          // A saved server's clients keep the grace they had, which starts
          // again once it runs on.
          live: () =>
            openResponses > 0 ||
            sandboxSaved() ||
            Date.now() - lastResponseEndedAtMs < CLIENT_RECONNECT_GRACE_MS,
          reconnectWindowMs: () =>
            openResponses > 0
              ? 0
              : sandboxSaved()
                ? CLIENT_RECONNECT_GRACE_MS
                : Math.max(
                    0,
                    lastResponseEndedAtMs +
                      CLIENT_RECONNECT_GRACE_MS -
                      Date.now(),
                  ),
          restartTimers: () => {
            idleTimer?.clear();
            if (openResponses > 0) return;
            lastResponseEndedAtMs = Date.now();
            armIdleTimer();
          },
          close: () => closeClientSession(transport.sessionId),
        };
        clientSession.track(response);

        transport.onclose = () => {
          void closeClientSession(transport.sessionId).catch((error) => {
            report(`Failed to release MCP HTTP actor: ${failureDetail(error)}`);
          });
        };
        application.server.server.onerror = (error) => {
          report(failureDetail(error), {}, SeverityNumber.ERROR);
        };
        try {
          await application.server.connect(transport);
          traceMcpTransport(transport, "tcp");
          await transport.handleRequest(request, response, body);
        } catch (error) {
          const initializedSessionId = transport.sessionId;
          const cleanup = await Promise.allSettled([
            application.server.close(),
            closeClientSession(initializedSessionId),
          ]);
          const cleanupFailures = cleanup.flatMap((result) =>
            result.status === "rejected" ? [result.reason] : [],
          );
          if (cleanupFailures.length > 0) {
            throw aggregateFailure(
              "MCP HTTP initialization failed and cleanup was incomplete",
              [error, ...cleanupFailures],
            );
          }
          throw error;
        }
        return;
      }

      if (request.method === "GET" || request.method === "DELETE") {
        if (!headerSessionId) {
          response.statusCode = 400;
          response.end("missing MCP session");
          return;
        }
        const existing = sessions.get(headerSessionId);
        if (!existing) {
          response.statusCode = 404;
          response.end("unknown MCP session");
          return;
        }
        if (request.method === "GET") existing.trackStream(response);
        else existing.track(response);
        await existing.transport.handleRequest(request, response);
        return;
      }

      response.statusCode = 405;
      response.end();
    } catch (error) {
      const message = failureDetail(error);
      report(message, {}, SeverityNumber.ERROR);
      if (!response.headersSent) {
        const requestError =
          error instanceof HttpRequestError ? error : undefined;
        sendJson(response, requestError?.statusCode ?? 500, {
          jsonrpc: "2.0",
          error: {
            code: requestError?.rpcCode ?? -32603,
            message: requestError?.message ?? "internal server error",
          },
          id: null,
        });
      } else {
        response.end();
      }
    }
  });
  server.keepAliveTimeout = keepAliveMs;
  keepAliveRunning(server);

  // SIGTERM's stop, held for a save of the sandbox where the config says to.
  const heldStop = new HeldStop(stopWaitMs, manager, () => shutdown(0));
  let stopSandboxHook: () => Promise<void>;
  try {
    await new Promise<void>((resolveListen, rejectListen) => {
      const onError = (error: Error) => rejectListen(error);
      server.once("error", onError);
      server.listen(config.port, config.host, () => {
        server.off("error", onError);
        resolveListen();
      });
    });
    stopSandboxHook = await serveSandboxHook(engine.catalogStore.rootDir, {
      stop: heldStop,
      save: (options) => saveSandboxServer(manager, options),
      collect: () => manager.collectGarbage(),
      // Its clients' idle keep-alive connections, which a request answered
      // left open; those carrying one, as an event stream does, are left.
      ending: () => server.closeIdleConnections(),
      restore: async (savedAtMs, stopReason) => {
        restoreSandboxServer(manager, savedAtMs, stopReason);
        try {
          // The restored sandbox may serve another host, with a token of
          // its own; with no token it can read, it lets no request in.
          if (tokenFile !== undefined) {
            try {
              authorizeRequest = bearerAuthorization(tokenFile);
            } catch (error) {
              authorizeRequest = () => false;
              throw error;
            }
          }
        } finally {
          // Clients lost their connections: each has its reconnect grace and
          // idle timeout from now to come back in.
          for (const session of sessions.values()) session.restartTimers();
        }
      },
    });
  } catch (error) {
    const cleanup = await Promise.allSettled([
      new Promise<void>((resolveClose) => server.close(() => resolveClose())),
      engine.shutdown(),
    ]);
    const failures = cleanup.flatMap((result) =>
      result.status === "rejected" ? [result.reason] : [],
    );
    if (failures.length > 0) {
      throw aggregateFailure(
        "MCP HTTP listen failed and engine cleanup was incomplete",
        [error, ...failures],
      );
    }
    throw error;
  }

  let shuttingDown = false;
  const shutdown = (exitCode: number) => {
    if (shuttingDown) return;
    shuttingDown = true;
    shutdownAndExit(async () => {
      const toolbeltStopped = config.toolbelt?.stop();
      // A stopping server keeps no connection for a next request: close
      // ends those idle now, and those each client's stream leaves idle as
      // its session closes are ended once the sessions have closed. One
      // whose response ends later still is closed as node:http's keep-alive
      // allowance runs out, a second on, not KEEP_ALIVE_MS on.
      server.keepAliveTimeout = 1;
      const serverClosed = new Promise<void>((resolveClose, rejectClose) => {
        server.close((error) => {
          if (error) {
            rejectClose(error);
          } else {
            resolveClose();
          }
        });
      });
      const clients = [...sessions.values()];
      sessions.clear();
      const clientsClosed = Promise.allSettled([
        ...clients.map((session) => session.application.server.close()),
        ...clients.map((session) => session.close()),
      ]).then(async (closed) => {
        // Once the streams' ends are read, which ends their responses.
        await new Promise((resolveTurn) => setImmediate(resolveTurn));
        server.closeIdleConnections();
        return closed;
      });
      const cleanup = [
        ...(await Promise.allSettled([serverClosed, stopSandboxHook()])),
        ...(await clientsClosed),
      ];
      const failures = cleanup.flatMap((result) =>
        result.status === "rejected" ? [result.reason] : [],
      );
      try {
        await engine.shutdown();
      } catch (error) {
        failures.push(error);
      }
      await toolbeltStopped;
      if (failures.length > 0) {
        throw aggregateFailure("HTTP MCP shutdown failed", failures);
      }
    }, exitCode);
  };

  server.on("error", (error) => {
    report(
      `MCP HTTP server failed: ${failureDetail(error)}`,
      {},
      SeverityNumber.ERROR,
    );
    shutdown(1);
  });
  process.on("SIGINT", () => shutdown(0));
  process.on("SIGTERM", () => heldStop.begin());

  return new Promise<never>(() => undefined);
}
