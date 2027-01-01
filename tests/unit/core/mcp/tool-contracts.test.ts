import { spyOn } from "bun:test";
import { expect, live, promised, slow } from "@bayma/testing";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport, McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/mini";
import {
  CheckpointStore,
  createMcpApplication,
  createModelSurface,
  ExecHistoryStore,
  RuntimeRegistry,
  SessionCatalogStore,
  SessionManager,
} from "@bayma/engine";
import { bunAdapter } from "@bayma/runtime-bun";
import { FakeTransport } from "../../../support/fake-transport.ts";
import { withTempDir } from "../../../support/temp.ts";
import { toolSchemas } from "../../../../packages/core/src/mcp/tools.ts";

// What tools/list says of each tool, its input and output JSON Schemas among
// it, and what each tool says as it refuses arguments its schema does not
// admit, as clients have been given them: a change to a schema's
// construction leaves them byte for byte, as JSON is written to them.
const CONTRACTS = join(import.meta.dir, "tool-contracts.json");

const SNAPSHOT_TOKEN_LIMIT = 10_000;

async function withServers(
  count: number,
  fn: (clients: Client[]) => Promise<void>,
): Promise<void> {
  await withTempDir(async (dir) => {
    const registry = new RuntimeRegistry([
      { adapter: bunAdapter, transport: new FakeTransport(false) },
    ]);
    const manager = new SessionManager(
      registry,
      new SessionCatalogStore(dir),
      new ExecHistoryStore(dir),
      new CheckpointStore(dir),
      {
        maxSessions: 8,
        warnUsagePercent: 75,
        defaultCols: 80,
        defaultRows: 24,
      },
      () => undefined,
    );
    const applications = Array.from({ length: count }, () =>
      createMcpApplication(
        manager,
        () => "actor",
        SNAPSHOT_TOKEN_LIMIT,
        createModelSurface(registry, SNAPSHOT_TOKEN_LIMIT),
      ),
    );
    const clients = applications.map(
      () => new Client({ name: "bayma-test-client", version: "1.0.0" }),
    );
    try {
      for (const [index, application] of applications.entries()) {
        const [clientTransport, serverTransport] =
          InMemoryTransport.createLinkedPair();
        await Promise.all([
          application.server.connect(serverTransport),
          clients[index]!.connect(clientTransport),
        ]);
      }
      await fn(clients);
    } finally {
      for (const client of clients) await client.close();
      for (const application of applications) await application.server.close();
      await manager.shutdown();
    }
  });
}

/** Arguments of each tool that its schema does not admit, each way it may not. */
const REFUSED = [
  ["session.create", { runtime: "cobol", title: "x", cwd: "" }],
  ["session.create", { title: "x", cwd: "/" }],
  ["session.create", { runtime: "bun", title: 1, cwd: "/", role: "owner" }],
  ["session.acquire_controller", { session_id: "../x" }],
  ["session.release_controller", { session_id: 1 }],
  ["exec", { session_id: "s", code: "1", yield_time_ms: -1 }],
  ["exec", { session_id: "s", code: "1", yield_time_ms: 1.5 }],
  ["exec", { session_id: "s", code: "1", max_output_tokens: 0 }],
  ["exec", { session_id: "s" }],
  ["wait", { session_id: "s", exec_id: "e", from_seq: 0 }],
  ["wait", { session_id: "s", exec_id: "e", max_output_tokens: 1e9 }],
  ["session.interrupt", { session_id: "s", extra: true }],
  ["session.resize", { session_id: "s", cols: 65_536, rows: 1 }],
  ["session.resize", { session_id: "s", cols: 80 }],
  ["session.close", {}],
  ["session.close", { session_id: null }],
] as const;

/**
 * Each tool as tools/list says it, and each refusal of REFUSED as the tool
 * says it, written as JSON.
 */
async function contracts(client: Client): Promise<string> {
  const { tools } = await client.listTools();
  const refusals = [];
  for (const [tool, args] of REFUSED) {
    const refused = await client.callTool({ name: tool, arguments: args });
    refusals.push({
      tool,
      arguments: args,
      isError: refused.isError,
      content: refused.content,
    });
  }
  return JSON.stringify({ tools, refusals });
}

/** Each tool's contract as tool-contracts.json records it, written as JSON. */
function recorded(): string {
  return JSON.stringify(JSON.parse(readFileSync(CONTRACTS, "utf8")));
}

slow(
  "each tool's contract is as tool-contracts.json records it",
  "a server and its client are made",
  promised(async () => {
    await withServers(1, async ([client]) => {
      expect(await contracts(client!)).toBe(recorded());
    });
  }),
);

/**
 * Every schema `value` holds, as its definition and the metadata zod's global
 * registry has for it, down to its checks and the schemas it is made of.
 */
function fingerprint(value: unknown): string {
  const seen = new Map<object, number>();
  const described = (item: unknown): unknown => {
    if (typeof item === "function") return `function ${item.name}`;
    if (item === null || typeof item !== "object") return item;
    if (item instanceof RegExp) return `${item}`;
    if (seen.has(item)) return `seen ${seen.get(item)}`;
    seen.set(item, seen.size);
    if ("_zod" in item) {
      const schema = item as z.ZodMiniType;
      return {
        def: described(schema._zod.def),
        meta: described(z.globalRegistry.get(schema) ?? null),
      };
    }
    return Object.fromEntries(
      Object.entries(item).map(([key, entry]) => [key, described(entry)]),
    );
  };
  return JSON.stringify(described(value));
}

