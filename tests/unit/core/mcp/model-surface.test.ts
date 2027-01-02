import { expect, live, promised } from "@bayma/testing";
import { createEngine, createModelSurface, RUNTIME_IDS } from "@bayma/engine";
import { bun } from "@bayma/runtime-bun";
import { c, cpp } from "@bayma/runtime-cpp";
import { dotnetScript } from "@bayma/runtime-dotnet-script";
import { go } from "@bayma/runtime-go";
import { lean } from "@bayma/runtime-lean";
import { python } from "@bayma/runtime-python";
import { rust } from "@bayma/runtime-rust";
import { withTempDir } from "../../../support/temp.ts";

const LANGUAGES = [go, lean, cpp, c, rust, dotnetScript, python, bun];

const ONE = {
  maxSessions: 1,
  warnUsagePercent: 75,
  defaultCols: 80,
  defaultRows: 24,
};

live(
  "the model is told of every language there is, and of no other",
  promised(() => {
    const surface = createModelSurface(LANGUAGES, 1_000);
    expect(surface.serverName).toBe("bayma");
    expect(surface.instructions).toContain("defaults to 1000 tokens");
    for (const { heading, description } of LANGUAGES)
      expect(surface.instructions).toContain(`${heading}: ${description}`);

    const pythonOnly = createModelSurface([python], 2_000);
    expect(pythonOnly.instructions).toContain("long-lived Python sessions");
    expect(pythonOnly.instructions).not.toContain(bun.description);
  }),
);

live(
  "an engine has its languages in the product's order, each once, and a session names its own unless there is one",
  promised(async () => {
    await withTempDir(async (stateDir) => {
      const engineOf = (languages: typeof LANGUAGES) =>
        createEngine(languages, { stateDir, ...ONE }, () => undefined);
      const engine = await engineOf(LANGUAGES);
      try {
        expect(engine.manager.runtimeIds()).toEqual([...RUNTIME_IDS]);
        await expect(
          engine.manager.create("actor", "unnamed", stateDir),
        ).rejects.toThrow("runtime must be selected");
      } finally {
        await engine.shutdown();
      }
      await expect(engineOf([])).rejects.toThrow("at least one language");
      await expect(engineOf([bun, python, bun])).rejects.toThrow(
        "language given twice: bun",
      );
    });
  }),
);
