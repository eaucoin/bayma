import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { askServer } from "@bayma/sandbox-hook";
import { BunServices } from "@effect/platform-bun";
import { Effect } from "effect";
import { PROGRAM } from "../../tooling/src/build.ts";

export { RUNTIME_IDS, type RuntimeId } from "@bayma/model";

// Timeouts shared by every test that launches a real runtime. dotnet-script
// and the Rust host compile on first start, so their settle budgets are long.
export const EXEC_SETTLE_TIMEOUT_MS = 90_000;
export const RUNTIME_CONTRACT_TEST_TIMEOUT_MS = 240_000;
export const MCP_REQUEST_TIMEOUT_MS = 90_000;
export const MCP_RESOURCE_TIMEOUT_MS = 5_000;

export interface LaunchSpec {
  command: string;
  args: string[];
  binaryLabel: string;
}

const repoRoot = resolve(import.meta.dir, "..", "..");

/** The server as it ships: `BAYMA_PROGRAM`, else the build's, which `bun run test` makes. */
export function launchSpec(): LaunchSpec {
  const program = resolve(
    process.env.BAYMA_PROGRAM ?? resolve(repoRoot, "dist", PROGRAM),
  );
  if (!existsSync(program))
    throw new Error(`${program} is missing; run bun run build`);
  return { command: program, args: [], binaryLabel: program };
}

/**
 * Runs `bayma sandbox-hook` for the server of `stateDir`, unless none is
 * named, as gVisor runs it, with its mode in the environment, or else named
 * first, and the variables `env` beside. Returns how it exited, and its
 * stderr.
 */
export async function runSandboxHookCommand(
  stateDir: string | undefined,
  mode: string,
  modeIn: "environment" | "arguments" = "environment",
  env: Readonly<Record<string, string>> = {},
): Promise<{ status: number; stderr: string }> {
  const launch = launchSpec();
  const child = Bun.spawn(
    [
      launch.command,
      ...launch.args,
      "sandbox-hook",
      ...(modeIn === "arguments" ? [mode] : []),
      ...(stateDir === undefined ? [] : ["--state-dir", stateDir]),
    ],
    {
      env:
        modeIn === "environment"
          ? { ...process.env, ...env, GVISOR_SAVE_RESTORE_AUTO_EXEC_MODE: mode }
          : { ...process.env, ...env },
      stdout: "ignore",
      stderr: "pipe",
    },
  );
  const [status, stderr] = await Promise.all([
    child.exited,
    new Response(child.stderr).text(),
  ]);
  return { status, stderr };
}

/** Has the server of `stateDir` ready itself for a save that leaves its sandbox running. */
export function saveLeavingRunning(stateDir: string): Promise<unknown> {
  return Effect.runPromise(
    askServer(stateDir, {
      mode: "save",
      leavesRunning: true,
      hostSyncs: false,
    }).pipe(Effect.provide(BunServices.layer)),
  );
}
