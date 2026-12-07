import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import {
  CheckpointStore,
  createMcpApplication,
  createModelSurface,
  ExecHistoryStore,
  RuntimeRegistry,
  SessionCatalogStore,
  SessionManager,
} from "@bayma/core";
import { bunAdapter } from "@bayma/runtime-bun";
import { FakeTransport } from "../../../support/fake-transport.ts";
import { withTempDir } from "../../../support/temp.ts";

// What tools/list says of each tool, its input and output JSON Schemas among
// it, as clients have been given it: a change to a schema's construction
// leaves it byte for byte, as JSON is written to them.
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

/** Each tool as tools/list says it, written as JSON. */
async function listed(client: Client): Promise<string> {
  const { tools } = await client.listTools();
  return JSON.stringify(tools);
}

/** Each tool's contract as tool-contracts.json records it, written as JSON. */
function recorded(): string {
  return JSON.stringify(JSON.parse(readFileSync(CONTRACTS, "utf8")));
}

test("each tool's contract is as tool-contracts.json records it", async () => {
  await withServers(1, async ([client]) => {
    expect(await listed(client!)).toBe(recorded());
  });
});

test("a session through one server leaves every server's tool contracts as they were", async () => {
  await withServers(2, async ([used, other]) => {
    const call = (name: string, args: Record<string, unknown>) =>
      used!.callTool({ name, arguments: args });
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
    // Every tool refusing what its schema does not admit.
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

    const contracts = recorded();
    expect(await listed(used!)).toBe(contracts);
    expect(await listed(other!)).toBe(contracts);
  });
});
