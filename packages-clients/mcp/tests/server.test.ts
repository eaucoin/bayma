/** What a client is offered, and answered. */
import { joined, refusal } from "@bayma/mcp/testing";
import { expect, live } from "@bayma/testing";
import { Effect, Queue } from "effect";

import { DEFINITION } from "./support.ts";

live(
  "a client is told what the server is, and each tool with the schemas it has",
  Effect.gen(function* () {
    const { client } = yield* joined(DEFINITION);
    expect(client.getServerVersion()).toEqual({
      name: "greeter",
      version: "1.2.3",
    });
    expect(client.getInstructions()).toBe(DEFINITION.instructions);
    const { tools } = yield* Effect.promise(() => client.listTools());
    expect(tools).toMatchInlineSnapshot(`
      [
        {
          "_meta": undefined,
          "annotations": {
            "readOnlyHint": true,
          },
          "description": "Greets somebody.",
          "execution": undefined,
          "icons": undefined,
          "inputSchema": {
            "$schema": "https://json-schema.org/draft/2020-12/schema",
            "additionalProperties": false,
            "properties": {
              "how": {
                "enum": [
                  "kindly",
                  "loudly",
                ],
                "type": "string",
              },
              "in": {
                "enum": [
                  "english",
                ],
                "type": "string",
              },
              "name": {
                "description": "Whom to greet.",
                "pattern": "^[a-z]{1,4}$",
                "type": "string",
              },
              "note": {
                "minLength": 1,
                "type": "string",
              },
              "since": {
                "maximum": 9007199254740991,
                "minimum": 0,
                "type": "integer",
              },
              "times": {
                "exclusiveMinimum": 0,
                "maximum": 3,
                "type": "integer",
              },
            },
            "required": [
              "name",
            ],
            "type": "object",
          },
          "name": "greet",
          "outputSchema": {
            "$schema": "https://json-schema.org/draft/2020-12/schema",
            "additionalProperties": false,
            "properties": {
              "greeting": {
                "type": "string",
              },
            },
            "required": [
              "greeting",
            ],
            "type": "object",
          },
          "title": "Greet",
        },
      ]
    `);
  }),
);

live(
  "a tool answers a program and a model, and says why it fails",
  Effect.gen(function* () {
    const { client } = yield* joined(DEFINITION);
    const greet = (name: string) =>
      Effect.promise(() =>
        client.callTool({ name: "greet", arguments: { name } }),
      );
    expect(yield* greet("ann")).toEqual({
      content: [{ type: "text", text: "hello ann of nowhere" }],
      structuredContent: { greeting: "hello ann" },
    });
    expect(yield* greet("nobo")).toEqual({
      content: [{ type: "text", text: "there is nobody" }],
      isError: true,
    });
  }),
);

for (const [given, said] of [
  [{}, "name: Invalid input: expected string, received undefined"],
  [{ name: null }, "name: Invalid input: expected string, received null"],
  [{ name: ["a"] }, "name: Invalid input: expected string, received array"],
  [{ name: "Ann" }, "name: Invalid string: must match pattern /^[a-z]{1,4}$/"],
  [
    { name: "ann", times: "1" },
    "times: Invalid input: expected number, received string",
  ],
  [
    { name: "ann", times: 1.5 },
    "times: Invalid input: expected int, received number",
  ],
  [{ name: "ann", times: 0 }, "times: Too small: expected number to be >0"],
  [{ name: "ann", times: 4 }, "times: Too big: expected number to be <=3"],
  [{ name: "ann", since: -1 }, "since: Too small: expected number to be >=0"],
  [
    { name: "ann", how: "oddly" },
    'how: Invalid option: expected one of "kindly"|"loudly"',
  ],
  [{ name: "ann", in: "latin" }, 'in: Invalid input: expected "english"'],
  [
    { name: "ann", note: "" },
    "note: Too small: expected string to have >=1 characters",
  ],
  [{ name: "ann", more: 1 }, 'Unrecognized key: "more"'],
  [
    { name: 7, more: 1, most: 2 },
    'name: Invalid input: expected string, received number, Unrecognized keys: "more", "most"',
  ],
] as const) {
  live(
    `refused: ${said}`,
    Effect.gen(function* () {
      const { client } = yield* joined(DEFINITION);
      const answer = yield* Effect.promise(() =>
        client.callTool({ name: "greet", arguments: given }),
      );
      expect(answer).toEqual({
        content: [
          {
            type: "text",
            text: `Input validation error: Invalid arguments for tool greet: ${said}`,
          },
        ],
        isError: true,
      });
    }),
  );
}

live(
  "resources are listed, those of a template too, and read",
  Effect.gen(function* () {
    const { client } = yield* joined(DEFINITION);
    const { resources } = yield* Effect.promise(() => client.listResources());
    expect(resources).toEqual([
      {
        name: "names",
        uri: "greeter:///names",
        title: "Names",
        description: "Who there is.",
        mimeType: "application/json",
      },
      {
        name: "ann",
        uri: "greeter:///names/ann",
        title: "Name",
        description: "One of them.",
      },
    ]);
    const read = (uri: string) => client.readResource({ uri });
    expect(yield* Effect.promise(() => read("greeter:///names"))).toEqual({
      contents: [
        { uri: "greeter:///names", mimeType: "application/json", text: "[]" },
      ],
    });
    expect(yield* Effect.promise(() => read("greeter:///names/ann"))).toEqual({
      contents: [
        { uri: "greeter:///names/ann", mimeType: "image/png", blob: "YW5u" },
      ],
    });
    expect(yield* refusal(() => read("greeter:///names/bob"))).toContain(
      "there is no bob",
    );
  }),
);

live(
  "a client is told of what it subscribed to, answers a ping, and is waited for until it goes",
  Effect.gen(function* () {
    const { client, served } = yield* joined(DEFINITION);
    const told = yield* Queue.unbounded<string>();
    client.setNotificationHandler(
      "notifications/resources/updated",
      ({ params }) => {
        Queue.offerUnsafe(told, params.uri);
      },
    );
    client.setNotificationHandler(
      "notifications/resources/list_changed",
      () => {
        Queue.offerUnsafe(told, "others");
      },
    );
    const uri = "greeter:///names";
    yield* Effect.promise(() => client.subscribeResource({ uri }));
    expect([...served.subscriptions]).toEqual([uri]);
    yield* served.tellUpdated(uri);
    yield* served.tellListChanged;
    expect(yield* Queue.takeN(told, 2)).toEqual([uri, "others"]);
    yield* Effect.promise(() => client.unsubscribeResource({ uri }));
    expect([...served.subscriptions]).toEqual([]);
    yield* served.ping;
    yield* Effect.promise(() => client.close());
    yield* served.closed;
    expect((yield* Effect.flip(served.tellListChanged)).message).toContain(
      "Not connected",
    );
  }),
);
