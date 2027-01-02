/** What a runtime says of an exec is heard, however it comes, and nothing else it prints is taken for it. */
import { always, expect, live } from "@bayma/testing";
import { Effect, Schema } from "effect";

import { eventPrefix, hearing } from "../src/index.ts";

const PREFIX = eventPrefix();

const says = (what: Readonly<Record<string, Schema.Json>>): string =>
  `${PREFIX}${JSON.stringify(what)}\n`;

/** A hearing of Bun's prompts, which it may print more than one of. */
const heard = () => hearing(PREFIX, [">", "❯", "..."]);

const OUT = { kind: "stdout", text: "42\n" } as const;

live(
  "an exec is over once it was said to be and the runtime prompts after that",
  Effect.sync(() => {
    const hear = heard();
    expect(hear(`> \n${says(OUT)}`)).toEqual({ done: false, envelopes: [OUT] });
    expect(hear(`${PREFIX}{"kind":"do`)).toEqual({
      done: false,
      envelopes: [],
    });
    expect(hear('ne"}\r\n')).toEqual({ done: false, envelopes: [] });
    expect(hear("\u001B[1m❯ \u001B[0m")).toEqual({ done: true, envelopes: [] });
    expect(hear("\n")).toEqual({ done: true, envelopes: [] });
  }),
);

live(
  "each thing that can be said is heard as it was said",
  Effect.sync(() => {
    const all = [
      OUT,
      { kind: "image", payloadPath: "/exec/image-1" },
      { kind: "checkpoint-preserved" },
      { kind: "checkpoint-unchanged" },
    ] as const;
    expect(heard()(all.map((each) => says(each)).join("")).envelopes).toEqual(
      all,
    );
  }),
);

live(
  "what cannot be said is not heard",
  Effect.sync(() => {
    const poison = [
      { kind: "invented", text: "poison" },
      { kind: "stdout", text: { not: "text" } },
      { kind: "stdout" },
      { kind: "done", text: "not done" },
      { kind: "checkpoint" },
      {
        kind: "checkpoint",
        checkpoint: {
          runtimeId: "bun",
          codecId: "codec",
          codecVersion: 1,
          payloadKind: "json-inline",
        },
      },
      {
        kind: "checkpoint",
        checkpoint: {
          runtimeId: "bun",
          codecId: "codec",
          codecVersion: 1,
          payloadKind: "binary-sidecar",
          payloadPath: "payload.bin",
          inlineJson: null,
        },
      },
      { kind: "checkpoint-preserved", text: "ambiguous" },
      { kind: "result", text: "42", extra: true },
      { kind: "image" },
      { kind: "image", payloadPath: "" },
      { kind: "image", payloadPath: "/exec/image-1", text: "ambiguous" },
    ];
    expect(heard()(`${poison.map((each) => says(each)).join("")}> `)).toEqual({
      done: false,
      envelopes: [],
    });
  }),
);

live(
  "a line that never ends is not kept, and takes nothing after it along",
  Effect.sync(() => {
    const hear = heard();
    for (let chunk = 0; chunk < 16; chunk++) {
      hear("x".repeat(128 * 1024));
    }
    expect(hear(`${says(OUT)}${says({ kind: "done" })}> `)).toEqual({
      done: true,
      envelopes: [OUT],
    });
  }),
);

live(
  "what is heard does not depend on where what was printed is cut",
  always(
    Schema.Struct({
      texts: Schema.Array(Schema.String),
      cut: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 64 })),
    }),
    ({ texts, cut }) =>
      Effect.sync(() => {
        const said = texts.map((text) => ({ kind: "stdout", text }) as const);
        const printed = [...said, { kind: "done" }].map((each) => says(each));
        const all = `${printed.join("noise\n")}> `;
        const hear = heard();
        const came = Array.from(
          { length: Math.ceil(all.length / cut) },
          (_, index) => hear(all.slice(index * cut, (index + 1) * cut)),
        );
        expect(came.flatMap(({ envelopes }) => envelopes)).toEqual(said);
        expect(came.at(-1)?.done).toBe(true);
      }),
  ),
);

live(
  "no exec's prefix is another's",
  Effect.sync(() => {
    expect(PREFIX).toMatch(/^__BAYMA_EVENT_[0-9a-f]{32}__$/u);
    expect(eventPrefix()).not.toBe(PREFIX);
  }),
);
