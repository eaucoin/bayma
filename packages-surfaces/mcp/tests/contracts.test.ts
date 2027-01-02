/**
 * What a client is told of each tool, its schemas among it, and what each tool says as it refuses
 * arguments its schema does not admit, as clients have been given them.
 */
import { expect, live } from "@bayma/testing";
import { Effect, Schema } from "effect";

import { definitionOf } from "../src/index.ts";
import RECORDED from "./contracts.json" with { type: "json" };
import { BUN, offered, served } from "./support.ts";

const { tools: TOOLS, refusals: REFUSALS } = Schema.decodeUnknownSync(
  Schema.Struct({
    tools: Schema.Json,
    refusals: Schema.Array(
      Schema.Struct({
        tool: Schema.String,
        arguments: Schema.Record(Schema.String, Schema.Json),
        isError: Schema.Boolean,
        content: Schema.Json,
      }),
    ),
  }),
)(RECORDED);

/** Reads back what was sent: what is undefined is not. */
const readJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json));

live(
  "each tool is as it was recorded",
  Effect.gen(function* () {
    const { client } = yield* served;
    const { tools } = yield* Effect.promise(() => client.listTools());
    expect(readJson(JSON.stringify(tools))).toEqual(TOOLS);
  }),
);

for (const { tool, arguments: given, ...answer } of REFUSALS) {
  live(
    `${tool} refuses ${JSON.stringify(given)}`,
    Effect.gen(function* () {
      const { client } = yield* served;
      const answered = yield* Effect.promise(() =>
        client.callTool({ name: tool, arguments: given }),
      );
      expect(readJson(JSON.stringify(answered))).toEqual(answer);
    }),
  );
}

live(
  "a model is told of the languages there are, and how they are used",
  Effect.gen(function* () {
    const { sessions } = yield* served;
    const { instructions } = definitionOf({
      ...offered(sessions),
      sessions,
      tokens: 77,
      durabilityMode: "ephemeral",
      actorOf: () => "a",
      languages: [
        BUN,
        { runtimeId: "python", heading: "Python", description: "Runs Python." },
        { runtimeId: "go", heading: "Go", description: "Runs Go." },
      ],
    });
    expect(instructions).toStartWith(
      "Bayma executes code in long-lived Bun, Python, and Go sessions. Create a session with session.create,",
    );
    expect(instructions).toContain("It defaults to 77 tokens.");
    expect(instructions).toEndWith(
      "Bun: Runs JavaScript. Python: Runs Python. Go: Runs Go.",
    );
  }),
);
