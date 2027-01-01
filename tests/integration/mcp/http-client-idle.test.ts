import { expect, promised, slow } from "@bayma/testing";
import net from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import {
  abandonSession,
  launchMcpHttpServer,
  type McpHttpClient,
} from "../../support/mcp-http-client.ts";

const TEST_TIMEOUT_MS = 30_000;
// How long bayma keeps a client live after its last connection ends.
const RECONNECT_GRACE_MS = 10_000;
const SHORT_IDLE_TIMEOUT_MS = 2_000;
const LONG_IDLE_TIMEOUT_MS = 60_000;

async function acquireController(
  client: McpHttpClient,
  sessionId: string,
): Promise<void> {
  await client.callTool("session.acquire_controller", {
    session_id: sessionId,
  });
}

async function expectExec(
  client: McpHttpClient,
  sessionId: string,
): Promise<void> {
  const executed = await client.callTool<{
    done: boolean;
    result_text: string;
  }>("exec", { session_id: sessionId, code: "40 + 2" });
  expect(executed.done).toBe(true);
  expect(executed.result_text).toBe("42");
}

/** Ping the server in an MCP session, and return the response's status. */
async function ping(url: string, mcpSessionId: string): Promise<number> {
  const response = await fetch(url, {
    method: "POST",
    headers: {
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      "mcp-session-id": mcpSessionId,
    },
    body: JSON.stringify({ jsonrpc: "2.0", method: "ping", id: 1 }),
  });
  await response.body?.cancel();
  return response.status;
}

slow(
  "a killed client's session is taken over as soon as its reconnect grace passes",
  "a server is started",
  promised(async () => {
    const server = await launchMcpHttpServer({
      clientIdleTimeoutMs: LONG_IDLE_TIMEOUT_MS,
    });
    try {
      const { sessionId, mcpSessionId } = await abandonSession(server.url);
      const killedAtMs = Date.now();
      const successor = await server.spawnClient();
      try {
        // Asked at once, the acquire waits out the killed client's grace
        // rather than refusing, and takes over when it ends.
        await acquireController(successor, sessionId);
        const tookOverAfterMs = Date.now() - killedAtMs;
        expect(tookOverAfterMs).toBeGreaterThanOrEqual(
          RECONNECT_GRACE_MS - 1_000,
        );
        expect(tookOverAfterMs).toBeLessThan(RECONNECT_GRACE_MS * 2);
        await expectExec(successor, sessionId);
        // The killed client's MCP session is still open: the takeover did
        // not wait for the idle timeout to close it.
        expect(await ping(server.url, mcpSessionId)).toBe(200);

        await successor.callTool("session.close", { session_id: sessionId });
      } finally {
        await successor.close();
      }
    } finally {
      await server.close();
    }
  }),
  { millis: TEST_TIMEOUT_MS },
);

slow(
  "a connected client keeps its controller lease however long it idles",
  "a server is started",
  promised(async () => {
    const server = await launchMcpHttpServer({
      clientIdleTimeoutMs: SHORT_IDLE_TIMEOUT_MS,
    });
    const controller = await server.spawnClient();
    const other = await server.spawnClient();
    try {
      const created = await controller.callTool<{
        session: { session_id: string };
      }>("session.create", {
        runtime: "bun",
        title: "idle-controller",
        cwd: process.cwd(),
      });
      const sessionId = created.session.session_id;

      await sleep(RECONNECT_GRACE_MS + SHORT_IDLE_TIMEOUT_MS);

      await expect(acquireController(other, sessionId)).rejects.toThrow(
        "controller lease already held",
      );
      await expectExec(controller, sessionId);

      await controller.callTool("session.close", { session_id: sessionId });
    } finally {
      await other.close();
      await controller.close();
      await server.close();
    }
  }),
  { millis: TEST_TIMEOUT_MS },
);

slow(
  "a killed client's MCP session is closed at the idle timeout, releasing its leases",
  "a server is started",
  promised(async () => {
    const server = await launchMcpHttpServer({
      clientIdleTimeoutMs: SHORT_IDLE_TIMEOUT_MS,
    });
    try {
      const { sessionId, mcpSessionId } = await abandonSession(server.url);
      await sleep(SHORT_IDLE_TIMEOUT_MS * 2);

      expect(await ping(server.url, mcpSessionId)).toBe(404);
      // Still within the reconnect grace, so only the closing released it.
      const successor = await server.spawnClient();
      try {
        await acquireController(successor, sessionId);
        await expectExec(successor, sessionId);
        await successor.callTool("session.close", { session_id: sessionId });
      } finally {
        await successor.close();
      }
    } finally {
      await server.close();
    }
  }),
  { millis: TEST_TIMEOUT_MS },
);

slow(
  "a client's request keeps its MCP session open from when it comes, however long past the idle timeout its body takes",
  "a server is started",
  promised(async () => {
    const server = await launchMcpHttpServer({
      clientIdleTimeoutMs: SHORT_IDLE_TIMEOUT_MS,
    });
    try {
      const { mcpSessionId } = await abandonSession(server.url);
      const { host, hostname, port } = new URL(server.url);
      const socket = net.connect(Number(port), hostname);
      let answer = "";
      socket.setEncoding("utf8");
      socket.on("data", (chunk) => (answer += chunk));
      socket.on("error", () => undefined);
      await new Promise((resolve) => socket.once("connect", resolve));
      try {
        const body = JSON.stringify({ jsonrpc: "2.0", method: "ping", id: 1 });
        socket.write(
          `POST /mcp HTTP/1.1\r\nHost: ${host}\r\n` +
            "Accept: application/json, text/event-stream\r\n" +
            "Content-Type: application/json\r\n" +
            `Mcp-Session-Id: ${mcpSessionId}\r\n` +
            `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n`,
        );
        await sleep(SHORT_IDLE_TIMEOUT_MS * 2);
        socket.write(body);
        while (!answer.includes("\r\n") && !socket.closed) await sleep(20);
        expect(answer.slice(0, answer.indexOf("\r\n"))).toBe("HTTP/1.1 200 OK");
      } finally {
        socket.destroy();
      }
    } finally {
      await server.close();
    }
  }),
  { millis: TEST_TIMEOUT_MS },
);
