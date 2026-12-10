import { expect, test } from "bun:test";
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

test(
  "the server keeps a client's connection open idle for its next request for ten minutes, and says so",
  async () => {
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
  },
  TEST_TIMEOUT_MS,
);

test(
  "--keep-alive-ms: the server closes a connection idle that long, and Node's second to spare, once nothing came on it",
  async () => {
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
  },
  TEST_TIMEOUT_MS,
);

// The server leaves its headers timeout as Node has it, under its keep-alive
// timeout, as Node counts a request's headers timeout from the request's first
// byte, never the time its connection was idle before it: a Node that did
// would answer a connection kept alive past it 408.
test(
  "Node counts none of a connection's idle time before a request against the request's headers timeout",
  () => {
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
  },
  TEST_TIMEOUT_MS,
);
