/** The server as the one client that started it reaches it, over its stdin and stdout. */
import {
  makeMcpServer,
  type McpClient,
  type McpDefinition,
  type McpFailed,
  pipe,
} from "@bayma/mcp";
import { type Clients } from "@bayma/sessions";
import { Duration, Effect, Ref, type Scope } from "effect";

import { makeUpdates, type Updates } from "./updates.ts";

/** Whom that client is, to the sessions it controls. */
export const STDIO_ACTOR = "actor_mcp_stdio";

/** That client, which is there for as long as the server is. */
export interface StdioClient {
  /** What sessions ask of their actors, which it is. */
  readonly clients: (typeof Clients)["Service"];
  /** Serves it what `definition` says, until it closes its side or the scope ends. */
  readonly serve: (
    definition: McpDefinition,
  ) => Effect.Effect<McpClient, McpFailed, Scope.Scope>;
}

export const makeStdioClient: Effect.Effect<StdioClient> = Effect.map(
  // None is told of anything before it is served.
  Ref.make<Updates>(() => Effect.void),
  (telling) => ({
    clients: {
      tell: (_, event) =>
        Effect.flatMap(Ref.get(telling), (tell) => tell(event)),
      isLive: () => Effect.succeed(true),
      returnsWithin: () => Effect.succeed(Duration.zero),
    },
    serve: Effect.fnUntraced(function* (definition) {
      const server = yield* makeMcpServer(definition);
      const client = yield* server.connect(yield* pipe, "pipe");
      yield* Ref.set(telling, yield* makeUpdates(client));
      return client;
    }),
  }),
);
