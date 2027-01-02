/** An MCP session over HTTP, as its requests come. */
import {
  isInitializeRequest,
  type Transport,
  WebStandardStreamableHTTPServerTransport,
} from "@modelcontextprotocol/server";
import { Effect } from "effect";

export { isInitializeRequest };

export interface HttpSession {
  readonly transport: Transport;
  /** Answers a request, whose body has been read, and was JSON where it has one. */
  readonly handle: (
    request: Request,
    body?: unknown,
  ) => Effect.Effect<Response>;
}

/**
 * The session `id`, which its first request opens: `opened` is called as it does, before that is
 * answered.
 */
export const makeHttpSession = (
  id: string,
  opened: () => void,
): Effect.Effect<HttpSession> =>
  Effect.sync(() => {
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: () => id,
      onsessioninitialized: opened,
    });
    return {
      transport,
      handle: (request, body) =>
        Effect.promise(() =>
          transport.handleRequest(
            request,
            body === undefined ? undefined : { parsedBody: body },
          ),
        ),
    };
  });
