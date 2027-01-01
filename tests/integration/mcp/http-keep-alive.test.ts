import { expect, promised, slow } from "@bayma/testing";
import { spawnSync } from "node:child_process";
import net from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { launchMcpHttpServer } from "../../support/mcp-http-client.ts";
import { nodeExecutable } from "../../support/runtimes.ts";

const TEST_TIMEOUT_MS = 30_000;
// Longer than Node keeps a connection alive for a next request unless told,
// five seconds and its one second to spare.
const PAST_NODE_KEEP_ALIVE_MS = 7_000;

/** A connection to `url`'s server, with what it has been answered. */
async function connect(url: string) {
  const { host, hostname, port } = new URL(url);
  const socket = net.connect(Number(port), hostname);
  let answers = "";
  let closed = false;
  socket.setEncoding("utf8");
  socket.on("data", (chunk) => (answers += chunk));
  socket.on("error", () => undefined);
  socket.on("close", () => (closed = true));
  await new Promise((resolve) => socket.once("connect", resolve));
  const statuses = () => answers.match(/HTTP\/1\.1 \d+/g) ?? [];
  return {
    socket,
    closed: () => closed,
    answers: () => answers,
    /** Asks for the server's status on this connection, and waits for its answer. */
    status: async (): Promise<{ statuses: string[]; keepAlive?: string }> => {
      const count = statuses().length;
      socket.write(`GET /status HTTP/1.1\r\nHost: ${host}\r\n\r\n`);
      const deadline = Date.now() + 5_000;
      while (statuses().length <= count && !closed && Date.now() < deadline) {
        await sleep(20);
      }
      return {
        statuses: statuses(),
        keepAlive: answers.match(/^Keep-Alive: (.*)\r$/im)?.[1],
      };
    },
  };
}

slow(
  "the server keeps a client's connection open idle for its next request for ten minutes, and says so",
  "a server is started",
  promised(async () => {
    const server = await launchMcpHttpServer();
    const connection = await connect(server.url);
    try {
      expect(await connection.status()).toEqual({
        statuses: ["HTTP/1.1 200"],
        keepAlive: "timeout=600",
      });
      await sleep(PAST_NODE_KEEP_ALIVE_MS);
      expect(connection.closed()).toBe(false);
      expect((await connection.status()).statuses).toEqual([
        "HTTP/1.1 200",
        "HTTP/1.1 200",
      ]);
    } finally {
      connection.socket.destroy();
      await server.close();
    }
  }),
  { millis: TEST_TIMEOUT_MS },
);

slow(
  "--keep-alive-ms: the server closes a connection idle that long, and Node's second to spare, once nothing came on it",
  "a server is started",
  promised(async () => {
    const server = await launchMcpHttpServer({ keepAliveMs: 1_000 });
    const connection = await connect(server.url);
    try {
      expect(await connection.status()).toEqual({
        statuses: ["HTTP/1.1 200"],
        keepAlive: "timeout=1",
      });
      await sleep(1_500);
      expect(connection.closed()).toBe(false);
      await sleep(1_500);
      expect(connection.closed()).toBe(true);
    } finally {
      connection.socket.destroy();
      await server.close();
    }
  }),
  { millis: TEST_TIMEOUT_MS },
);

slow(
  "a stopping server keeps no connection for a next request: a client's stream, ended as the stop closes its session, leaves its connection closed at once, not a second on",
  "a server is started",
  promised(async () => {
    const server = await launchMcpHttpServer();
    const { host } = new URL(server.url);
    const initialized = await fetch(server.url, {
      method: "POST",
      headers: {
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "bayma-test-client", version: "1.0.0" },
        },
      }),
    });
    await initialized.text();
    const mcpSessionId = initialized.headers.get("mcp-session-id")!;
    const connection = await connect(server.url);
    try {
      connection.socket.write(
        `GET /mcp HTTP/1.1\r\nHost: ${host}\r\nAccept: text/event-stream\r\n` +
          `Mcp-Session-Id: ${mcpSessionId}\r\n\r\n`,
      );
      while (!connection.answers().includes("\r\n\r\n")) await sleep(20);
      expect(connection.answers()).toStartWith("HTTP/1.1 200");
      // The stop closes the session, which ends its stream and leaves the
      // connection idle after the server has begun to close; the process
      // itself may take longer to end, as its toolbelt install stops. Node's
      // keep-alive allowance, the stop's backstop, would take a second.
      process.kill(server.child.pid!, "SIGTERM");
      const deadline = Date.now() + 500;
      while (!connection.closed() && Date.now() < deadline) await sleep(20);
      expect(connection.closed()).toBe(true);
    } finally {
      connection.socket.destroy();
      await server.close();
    }
  }),
  { millis: TEST_TIMEOUT_MS },
);

