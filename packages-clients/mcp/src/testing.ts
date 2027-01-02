/** A client of a server's, joined to it in memory, and what was recorded of them, for tests. */
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { Effect, Option, Tracer } from "effect";

import { makeMcpServer, type McpDefinition } from "./server.ts";

/** Connects a client to a server of what `definition` says. */
export const joined = (definition: McpDefinition) =>
  Effect.gen(function* () {
    const server = yield* makeMcpServer(definition);
    const [near, far] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test", version: "1.0.0" });
    const served = yield* server.connect(far, "pipe");
    yield* Effect.acquireRelease(
      Effect.promise(() => client.connect(near)),
      () => Effect.promise(() => client.close()),
    );
    return { client, served };
  });

/** What `ask` is refused with. */
export const refusal = (
  ask: () => Promise<unknown>,
): Effect.Effect<string, unknown> =>
  Effect.flip(Effect.tryPromise({ try: ask, catch: String }));

/** A span that ended, and what it says. */
export interface Ended {
  readonly name: string;
  readonly kind: Tracer.SpanKind;
  readonly parent: Option.Option<string>;
  readonly attributes: object;
}

/** A tracer that keeps the spans that ended. */
export const makeKeeping = (): {
  readonly spans: ReadonlyArray<Ended>;
  readonly tracer: Tracer.Tracer;
} => {
  const spans: Array<Ended> = [];
  const tracer = Tracer.make({
    span: (options) => {
      const span = new Tracer.NativeSpan(options);
      const end = span.end.bind(span);
      span.end = (endTime, exit) => {
        end(endTime, exit);
        spans.push({
          name: span.name,
          kind: span.kind,
          parent: Option.map(span.parent, ({ spanId }) => spanId),
          attributes: Object.fromEntries(span.attributes),
        });
      };
      return span;
    },
  });
  return { spans, tracer };
};
