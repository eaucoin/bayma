/** What a server of a test's own offers. */
import { Effect, Option, Schema } from "effect";

import { type McpDefinition, tool } from "../src/index.ts";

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
          ? Effect.succeed({
              mimeType: "image/png",
              bytes: new TextEncoder().encode("ann"),
            })
          : Effect.fail(new Error(`there is no ${variable("name")}`)),
    },
  ],
};