/** Each tool called through `client`, as it admits and as it refuses. */
async function exercise(client: Client): Promise<void> {
  const call = (name: string, args: Record<string, unknown>) =>
    client.callTool({ name, arguments: args });
  const created = await call("session.create", {
    runtime: "bun",
    title: "contracts",
    cwd: "/",
  });
  const sessionId = (
    created.structuredContent as { session: { session_id: string } }
  ).session.session_id;
  const execed = await call("exec", {
    session_id: sessionId,
    code: "1",
    yield_time_ms: 0,
  });
  const execId = (execed.structuredContent as { exec_id: string }).exec_id;
  await call("wait", {
    session_id: sessionId,
    exec_id: execId,
    yield_time_ms: 0,
  });
  await call("session.release_controller", { session_id: sessionId });
  await call("session.acquire_controller", { session_id: sessionId });
  await call("session.resize", {
    session_id: sessionId,
    cols: 100,
    rows: 30,
  });
  await call("session.interrupt", { session_id: sessionId });
  await call("session.close", { session_id: sessionId });
  for (const [name, args] of [
    ["session.create", { runtime: "cobol", title: "x", cwd: "" }],
    ["session.acquire_controller", { session_id: "../x" }],
    ["session.release_controller", { session_id: 1 }],
    ["exec", { session_id: sessionId, code: "1", yield_time_ms: -1 }],
    ["wait", { session_id: sessionId, exec_id: execId, from_seq: 0 }],
    ["session.interrupt", { session_id: sessionId, extra: true }],
    ["session.resize", { session_id: sessionId, cols: 65_536, rows: 1 }],
    ["session.close", {}],
  ] as const) {
    const refused = await call(name, args);
    expect(refused.isError).toBe(true);
  }
}

live(
  "every server of a process registers the same tool schemas",
  promised(async () => {
    const registered = spyOn(McpServer.prototype, "registerTool");
    try {
      await withServers(2, async () => {});
      const shared = toolSchemas(["bun"], SNAPSHOT_TOKEN_LIMIT);
      const byServer = new Map<
        McpServer,
        {
          name: keyof typeof shared;
          inputSchema?: unknown;
          outputSchema?: unknown;
        }[]
      >();
      registered.mock.calls.forEach(([name, config], index) => {
        const server = registered.mock.contexts[index] as McpServer;
        byServer.set(server, [
          ...(byServer.get(server) ?? []),
          { name: name as keyof typeof shared, ...config },
        ]);
      });
      expect(byServer.size).toBe(2);
      for (const tools of byServer.values()) {
        expect(tools.map(({ name }) => name).sort()).toEqual(
          Object.keys(shared).sort() as (keyof typeof shared)[],
        );
        for (const { name, inputSchema, outputSchema } of tools) {
          expect(inputSchema).toBe(shared[name].input);
          expect(outputSchema).toBe(shared[name].output);
        }
      }
      // Each with the JSON Schema the SDK reads, which it would otherwise
      // warn of and make by zod's classic API.
      for (const { input, output } of Object.values(shared)) {
        for (const io of ["input", "output"] as const) {
          expect(input["~standard"]).toHaveProperty(`jsonSchema.${io}`);
          expect(output["~standard"]).toHaveProperty(`jsonSchema.${io}`);
        }
      }
    } finally {
      registered.mockRestore();
    }
  }),
);

live(
  "each tool schema's JSON Schema is made with the target and options the SDK gives it",
  promised(() => {
    for (const { input, output } of Object.values(
      toolSchemas(["bun"], SNAPSHOT_TOKEN_LIMIT),
    )) {
      for (const schema of [input, output]) {
        for (const io of ["input", "output"] as const) {
          const converted = schema["~standard"].jsonSchema[io]({
            target: "draft-07",
            libraryOptions: {
              override: ({
                jsonSchema,
              }: {
                jsonSchema: Record<string, unknown>;
              }) => {
                jsonSchema["x-converted"] = io;
              },
            },
          });
          expect(converted["$schema"]).toBe(
            "http://json-schema.org/draft-07/schema#",
          );
          expect(converted["x-converted"]).toBe(io);
        }
      }
    }
  }),
);

slow(
  "a session through one server leaves every server's tool contracts and schemas as they were",
  "a server and its client are made",
  promised(async () => {
    const shared = toolSchemas(["bun"], SNAPSHOT_TOKEN_LIMIT);
    const before = fingerprint(shared);
    await withServers(2, async ([used, other]) => {
      await exercise(used!);
      expect(await contracts(used!)).toBe(recorded());
      expect(await contracts(other!)).toBe(recorded());
    });
    expect(toolSchemas(["bun"], SNAPSHOT_TOKEN_LIMIT)).toBe(shared);
    expect(fingerprint(shared)).toBe(before);
  }),
);
