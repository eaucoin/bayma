import { expect, promised, slow } from "@bayma/testing";
import {
  closeSync,
  openSync,
  readFileSync,
  readSync,
  writeFileSync,
} from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import {
  McpStdioClient,
  processEnvironment,
} from "../../support/mcp-stdio-client.ts";

// A host that saves the server's sandbox again and again writes each page the
// server changed since the save before. Bun collects its whole heap after 10 s
// of quiet unless told otherwise, by a setting of its source and not of its
// documents: this holds it to what the setting is there for.

const PAGE_BYTES = 4_096;
/** The bits of a page in /proc/<pid>/pagemap that say it is in memory, and was written since they were cleared. */
const PRESENT = 1n << 63n;
const WRITTEN = 1n << 55n;

/** How many bytes of its own memory the process `pid` wrote since its pages were last marked clean. */
function written(pid: number): number {
  const pagemap = openSync(`/proc/${pid}/pagemap`, "r");
  try {
    let pages = 0;
    for (const line of readFileSync(`/proc/${pid}/maps`, "utf8").split("\n")) {
      const [, from, to, access, inode] =
        /^([0-9a-f]+)-([0-9a-f]+) (\S+) \S+ \S+ (\d+)/.exec(line) ?? [];
      if (!from || !to || !access?.includes("w") || inode !== "0") continue;
      const first = Number.parseInt(from, 16) / PAGE_BYTES;
      const count = Number.parseInt(to, 16) / PAGE_BYTES - first;
      // A heap reserves far more than it holds, in chunks read one at a time.
      const chunk = new BigUint64Array(65_536);
      for (let at = 0; at < count; at += chunk.length) {
        const bytes = Math.min(chunk.length, count - at) * 8;
        const read = readSync(pagemap, chunk, 0, bytes, (first + at) * 8);
        for (const page of chunk.subarray(0, read / 8))
          if (page & PRESENT && page & WRITTEN) pages += 1;
      }
    }
    return pages * PAGE_BYTES;
  } finally {
    closeSync(pagemap);
  }
}

slow(
  "a server rewrites little of its memory as it idles past when Bun would collect its heap",
  "it waits on the machine's clock",
  promised(async () => {
    const client = await McpStdioClient.connect({
      env: { ...processEnvironment(), BUN_IDLE_GC_SECONDS: "0" },
    });
    try {
      await sleep(2_000);
      writeFileSync(`/proc/${client.serverPid}/clear_refs`, "4");
      await sleep(12_000);
      const bytes = written(client.serverPid!);
      expect(bytes).toBeLessThan(4 * 1024 ** 2);
    } finally {
      await client.close();
    }
  }),
  { millis: 30_000 },
);
