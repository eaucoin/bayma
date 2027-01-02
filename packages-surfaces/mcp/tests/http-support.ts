/** A server over HTTP of a test's own, and what is asked of it. */
import { type McpDefinition } from "@bayma/mcp";
import { type ExecActivity } from "@bayma/model";
import { layer as sandboxLayer, Sandbox } from "@bayma/sandbox";
import { Duration, Effect, Option } from "effect";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientRequest,
  type HttpMethod,
} from "effect/http";

import {
  type HttpClients,
  type HttpOptions,
  clientsOf,
  serveHttp,
} from "../src/index.ts";

const OFFERED: McpDefinition = {
  name: "bayma",
  version: "1.2.3",
  instructions: "Runs code.",
  tools: [],
  resources: [],
};

export const ACTIVITY: ExecActivity = {
  execsRunning: 0,
  execsQueued: 0,
  running: [],
  idleSinceMs: 5,
  generation: 3,
};

export const INITIALIZE = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "test", version: "1.0.0" },
  },
} as const;
export const PING = { jsonrpc: "2.0", id: 2, method: "ping" } as const;

interface Asking {
  readonly path?: string;
  readonly headers?: Readonly<Record<string, string>>;
  /** What is sent, as JSON unless it is text. */
  readonly body?: object | string;
}

/** A server that runs until the test ends. */
export const serving = (options: Partial<HttpOptions> = {}) =>
  Effect.gen(function* () {
    const sandbox = yield* Sandbox;
    const clients: HttpClients = new Map();
    /** The actors whose clients are gone. */
    const released: Array<string> = [];
    const http = yield* serveHttp(
      {
        host: "127.0.0.1",
        port: 0,
        path: "/mcp",
        keepAlive: Duration.minutes(10),
        idle: Duration.minutes(30),
        ping: Duration.minutes(1),
        tokenFile: Option.none(),
        ...options,
      },
      {
        definition: OFFERED,
        sessions: {
          activity: Effect.succeed(ACTIVITY),
          releaseActor: (actorId) =>
            Effect.sync(() => void released.push(actorId)),
        },
        clients,
      },
    );
    const ask = (
      method: HttpMethod.HttpMethod,
      { path = "/mcp", headers = {}, body }: Asking = {},
    ) => {
      const request = HttpClientRequest.make(method)(
        `http://127.0.0.1:${http.port}${path}`,
        {
          headers: {
            accept: "application/json, text/event-stream",
            ...headers,
          },
        },
      );
      return HttpClient.execute(
        body === undefined
          ? request
          : HttpClientRequest.bodyText(
              request,
              typeof body === "string" ? body : JSON.stringify(body),
              "application/json",
            ),
      ).pipe(Effect.provide(FetchHttpClient.layer));
    };
    /** Opens an MCP session: its id. */
    const open = Effect.map(
      ask("POST", { body: INITIALIZE }),
      ({ headers }) => headers["mcp-session-id"] ?? "",
    );
    return {
      http,
      sandbox,
      released,
      ask,
      open,
      /** What its sessions ask of their actors. */
      actors: clientsOf(clients),
    };
  }).pipe(Effect.provide(sandboxLayer));
