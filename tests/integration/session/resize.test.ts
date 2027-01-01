import { expect, promised, slow } from "@bayma/testing";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { withEngine } from "../../support/engine-harness.ts";

slow(
  "a resize reaches the active transport and is persisted",
  "a runtime is started",
  promised(async () => {
    await withEngine(async ({ harness, actor }) => {
      const { sessionId } = await actor.create("resize");
      await actor.resize(sessionId, 132, 33);
      await actor.run(sessionId, "1 + 1");

      const metadata = JSON.parse(
        readFileSync(
          join(harness.stateDir, "sessions", `${sessionId}.json`),
          "utf8",
        ),
      );
      expect(metadata.cols).toBe(132);
      expect(metadata.rows).toBe(33);
    });
  }),
);
