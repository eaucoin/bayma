import { expect, promised, slow } from "@bayma/testing";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpStdioClient } from "../support/mcp-stdio-client.ts";
import { launchSpec } from "../support/runtimes.ts";

// The state-directory lease between two servers as they ship.

slow(
  "two servers cannot share one state directory",
  "bayma is run as it is built",
  promised(async () => {
    const root = mkdtempSync(join(tmpdir(), "bayma-lease-e2e-"));
    const spec = launchSpec();
    const stateDir = join(root, "state");
    const first = await McpStdioClient.launch(spec, { stateDir });
    try {
      // The lock's journal is in memory, never a file beside it.
      expect(
        existsSync(join(stateDir, ".bayma-state-lease.sqlite-journal")),
      ).toBe(false);
      await expect(McpStdioClient.launch(spec, { stateDir })).rejects.toThrow(
        /already in use|Connection closed/,
      );
    } finally {
      await first.close();
      rmSync(root, { recursive: true, force: true });
    }
  }),
);
