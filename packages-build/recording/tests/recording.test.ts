/** What a recording keeps of a conversation, and what it says has changed. */
import { expect, test } from "@bayma/testing";
import { Effect, type Schema } from "effect";

import { CELLS, differences, namesIn, normal } from "../src/index.ts";

const ONE = "0123456789abcdef0123456789abcdef";
const OTHER = "fedcba9876543210fedcba9876543210";

const KEPT: ReadonlyArray<readonly [string, Schema.Json, Schema.Json]> = [
  [
    "identifiers are the order they came in",
    [`sess_${OTHER}`, `exec_${ONE}`, `exec_${OTHER} of sess_${OTHER}`],
    ["<session 1>", "<exec 1>", "<exec 2> of <session 1>"],
  ],
  [
    "times are times, in a table and in a text of one",
    {
      created_at_ms: 1,
      durationMs: 2.5,
      seq: 3,
      text: '{"updatedAtMs": 4, "seq": 5}',
    },
    {
      created_at_ms: "<time>",
      durationMs: "<time>",
      seq: 3,
      text: '{"updatedAtMs": "<time>", "seq": 5}',
    },
  ],
  [
    "and in a sentence",
    "committed at 2027-01-01T16:45:36.009Z: gone",
    "committed at <time>: gone",
  ],
  [
    "folders are their names",
    "/tmp/a1/bun of 0.1.2",
    "<home>/bun of <version>",
  ],
  ["a text of many lines is its lines", "a\nb\n", { lines: ["a", "b", ""] }],
  [
    "where a cell's source was is chance",
    `/tmp/bayma-execs/${ONE.slice(8)}/${OTHER.slice(8)}/submission.py`,
    "/tmp/bayma-execs/<exec>/submission.py",
  ],
  [
    "where a harness's own source was is chance",
    'File "/a-python-harness.py", line 7, in run',
    'File "/a-python-harness.py", line <line>, in run',
  ],
  ["nothing else is touched", [null, true, 7, "x"], [null, true, 7, "x"]],
];
for (const [name, said, kept] of KEPT) {
  test(
    `recorded: ${name}`,
    Effect.sync(() => {
      expect(
        normal(said, [
          ["/tmp/a1", "<home>"],
          ["0.1.2", "<version>"],
        ]),
      ).toEqual(kept);
    }),
  );
}

const CHANGED: ReadonlyArray<
  readonly [string, Schema.Json, Schema.Json, ReadonlyArray<string>]
> = [
  ["nothing, where all is as it was", { a: [1, null] }, { a: [1, null] }, []],
  [
    "a step by its name, and the value in it",
    [{ step: "read", answered: 42 }],
    [{ step: "read", answered: 43 }],
    ["bun › 0 read › answered\n    was 42\n    is  43"],
  ],
  [
    "what came, and what went",
    { went: 1 },
    { came: 2 },
    [
      "bun › went\n    was 1\n    is  nothing",
      "bun › came\n    was nothing\n    is  2",
    ],
  ],
  ["a list that grew", [1], [1, 2], ["bun › 1\n    was nothing\n    is  2"]],
];
for (const [name, was, now, said] of CHANGED) {
  test(
    `different: ${name}`,
    Effect.sync(() => {
      expect(differences(was, now, "bun")).toEqual(said);
    }),
  );
}

const span = (name: string, ...keys: ReadonlyArray<string>) => ({
  name,
  kind: 1,
  attributes: keys.map((key) => ({ key })),
});

test(
  "a name told twice is one, with every attribute any use of it had",
  Effect.sync(() => {
    const sent = (...spans: ReadonlyArray<ReturnType<typeof span>>) => ({
      resourceSpans: [
        {
          resource: { attributes: [{ key: "service.name" }] },
          scopeSpans: [{ spans }],
        },
      ],
    });
    expect(
      namesIn([
        sent(span("run", "b"), span("end")),
        sent(span("run", "a", "b")),
      ]),
    ).toEqual({
      resource: ["service.name"],
      spans: {
        end: { kind: 1, attributes: [] },
        run: { kind: 1, attributes: ["a", "b"] },
      },
      metrics: {},
      logs: {},
    });
  }),
);

test(
  "every runtime has its cells",
  Effect.sync(() => {
    expect(Object.keys(CELLS)).toEqual([
      "bun",
      "python",
      "dotnet-script",
      "rust",
      "c",
      "cpp",
      "lean",
      "go",
    ]);
  }),
);
