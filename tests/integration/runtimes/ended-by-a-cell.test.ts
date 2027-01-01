import { expect, promised, slow } from "@bayma/testing";
import {
  waitForSettledExec,
  withMcpStdio,
  type ExecSnapshot,
  type McpStdioClient,
} from "../../support/mcp-stdio-client.ts";

// A cell that ends the process it runs in, or that only an interrupt of the
// whole runtime stops, ends that exec alone, whatever the runtime: the session
// goes on with a runtime started again, says what it lost, and runs the next.

const SETTLE_TIMEOUT_MS = 120_000;

interface Ending {
  readonly runtime: string;
  /** A cell that exits the process, and one that crashes it. */
  readonly exits: string;
  readonly crashes?: string;
  readonly endless: string;
  readonly next: string;
  readonly answer: string;
}

const ENDINGS: readonly Ending[] = [
  {
    runtime: "bun",
    exits: "process.exit(3)",
    crashes: 'process.kill(process.pid, "SIGSEGV"); await Bun.sleep(5_000)',
    endless: "while (true) {}",
    next: "console.log(40 + 2)",
    answer: "42",
  },
  {
    runtime: "python",
    exits: "import os\nos._exit(3)",
    crashes: "import ctypes\nctypes.string_at(0)",
    endless: "while True: pass",
    next: "print(40 + 2)",
    answer: "42",
  },
  {
    runtime: "dotnet-script",
    exits: "Environment.Exit(3);",
    crashes: "int deeper(int x) => deeper(x + 1) + 1; deeper(1)",
    endless: "while (true) {}",
    next: "Console.WriteLine(40 + 2);",
    answer: "42",
  },
  {
    runtime: "rust",
    exits: "std::process::exit(3);",
    crashes: "std::process::abort();",
    endless: "loop {}",
    next: 'println!("{}", 40 + 2);',
    answer: "42",
  },
  {
    runtime: "c",
    exits: "#include <stdlib.h>\nexit(3);",
    crashes: "int *nothing = 0; *nothing = 1;",
    endless: "for (;;) ;",
    next: "40 + 2",
    answer: "42",
  },
  {
    runtime: "cpp",
    exits: "#include <cstdlib>\nstd::exit(3);",
    crashes: "throw 5;",
    endless: "for (;;) ;",
    next: "40 + 2",
    answer: "42",
  },
  {
    runtime: "go",
    exits: 'import "os"\nos.Exit(3)',
    crashes: "func deeper(x int) int { return deeper(x+1) + 1 }\ndeeper(1)",
    endless: "for {}",
    next: 'import "fmt"\nfmt.Println(40 + 2)',
    answer: "42",
  },
  {
    runtime: "lean",
    exits: "#eval (IO.Process.exit 3 : IO Unit)",
    crashes:
      "partial def deeper (n : Nat) : Nat := deeper (n + 1) + 1\n#eval deeper 0",
    endless: "partial def spin (n : Nat) : Nat := spin (n + 1)\n#eval spin 0",
    next: "#eval 40 + 2",
    answer: "42",
  },
];

async function settled(
  client: McpStdioClient,
  sessionId: string,
  code: string,
): Promise<ExecSnapshot> {
  return waitForSettledExec(
    client,
    sessionId,
    await client.callTool<ExecSnapshot>("exec", {
      session_id: sessionId,
      code,
      yield_time_ms: 1_000,
    }),
    { timeoutMs: SETTLE_TIMEOUT_MS },
  );
}

for (const ending of ENDINGS) {
  const { runtime, exits, crashes, endless, next, answer } = ending;
  slow(
    `a ${runtime} cell that ends its process, or is interrupted, ends only its exec`,
    "a runtime is started",
    promised(async () => {
      await withMcpStdio(
        async (client) => {
          const { session } = await client.callTool<{
            session: { session_id: string };
          }>("session.create", {
            runtime,
            title: `${runtime} ended by a cell`,
            cwd: process.cwd(),
          });
          const id = session.session_id;
          const goesOn = async () => {
            const after = await settled(client, id, next);
            expect(after.error_text).toBe("");
            expect(after.status).toBe("ok");
            expect(
              `${after.stdout_text}${after.result_text}`.trim(),
            ).toStartWith(answer);
            return after;
          };
          await goesOn();
          for (const cell of [exits, ...(crashes ? [crashes] : [])]) {
            const ended = await settled(client, id, cell);
            expect(ended.status).toBe("error");
            // Told in the exec that lost it, and by the next one's notice
            // where bayma itself started the runtime again.
            expect(ended.error_text).toContain("state was lost");
            await goesOn();
          }

          const running = await client.callTool<ExecSnapshot>("exec", {
            session_id: id,
            code: endless,
            yield_time_ms: 2_000,
          });
          expect(running.done).toBe(false);
          await client.callTool("session.interrupt", { session_id: id });
          const interrupted = await waitForSettledExec(client, id, running, {
            timeoutMs: SETTLE_TIMEOUT_MS,
          });
          expect(interrupted.status).toBe("interrupted");
          const after = await goesOn();
          // Python stops the cell alone, and keeps its state.
          if (runtime === "python") expect(after.notice).toBeUndefined();
          else
            expect(after.notice).toStartWith(
              "bayma: the interrupted exec could be stopped only with this session's runtime, which was started again from its checkpoint",
            );
          await client.callTool("session.close", { session_id: id });
        },
        { defaultDurability: "checkpointed" },
      );
    }),
    { millis: 300_000 },
  );
}
