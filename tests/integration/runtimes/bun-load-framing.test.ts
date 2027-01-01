import { expect, promised, slow } from "@bayma/testing";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { execFilePath } from "@bayma/engine";
import { withEngine } from "../../support/engine-harness.ts";

slow(
  "a multiline submission is loaded from a file that is removed once the exec finishes",
  "a runtime is started",
  promised(async () => {
    await withEngine(async ({ harness, actor }) => {
      const { sessionId } = await actor.create("multi");
      const { execId } = await actor.submit(
        sessionId,
        "const a = 40;\nconst b = 2;\nconsole.log(a + b);\na + b",
      );
      await actor.waitForExec(sessionId, execId);

      expect(
        existsSync(
          execFilePath(
            join(harness.stateDir, "execs"),
            sessionId,
            execId,
            "x.ts",
          ),
        ),
      ).toBe(false);
    });
  }),
);
