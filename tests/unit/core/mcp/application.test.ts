import { spyOn } from "bun:test";
import { expect, live, promised, slow } from "@bayma/testing";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import {
  CheckpointStore,
  createMcpApplication,
  createModelSurface,
  ExecHistoryStore,
  type McpApplication,
  RuntimeRegistry,
  SESSIONS_URI,
  SessionCatalogStore,
  SessionManager,
} from "@bayma/engine";
import { bunAdapter } from "@bayma/runtime-bun";
import { FakeTransport } from "../../../support/fake-transport.ts";
import { withTempDir } from "../../../support/temp.ts";
import { z } from "../../../../packages/core/src/zod.ts";
import { toolSchemas } from "../../../../packages/core/src/mcp/tools.ts";

// An MCP session's server is made as its client's first request comes, before
// that request is handled: what every server would make alike is made once a
// process, and only what is the session's own is made for each.

const SNAPSHOT_TOKEN_LIMIT = 10_000;
// The JSON Schema target the MCP SDK converts tool schemas to.
const SDK_TARGET = "draft-2020-12";

async function withManager(
  fn: (
    application: (actorId: string) => McpApplication,
    registry: RuntimeRegistry,
  ) => Promise<void>,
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
    const surface = createModelSurface(registry, SNAPSHOT_TOKEN_LIMIT);
    try {
      await fn(
        (actorId) =>
          createMcpApplication(
            manager,
            () => actorId,
            SNAPSHOT_TOKEN_LIMIT,
            surface,
          ),
        registry,
      );
    } finally {
      await manager.shutdown();
    }
  });
}

async function connected(application: McpApplication): Promise<Client> {
  const client = new Client({ name: "bayma-test-client", version: "1.0.0" });
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  await Promise.all([
    application.server.connect(serverTransport),
    client.connect(clientTransport),
  ]);
  return client;
}

/** Whether `value`, and every object and array it holds, are frozen. */
function deeplyFrozen(value: unknown): boolean {
  if (value === null || typeof value !== "object") return true;
  return Object.isFrozen(value) && Object.values(value).every(deeplyFrozen);
}

live(
  "each tool schema's JSON Schema for the SDK's target is made once, and shared frozen",
  promised(() => {
    for (const { input, output } of Object.values(
      toolSchemas(["bun"], SNAPSHOT_TOKEN_LIMIT),
    )) {
      for (const schema of [input, output]) {
        for (const io of ["input", "output"] as const) {
          const convert = schema["~standard"].jsonSchema[io];
          const json = convert({ target: SDK_TARGET });
          expect(convert({ target: SDK_TARGET })).toBe(json);
          expect(deeplyFrozen(json)).toBe(true);
          expect(json).toEqual(
            z.toJSONSchema(schema, { target: SDK_TARGET, io }) as Record<
              string,
              unknown
            >,
          );
          // Another target's is its own.
          expect(convert({ target: "draft-07" })["$schema"]).toBe(
            "http://json-schema.org/draft-07/schema#",
          );
        }
      }
    }
  }),
);

live(
  "a shared JSON Schema can be changed by no server or client",
  promised(async () => {
    await withManager(async (application) => {
      const client = await connected(application("actor"));
      const { tools } = await client.listTools();
      const shared = toolSchemas(["bun"], SNAPSHOT_TOKEN_LIMIT)["exec"].input[
        "~standard"
      ].jsonSchema.input({ target: SDK_TARGET });
      expect(() => {
        (shared["properties"] as Record<string, unknown>)["code"] = {};
      }).toThrow(TypeError);
      // What a client was given is its own to change.
      (tools[0]!.inputSchema.properties as Record<string, unknown>)["x"] = {};
      const again = await (await connected(application("other"))).listTools();
      expect(again.tools[0]!.inputSchema.properties).not.toHaveProperty("x");
    });
  }),
);

live(
  "each MCP session's server keeps its subscriptions and its client's sessions its own",
  promised(async () => {
    await withManager(async (application) => {
      const first = application("actor_first");
      const second = application("actor_second");
      const [firstClient, secondClient] = [
        await connected(first),
        await connected(second),
      ];
      await firstClient.subscribeResource({ uri: SESSIONS_URI });
      expect([...first.subscriptions]).toEqual([SESSIONS_URI]);
      expect([...second.subscriptions]).toEqual([]);

      const created = await firstClient.callTool({
        name: "session.create",
        arguments: { runtime: "bun", title: "first", cwd: "/" },
      });
      const sessionId = (
        created.structuredContent as { session: { session_id: string } }
      ).session.session_id;
      const refused = await secondClient.callTool({
        name: "exec",
        arguments: { session_id: sessionId, code: "1", yield_time_ms: 0 },
      });
      expect(refused.isError).toBe(true);
      const closed = await firstClient.callTool({
        name: "session.close",
        arguments: { session_id: sessionId },
      });
      expect(closed.isError).toBeFalsy();
    });
  }),
);

/** The median of `count` timings of `fn`, in ms, after as many unmeasured. */
function medianMs(count: number, fn: () => void): number {
  const timings: number[] = [];
  for (let run = 0; run < count * 2; run += 1) {
    const startedAt = performance.now();
    fn();
    if (run >= count) timings.push(performance.now() - startedAt);
  }
  return timings.sort((a, b) => a - b)[Math.floor(count / 2)]!;
}

slow(
  "an MCP session's server converts none of its tool schemas, as it starts or as its client lists them, as each server once did",
  "a server and its client are made",
  promised(async () => {
    await withManager(async (application, registry) => {
      const schemas = Object.values(
        toolSchemas(registry.runtimeIds(), SNAPSHOT_TOKEN_LIMIT),
      ).flatMap(({ input, output }) => [
        [input, "input"] as const,
        [output, "output"] as const,
      ]);
      const convertAll = () => {
        for (const [schema, io] of schemas) {
          z.toJSONSchema(schema, { target: SDK_TARGET, io });
        }
      };
      // zod reads each schema's metadata from its registry as it converts it.
      const read = spyOn(z.globalRegistry, "get");
      try {
        // The first server of the process makes what every server shares.
        await (await connected(application("first"))).listTools();
        read.mockClear();
        convertAll();
        expect(read.mock.calls.length).toBeGreaterThan(0);
        read.mockClear();
        await (await connected(application("next"))).listTools();
        expect(read.mock.calls.length).toBe(0);
      } finally {
        read.mockRestore();
      }
      // The cost, said, not judged: a test's timing is its runner's.
      const converting = medianMs(50, convertAll);
      const making = medianMs(50, () => void application("actor"));
      console.log(
        `figure: an MCP session's server ${making.toFixed(3)} ms, converting its tool schemas ${converting.toFixed(3)} ms (medians of 50)`,
      );
    });
  }),
);
