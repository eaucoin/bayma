/** What the options a server is given have it do, and which are refused. */
import { MOST_TOKENS } from "@bayma/mcp-surface";
import { expect, test } from "@bayma/testing";
import { Effect, Path } from "effect";

import {
  httpSettings,
  memoryBudgetOf,
  placesOf,
  stdioSettings,
} from "../src/index.ts";

const MIB = 1024 ** 2;

const refusalOf = <A, E extends Error, R>(asked: Effect.Effect<A, E, R>) =>
  Effect.map(Effect.flip(asked), ({ message }) => message);

test(
  "a server is given what it is not told",
  Effect.gen(function* () {
    expect(yield* httpSettings([])).toMatchInlineSnapshot(`
      {
        "http": {
          "host": "127.0.0.1",
          "idle": {
            "value": {
              "_tag": "Millis",
              "millis": 300000,
            },
          },
          "keepAlive": {
            "value": {
              "_tag": "Millis",
              "millis": 600000,
            },
          },
          "path": "/mcp",
          "ping": {
            "value": {
              "_tag": "Millis",
              "millis": 30000,
            },
          },
          "port": 7290,
          "tokenFile": {},
        },
        "server": {
          "checkpointReuse": false,
          "cols": 120,
          "durabilityMode": "checkpointed",
          "maxSessions": 32,
          "memoryBudget": {
            "all": undefined,
            "keeping": 2147483648,
            "runtimes": {},
          },
          "rows": 40,
          "stateDir": {},
          "tokens": 10000,
          "warnUsagePercent": 75,
        },
        "stopWait": {
          "value": {
            "_tag": "Millis",
            "millis": 0,
          },
        },
        "telemetryTokenFile": {},
      }
    `);
  }),
);

test(
  "each option has the server do as it says",
  Effect.gen(function* () {
    expect(
      yield* stdioSettings(
        "--state-dir /state --max-sessions 3 --warn-usage-percent 12.5 --snapshot-token-limit 7 --cols 1 --rows 65535 --default-durability ephemeral --runtime-memory-budget-mb 0 --checkpoint-reuse on".split(
          " ",
        ),
      ),
    ).toMatchInlineSnapshot(`
      {
        "checkpointReuse": true,
        "cols": 1,
        "durabilityMode": "ephemeral",
        "maxSessions": 3,
        "memoryBudget": {
          "all": undefined,
          "keeping": 0,
          "runtimes": {},
        },
        "rows": 65535,
        "stateDir": {
          "value": "/state",
        },
        "tokens": 7,
        "warnUsagePercent": 12.5,
      }
    `);
    const { http, stopWait, telemetryTokenFile } = yield* httpSettings(
      "--host ::1 --port 0 --path /a/b --client-idle-timeout-ms 1 --client-ping-ms 2 --keep-alive-ms 3 --token-file /token --telemetry-token-file /telemetry-token --stop-wait-ms 4".split(
        " ",
      ),
    );
    expect({ http, stopWait, telemetryTokenFile }).toMatchInlineSnapshot(`
      {
        "http": {
          "host": "::1",
          "idle": {
            "value": {
              "_tag": "Millis",
              "millis": 1,
            },
          },
          "keepAlive": {
            "value": {
              "_tag": "Millis",
              "millis": 3,
            },
          },
          "path": "/a/b",
          "ping": {
            "value": {
              "_tag": "Millis",
              "millis": 2,
            },
          },
          "port": 0,
          "tokenFile": {
            "value": "/token",
          },
        },
        "stopWait": {
          "value": {
            "_tag": "Millis",
            "millis": 4,
          },
        },
        "telemetryTokenFile": {
          "value": "/telemetry-token",
        },
      }
    `);
  }),
);

