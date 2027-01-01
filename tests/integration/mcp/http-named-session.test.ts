import { expect, promised, slow } from "@bayma/testing";
import { randomUUID } from "node:crypto";
import { launchMcpHttpServer } from "../../support/mcp-http-client.ts";

const TEST_TIMEOUT_MS = 10_000;

/** The JSON-RPC message `message` posted in the MCP session `mcpSessionId`: the answer's status, and the session it names. */
async function post(
  url: string,
  mcpSessionId: string,
  message: object,
): Promise<{ status: number; mcpSessionId: string | null; text: string }> {
  const response = await fetch(url, {
    method: "POST",
    headers: {
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      "mcp-session-id": mcpSessionId,
    },
    body: JSON.stringify({ jsonrpc: "2.0", ...message }),
  });
  return {
    status: response.status,
    mcpSessionId: response.headers.get("mcp-session-id"),
    text: await response.text(),
  };
}

const INITIALIZE = {
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo: { name: "named-session", version: "1.0.0" },
  },
};

slow(
  "an initialize that names an MCP session not in use opens it under that name, once",
  "a server is started",
  promised(async () => {
    const server = await launchMcpHttpServer();
    try {
      const named = randomUUID();
      const opened = await post(server.url, named, INITIALIZE);
      expect([opened.status, opened.mcpSessionId]).toEqual([200, named]);
      const notified = await post(server.url, named, {
        method: "notifications/initialized",
      });
      expect(notified.status).toBe(202);
      const listed = await post(server.url, named, {
        id: 2,
        method: "tools/list",
      });
      expect(listed.status).toBe(200);
      expect(listed.text).toContain('"name":"exec"');

      // It is open: another initialize of it is refused, and it serves on.
      const again = await post(server.url, named, INITIALIZE);
      expect(again.status).toBe(400);
      expect(
        (await post(server.url, named, { id: 3, method: "ping" })).status,
      ).toBe(200);

      // Two at once open it once.
      const raced = randomUUID();
      const statuses = await Promise.all(
        [1, 2, 3].map(
          async () => (await post(server.url, raced, INITIALIZE)).status,
        ),
      );
      expect(statuses.filter((status) => status === 200)).toHaveLength(1);
      expect(
        (await post(server.url, raced, { id: 4, method: "ping" })).status,
      ).toBe(200);
    } finally {
      await server.close();
    }
  }),
  { millis: TEST_TIMEOUT_MS },
);

slow(
  "a session not in use is unknown to any request but an initialize, and an initialize names none but by a session id's form",
  "a server is started",
  promised(async () => {
    const server = await launchMcpHttpServer();
    try {
      const unknown = await post(server.url, randomUUID(), {
        id: 1,
        method: "tools/list",
      });
      expect(unknown.status).toBe(404);
      const misnamed = await post(server.url, "mine", INITIALIZE);
      expect(misnamed.status).toBe(404);
    } finally {
      await server.close();
    }
  }),
  { millis: TEST_TIMEOUT_MS },
);
