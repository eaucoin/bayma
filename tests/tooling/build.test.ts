import { expect, live, promised, slow } from "@bayma/testing";
import { spawn, spawnSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { createServer } from "node:net";
import { basename, dirname, join, resolve } from "node:path";
import { build, packageManifest } from "../../tooling/src/build.ts";
import { withTempDir } from "../support/temp.ts";

const repoRoot = resolve(import.meta.dir, "..", "..");

live(
  "the server's manifest is packages/server and carries the version",
  promised(() => {
    const manifest = packageManifest(repoRoot);
    expect(manifest.name).toBe("@bayma/server");
    expect(manifest.private).toBe(true);
    expect(manifest.version).toMatch(/^\d+\.\d+\.\d+$/);
  }),
);

/** `file` of a bundle, and every file of it that loading it loads. */
function loadedWith(file: string, seen = new Set<string>()): Set<string> {
  if (seen.has(file)) return seen;
  seen.add(file);
  const source = readFileSync(file, "utf8");
  for (const [, name] of source.matchAll(
    /^(?:import|\}) .*?"\.\/([^"]+)";$|^import "\.\/([^"]+)";$/gm,
  ))
    if (name) loadedWith(join(dirname(file), name), seen);
  return seen;
}

slow(
  "the bundle's sandbox hook runs on its entry and what that shares, none of the server beside it, which every other command imports",
  "programs are run",
  promised(async () => {
    await withTempDir(async (dir) => {
      const { bundle } = await build(repoRoot, join(dir, "dist"));
      // What the hook loads, a few KB of the server's MBs.
      const loaded = [...loadedWith(bundle)];
      const bytes = loaded.reduce((sum, file) => sum + statSync(file).size, 0);
      expect(bytes).toBeLessThan(64 * 1024);
      // Those alone, as the hook loads them: told the server's mode on its socket, it is answered.
      const alone = join(dir, "alone");
      mkdirSync(alone);
      for (const file of loaded) cpSync(file, join(alone, basename(file)));
      const stateDir = join(dir, "state");
      mkdirSync(stateDir);
      const asked: string[] = [];
      const server = createServer((socket) =>
        socket.on("data", (request) => {
          asked.push(request.toString());
          socket.end("ok\n");
        }),
      );
      await new Promise<void>((listening) =>
        server.listen(join(stateDir, "sandbox-hook.sock"), listening),
      );
      try {
        // Run beside the server, as its answer comes from this process.
        const hook = await new Promise<{
          status: number | null;
          stderr: string;
        }>((ran) => {
          const child = spawn(
            "node",
            [join(alone, "bayma.js"), "sandbox-hook", "--state-dir", stateDir],
            {
              env: {
                ...process.env,
                GVISOR_SAVE_RESTORE_AUTO_EXEC_MODE: "resume",
              },
            },
          );
          let stderr = "";
          child.stderr.on("data", (chunk: Buffer) => (stderr += chunk));
          child.on("close", (status) => ran({ status, stderr }));
        });
        expect(hook).toEqual({ status: 0, stderr: "" });
        expect(asked).toEqual(["resume\n"]);
      } finally {
        server.close();
      }
      // Any other command needs the chunks the entry left out.
      const version = spawnSync("node", [join(alone, "bayma.js"), "version"], {
        encoding: "utf8",
      });
      expect(version.status).not.toBe(0);
      expect(version.stderr).toContain("Cannot find module");
    });
  }),
);
