/** A client at the other end of this process's own stdin and stdout. */
import { type Transport } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { Effect, type Scope } from "effect";

/**
 * What carries a client's messages over this process's stdin and stdout, and closes as stdin ends,
 * which is a client's closing them: the SDK's own closes as they fail alone.
 */
export const pipe: Effect.Effect<Transport, never, Scope.Scope> = Effect.gen(
  function* () {
    const transport = new StdioServerTransport();
    const end = (): void => {
      void transport.close();
    };
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        // eslint-disable-next-line no-restricted-globals -- this is where the process's stdin is met
        process.stdin.once("end", end);
      }),
      () =>
        Effect.sync(() => {
          // eslint-disable-next-line no-restricted-globals -- as above
          process.stdin.off("end", end);
        }),
    );
    return transport;
  },
);
