/** What is left of an API's description once it is narrowed to what is used of it. */
import { expect, test } from "@bayma/testing";
import { Effect } from "effect";

import { type Description, narrow, type Used } from "../src/index.ts";

const reply = (name: string) => ({
  responses: { "200": { schema: { $ref: `#/definitions/${name}` } } },
});

const description: Description = {
  swagger: "2.0",
  info: { title: "Boxes" },
  definitions: {
    Box: {
      type: "object",
      properties: {
        Name: { type: "string", example: "a box" },
        Lid: { $ref: "#/definitions/Lid" },
        Inside: { type: "array", items: { $ref: "#/definitions/Box" } },
        Weight: { type: "integer" },
      },
    },
    Lid: { type: "object", properties: { Shut: { type: "boolean" } } },
  },
  paths: {
    "/box": {
      get: { operationId: "BoxInspect", ...reply("Box") },
      delete: { operationId: "BoxDelete", responses: {} },
    },
    "/lid": { get: { operationId: "LidInspect", ...reply("Lid") } },
  },
};

const box = { Name: "present", Inside: "nullable", Lid: "nullable" } as const;
const left = (used: Used) => Effect.fromResult(narrow(description, used));

test(
  "only what is used is left: its operations, its definitions, its fields, each as it is given",
  Effect.gen(function* () {
    const narrowed = yield* left({
      operations: ["BoxInspect"],
      fields: { Box: box, Lid: { Shut: "optional" } },
    });
    expect(narrowed).toEqual({
      swagger: "2.0",
      info: { title: "Boxes" },
      definitions: {
        Box: {
          type: "object",
          properties: {
            Name: { type: "string" },
            Inside: {
              type: "array",
              items: { $ref: "#/definitions/Box" },
              "x-nullable": true,
            },
            Lid: {
              allOf: [{ $ref: "#/definitions/Lid" }],
              "x-nullable": true,
            },
          },
          required: ["Name", "Inside", "Lid"],
        },
        Lid: {
          type: "object",
          properties: { Shut: { type: "boolean", "x-nullable": true } },
          required: [],
        },
      },
      paths: {
        "/box": { get: { operationId: "BoxInspect", ...reply("Box") } },
      },
    });
  }),
);

for (const [name, used, wrong] of [
  [
    "an operation",
    { operations: ["BoxOpen"], fields: {} },
    "BoxOpen is not described",
  ],
  [
    "a field",
    {
      operations: ["LidInspect"],
      fields: { Lid: { Shut: "present", Hinge: "present" } },
    },
    "Lid.Hinge is not described",
  ],
  [
    "a definition nothing used leads to",
    {
      operations: ["LidInspect"],
      fields: { Lid: { Shut: "present" }, Box: { Name: "present" } },
    },
    "Box.Name is not described",
  ],
  [
    "a definition whose used fields are not said",
    { operations: ["BoxInspect"], fields: { Box: box } },
    "Lid is used, but not which of its fields",
  ],
] as const) {
  test(
    `refused: ${name} `,
    Effect.gen(function* () {
      const refused = yield* Effect.flip(left(used));
      expect(refused.message).toBe(wrong);
    }),
  );
}
