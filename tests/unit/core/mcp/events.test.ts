import { expect, live, promised } from "@bayma/testing";
import type { McpServer } from "@modelcontextprotocol/server";
import {
  SubscribedResourceUpdatePublisher,
  SERVER_EVENTS_URI,
} from "@bayma/engine";

live(
  "resource update projection coalesces output bursts",
  promised(async () => {
    let releaseFirstSend: () => void = () => {};
    const firstSendBlocked = new Promise<void>((resolve) => {
      releaseFirstSend = resolve;
    });
    let updateCalls = 0;
    const server = {
      server: {
        sendResourceListChanged: async () => undefined,
        sendResourceUpdated: async () => {
          updateCalls += 1;
          if (updateCalls === 1) await firstSendBlocked;
        },
      },
    } as unknown as McpServer;
    const publisher = new SubscribedResourceUpdatePublisher(
      server,
      new Set([SERVER_EVENTS_URI]),
    );

    publisher.publish({
      type: "exec/ptyDelta",
      sessionId: "sess_1",
      execId: "exec_1",
      seq: 1,
      channel: "pty",
      dataBase64: "eA==",
    });
    for (let seq = 2; seq <= 1_000; seq += 1) {
      publisher.publish({
        type: "exec/ptyDelta",
        sessionId: "sess_1",
        execId: "exec_1",
        seq,
        channel: "pty",
        dataBase64: "eA==",
      });
    }
    releaseFirstSend();
    await publisher.flush();

    expect(updateCalls).toBe(2);
  }),
);
