import { Buffer } from "node:buffer";
import { expect, live, promised } from "@bayma/testing";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import {
  createMcpApplication,
  createModelSurface,
  sessionExecImageUri,
} from "@bayma/engine";
import { engineOn } from "../../../support/fake-engine.ts";
import { FakeRuntime } from "../../../support/fake-runtime.ts";
import { withTempDir } from "../../../support/temp.ts";

// A one-pixel PNG.
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);

live(
  "snapshots carry the images an exec showed as image content, and each image is a blob resource",
  promised(async () => {
    await withTempDir(async (dir) => {
      const fake = new FakeRuntime(false);
      const { manager, languages } = await engineOn(dir, fake, {
        resolveCreatePolicy: () => ({ durabilityMode: "ephemeral" }),
      });
      const { sessionId } = await manager.create("actor", "images", dir);
      const { execId } = await manager.submitExec(sessionId, "actor", "show()");
      await fake.given(sessionId);
      const payloadPath = join(dir, "plot.png");
      writeFileSync(payloadPath, PNG);
      fake.say(
        sessionId,
        { kind: "stdout", text: "plotted\n" },
        { kind: "image", payloadPath },
        { kind: "result", text: "42" },
      );
      fake.end(sessionId);
      while (manager.exec(sessionId, execId).status !== "ok")
        await Bun.sleep(1);

      const application = createMcpApplication(
        manager,
        () => "actor",
        10_000,
        createModelSurface(languages, 10_000),
      );
      const client = new Client({
        name: "bayma-test-client",
        version: "1.0.0",
      });
      const [clientTransport, serverTransport] =
        InMemoryTransport.createLinkedPair();
      try {
        await Promise.all([
          application.server.connect(serverTransport),
          client.connect(clientTransport),
        ]);
        const uri = sessionExecImageUri(sessionId, execId, 2);

        const waited = await client.callTool({
          name: "wait",
          arguments: { session_id: sessionId, exec_id: execId },
        });
        expect(waited.isError).toBeFalsy();
        expect(waited.content).toEqual([
          { type: "text", text: "plotted\n42" },
          {
            type: "image",
            data: PNG.toString("base64"),
            mimeType: "image/png",
          },
        ]);
        expect(waited.structuredContent).toMatchObject({
          stdout_text: "plotted\n",
          result_text: "42",
          images: [{ seq: 2, mime_type: "image/png", uri }],
        });

        // A later snapshot holds only what came at or after its from_seq.
        const later = await client.callTool({
          name: "wait",
          arguments: { session_id: sessionId, exec_id: execId, from_seq: 3 },
        });
        expect(later.content).toEqual([{ type: "text", text: "42" }]);
        expect(later.structuredContent).toMatchObject({ images: [] });

        const templates = await client.listResourceTemplates();
        expect(
          templates.resourceTemplates.map((template) => template.uriTemplate),
        ).toContain("bayma:///session/{sessionId}/exec/{execId}/image/{seq}");
        expect((await client.readResource({ uri })).contents).toEqual([
          { uri, mimeType: "image/png", blob: PNG.toString("base64") },
        ]);
        await expect(
          client.readResource({
            uri: sessionExecImageUri(sessionId, execId, 1),
          }),
        ).rejects.toThrow("has no image at seq 1");
      } finally {
        await client.close();
        await application.server.close();
        await manager.shutdown();
      }
    });
  }),
);
