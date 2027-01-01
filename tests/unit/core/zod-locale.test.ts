import { expect, promised, slow } from "@bayma/testing";
import { resolve } from "node:path";

const repoRoot = resolve(import.meta.dir, "..", "..", "..");

// Each module whose schemas say why they refuse, alone in a process of its
// own: no other module of the process, zod's classic API among them, has set
// zod's locale for it.
for (const module of [
  "packages/core/src/mcp/tools.ts",
  "packages/core/src/session/catalog-store.ts",
  "packages/core/src/session/exec-history-store.ts",
  "packages/core/src/session/state-generation.ts",
]) {
  slow(
    `${module} says in English why its schemas refuse`,
    "a program is run",
    promised(() => {
      const said = Bun.spawnSync(
        [
          process.execPath,
          "-e",
          `await import(${JSON.stringify(resolve(repoRoot, module))});
const z = await import("zod/mini");
console.log(z.number().safeParse("1").error?.issues[0]?.message);`,
        ],
        { cwd: repoRoot },
      );
      expect(said.stderr.toString()).toBe("");
      expect(said.stdout.toString()).toBe(
        "Invalid input: expected number, received string\n",
      );
    }),
  );
}