slow(
  "--keep-alive-ms takes up to a second short of the longest timer Node holds, which it times a kept connection a second past, and no more",
  "a server is started",
  promised(async () => {
    const longest = 2_147_483_647 - 1_000;
    const server = await launchMcpHttpServer({ keepAliveMs: longest });
    const connection = await connect(server.url);
    try {
      expect(await connection.status()).toEqual({
        statuses: ["HTTP/1.1 200"],
        keepAlive: `timeout=${Math.floor(longest / 1000)}`,
      });
    } finally {
      connection.socket.destroy();
      await server.close();
    }
    await expect(
      launchMcpHttpServer({ keepAliveMs: longest + 1 }),
    ).rejects.toThrow();
  }),
  { millis: TEST_TIMEOUT_MS },
);

slow(
  "a connection the server refuses for its token is closed as it is answered, one it serves kept alive",
  "a server is started",
  promised(async () => {
    const server = await launchMcpHttpServer({
      bearerToken: "keep-alive-token",
    });
    const { host } = new URL(server.url);
    const ask = async (authorization?: string) => {
      const connection = await connect(server.url);
      connection.socket.write(
        `GET /status HTTP/1.1\r\nHost: ${host}\r\n` +
          (authorization ? `Authorization: ${authorization}\r\n` : "") +
          "\r\n",
      );
      while (!connection.answers().includes("\r\n\r\n")) await sleep(20);
      await sleep(300);
      return connection;
    };
    const refused = await ask();
    const served = await ask("Bearer keep-alive-token");
    try {
      expect(refused.answers()).toStartWith("HTTP/1.1 401");
      expect(refused.closed()).toBe(true);
      expect(served.answers()).toStartWith("HTTP/1.1 200");
      expect(served.closed()).toBe(false);
    } finally {
      refused.socket.destroy();
      served.socket.destroy();
      await server.close();
    }
  }),
  { millis: TEST_TIMEOUT_MS },
);

// The server leaves its headers timeout as Node has it, under its keep-alive
// timeout, as Node counts a request's headers timeout from the request's first
// byte, never the time its connection was idle before it: a Node that did
// would answer a connection kept alive past it 408.
slow(
  "Node counts none of a connection's idle time before a request against the request's headers timeout",
  "a server is started",
  promised(() => {
    const served = spawnSync(
      nodeExecutable(),
      [
        "--input-type=module",
        "--eval",
        `
        import http from "node:http";
        import net from "node:net";
        const server = http.createServer(
          { headersTimeout: 500, requestTimeout: 1_000, connectionsCheckingInterval: 50, keepAliveTimeout: 10_000 },
          (_request, response) => response.end(),
        );
        await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
        const socket = net.connect(server.address().port, "127.0.0.1");
        let answers = "";
        socket.setEncoding("utf8");
        socket.on("data", (chunk) => (answers += chunk));
        const request = "GET / HTTP/1.1\\r\\nHost: x\\r\\n\\r\\n";
        const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
        socket.write(request);
        await sleep(200);
        await sleep(2_000);
        socket.write(request);
        await sleep(200);
        console.log(JSON.stringify(answers.match(/HTTP\\/1\\.1 \\d+/g)));
        socket.destroy();
        server.close();
        `,
      ],
      { encoding: "utf8", timeout: 10_000 },
    );
    expect(served.stderr).toBe("");
    expect(JSON.parse(served.stdout)).toEqual(["HTTP/1.1 200", "HTTP/1.1 200"]);
  }),
  { millis: TEST_TIMEOUT_MS },
);
