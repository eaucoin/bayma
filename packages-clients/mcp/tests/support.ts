/** A server and a client of its own, joined in memory, and what was recorded of them. */
import { expect } from "@bayma/testing";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { Effect, Option, Schema, Tracer } from "effect";

import { makeMcpServer, type McpDefinition, tool } from "../src/index.ts";

const Input = Schema.Struct({
  name: Schema.String.check(Schema.isPattern(/^[a-z]{1,4}$/u)).annotate({
    description: "Whom to greet.",
  }),
  times: Schema.optionalKey(
    Schema.Int.check(Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(3)),
  ),
  how: Schema.optionalKey(Schema.Literals(["kindly", "loudly"])),
  in: Schema.optionalKey(Schema.Literals(["english"])),
  note: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
  since: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
});
const Output = Schema.Struct({ greeting: Schema.String });

/** What a server of a test's own offers. */
export const DEFINITION: McpDefinition = {
  name: "greeter",
  version: "1.2.3",
  instructions: "Greets.",
  tools: [
    tool(
      "greet",
      {
        title: "Greet",
        description: "Greets somebody.",
        annotations: { readOnlyHint: true },
        input: Input,
        output: Output,
      },
      ({ name }, { sessionId }) =>
        name === "nobo"
          ? Effect.fail(new Error("there is nobody"))
          : Effect.succeed({
              structured: { greeting: `hello ${name}` },
              content: [
                {
                  type: "text",
                  text: `hello ${name} of ${Option.getOrElse(sessionId, () => "nowhere")}`,
                },
              ],
            }),
    ),
  ],
  resources: [
    {
      name: "names",
      uri: "greeter:///names",
      title: "Names",
      description: "Who there is.",
      mimeType: "application/json",
      read: Effect.succeed({ mimeType: "application/json", text: "[]" }),
    },
    {
      name: "name",
      uriTemplate: "greeter:///names/{name}",
      title: "Name",
      description: "One of them.",
      list: Effect.succeed([{ uri: "greeter:///names/ann", name: "ann" }]),
      read: (variable) =>
        variable("name") === "ann"
          ? Effect.succeed({ mimeType: "image/png", blob: "YW5u" })
          : Effect.fail(new Error(`there is no ${variable("name")}`)),
    },
  ],
};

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

/** Connects a client to a server of `DEFINITION`'s. */
export const joined = Effect.gen(function* () {
  const server = yield* makeMcpServer(DEFINITION);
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
export const refusal = (ask: () => Promise<unknown>) =>
  Effect.map(
    Effect.flip(Effect.tryPromise({ try: ask, catch: String })),
    (said) => {
      expect(said).toBeString();
      return said;
    },
  );