test(
  "an option out of its range is refused, in words that say the range",
  Effect.gen(function* () {
    const refusals: Record<string, string> = {};
    for (const [option, value] of [
      ["--max-sessions", "0"],
      ["--warn-usage-percent", "101"],
      ["--warn-usage-percent", "most"],
      ["--snapshot-token-limit", String(MOST_TOKENS + 1)],
      ["--cols", "0"],
      ["--rows", "65536"],
      ["--default-durability", "forever"],
      ["--runtime-memory-budget-mb", "1.5"],
      ["--checkpoint-reuse", "maybe"],
      ["--host", " "],
      ["--port", "65536"],
      ["--path", "mcp"],
      ["--path", "/mcp?a"],
      ["--path", "/status"],
      ["--client-idle-timeout-ms", "0"],
      ["--client-ping-ms", "2147483648"],
      ["--keep-alive-ms", "2147482648"],
      ["--stop-wait-ms", "-1"],
    ] as const) {
      refusals[`${option} ${value}`] = yield* refusalOf(
        httpSettings([option, value]),
      );
    }
    expect(refusals).toMatchInlineSnapshot(`
      {
        "--checkpoint-reuse maybe": "--checkpoint-reuse must be on or off",
        "--client-idle-timeout-ms 0": "MCP HTTP client idle timeout must be an integer between 1 and 2147483647 ms",
        "--client-ping-ms 2147483648": "MCP HTTP client ping interval must be an integer between 1 and 2147483647 ms",
        "--cols 0": "defaultCols must be an integer between 1 and 65535",
        "--default-durability forever": "--default-durability must be ephemeral or checkpointed",
        "--host  ": "MCP HTTP host must not be empty",
        "--keep-alive-ms 2147482648": "MCP HTTP keep-alive timeout must be an integer between 1 and 2147482647 ms",
        "--max-sessions 0": "maxSessions must be a positive safe integer",
        "--path /mcp?a": "MCP HTTP path must be one absolute URL pathname",
        "--path /status": "MCP HTTP path must not be /status",
        "--path mcp": "MCP HTTP path must be one absolute URL pathname",
        "--port 65536": "MCP HTTP port must be an integer between 0 and 65535",
        "--rows 65536": "defaultRows must be an integer between 1 and 65535",
        "--runtime-memory-budget-mb 1.5": "--runtime-memory-budget-mb takes a list of whole numbers of MiB, each alone, as all=N, or as RUNTIME=N, not "1.5"",
        "--snapshot-token-limit 1048577": "snapshot token limit must be an integer between 1 and 1048576",
        "--stop-wait-ms -1": "MCP HTTP stop wait must be an integer between 0 and 2147483647 ms",
        "--warn-usage-percent 101": "warnUsagePercent must be between 0 and 100",
        "--warn-usage-percent most": "warnUsagePercent must be between 0 and 100",
      }
    `);
    expect(yield* refusalOf(stdioSettings(["--port", "1"]))).toBe(
      "unknown option --port",
    );
  }),
);

test(
  "the runtime memory budget is a list of budgets in MiB, for the runtimes that keep each cell, for all, or for one",
  Effect.gen(function* () {
    for (const [text, budget] of [
      ["2048", { keeping: 2048 * MIB, runtimes: {} }],
      ["0", { keeping: 0, runtimes: {} }],
      [
        "1024, all=4096,python=8192,bun=0",
        {
          keeping: 1024 * MIB,
          all: 4096 * MIB,
          runtimes: { python: 8192 * MIB, bun: 0 },
        },
      ],
    ] as const) {
      expect(yield* memoryBudgetOf(text)).toEqual({
        all: undefined,
        ...budget,
      });
    }
    for (const text of ["", "-1", "python=", "=3", "1,,2"]) {
      expect(yield* refusalOf(memoryBudgetOf(text))).toStartWith(
        "--runtime-memory-budget-mb takes a list of whole numbers of MiB, each alone, as all=N, or as RUNTIME=N, not ",
      );
    }
    expect(yield* refusalOf(memoryBudgetOf("cobol=1"))).toBe(
      "unsupported runtime: cobol",
    );
  }),
);

test(
  "things are kept in the XDG base directories, or in HOME's own, state by where the server is launched from",
  Effect.gen(function* () {
    const home = "/home/someone";
    const plain = yield* placesOf({}, home);
    expect({
      ...plain,
      state: plain.state("/projects/one"),
    }).toMatchInlineSnapshot(`
      {
        "cache": "/home/someone/.cache/bayma",
        "state": "/home/someone/.local/state/bayma/197924140d20a9bb",
        "toolbelt": "/home/someone/.local/share/bayma/toolbelt",
      }
    `);
    expect(plain.state("/projects/one/")).toBe(plain.state("/projects/one"));
    expect(plain.state("/projects/two")).not.toBe(plain.state("/projects/one"));

    const moved = yield* placesOf(
      {
        XDG_STATE_HOME: "/xdg/state",
        XDG_CACHE_HOME: "/xdg/cache",
        XDG_DATA_HOME: "/xdg/data",
      },
      home,
    );
    expect(moved.state("/projects/one")).toStartWith("/xdg/state/bayma/");
    expect(moved).toMatchObject({
      cache: "/xdg/cache/bayma",
      toolbelt: "/xdg/data/bayma/toolbelt",
    });

    const named = yield* placesOf(
      { BAYMA_STATE_DIR: "/state", BAYMA_CACHE_DIR: "/cache" },
      home,
    );
    expect(named.state("/projects/one")).toBe("/state");
    expect(named.cache).toBe("/cache");
  }).pipe(Effect.provide(Path.layer)),
);
