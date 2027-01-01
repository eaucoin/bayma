import { expect, promised, slow } from "@bayma/testing";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import {
  waitForSettledExec,
  withMcpStdio,
  type ExecSnapshot,
  type McpStdioClient,
} from "../../support/mcp-stdio-client.ts";
import { withTempDir } from "../../support/temp.ts";

// What Go sessions do beyond the shared scenario corpus: a session that is
// one package, errors in the names the user wrote, and output that belongs to
// the cell that wrote it.

const EXEC_SETTLE_TIMEOUT_MS = 90_000;

async function createSession(client: McpStdioClient): Promise<string> {
  const created = await client.callTool<{ session: { session_id: string } }>(
    "session.create",
    { runtime: "go", title: "go-sessions", cwd: process.cwd() },
  );
  return created.session.session_id;
}

async function run(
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
    { timeoutMs: EXEC_SETTLE_TIMEOUT_MS },
  );
}

slow(
  "a session is one package that grows a cell at a time",
  "a runtime is started",
  promised(async () => {
    await withMcpStdio(async (client) => {
      const session = await createSession(client);
      // A type, its unexported method and field, and statements, in one cell.
      await run(
        client,
        session,
        "type tally struct{ n int }\n\nfunc (t *tally) add() { t.n++ }\n\ncount := &tally{}\ncount.add()",
      );
      expect(
        (await run(client, session, "count.add()\ncount.n")).result_text,
      ).toBe("2");
      await run(client, session, 'import "strings"');
      expect(
        (await run(client, session, 'strings.ToUpper("later")')).result_text,
      ).toBe("LATER");
      // A name declared again replaces the old one.
      await run(client, session, 'count := "replaced"');
      expect((await run(client, session, "count + count")).result_text).toBe(
        "replacedreplaced",
      );
      await client.callTool("session.close", { session_id: session });
    });
  }),
  { millis: 240_000 },
);

slow(
  "a compile error names what the user wrote, and the session keeps its state",
  "a runtime is started",
  promised(async () => {
    await withMcpStdio(async (client) => {
      const session = await createSession(client);
      await run(
        client,
        session,
        "type tally struct{ n int }\ncount := &tally{}",
      );
      const broken = await run(client, session, "count.missing");
      expect(broken.status).toBe("error");
      expect(broken.error_text).toBe(
        "count.missing undefined (type *tally has no field or method missing)",
      );
      expect((await run(client, session, "count.n")).result_text).toBe("0");
      await client.callTool("session.close", { session_id: session });
    });
  }),
  { millis: 240_000 },
);

slow(
  "a panic ends only its cell",
  "a runtime is started",
  promised(async () => {
    await withMcpStdio(async (client) => {
      const session = await createSession(client);
      await run(client, session, "kept := 41");
      const panicked = await run(client, session, 'kept++\npanic("boom")');
      expect(panicked.status).toBe("error");
      expect(panicked.error_text).toBe("panic: boom");
      // What the cell did before its panic stays done.
      expect((await run(client, session, "kept")).result_text).toBe("42");
      await client.callTool("session.close", { session_id: session });
    });
  }),
  { millis: 240_000 },
);

slow(
  "output written while no cell runs is dropped",
  "a runtime is started",
  promised(async () => {
    await withMcpStdio(async (client) => {
      const session = await createSession(client);
      await run(
        client,
        session,
        'import (\n\t"fmt"\n\t"time"\n)\ngo func() {\n\ttime.Sleep(100 * time.Millisecond)\n\tfmt.Println("late")\n}()',
      );
      await Bun.sleep(500);
      const next = await run(client, session, 'fmt.Println("next")');
      expect(next.stdout_text).toBe("next\n");
      await client.callTool("session.close", { session_id: session });
    });
  }),
  { millis: 240_000 },
);

slow(
  "unexported fields reach later cells and stay out of JSON",
  "a runtime is started",
  promised(async () => {
    await withMcpStdio(async (client) => {
      const session = await createSession(client);
      await run(
        client,
        session,
        'import "encoding/json"\ntype point struct {\n\tName   string\n\tsecret int\n}\nv := point{"a", 1}',
      );
      expect(
        (await run(client, session, "data, _ := json.Marshal(v)\nstring(data)"))
          .result_text,
      ).toBe('{"Name":"a"}');
      expect((await run(client, session, "v.secret")).result_text).toBe("1");
      await client.callTool("session.close", { session_id: session });
    });
  }),
  { millis: 240_000 },
);

// A host keeps its module, every plugin it mapped in it, for as long as it
// runs; the server removes it once the host has ended and the generation has
// moved on past its end, as an interrupt recycles the host.
slow(
  "a recycled host's module goes, and its successor's stays",
  "a runtime is started",
  promised(async () => {
    await withTempDir(async (stateDir) => {
      await withMcpStdio(
        async (client) => {
          const session = await createSession(client);
          const modules = () =>
            readdirSync(join(stateDir, "scratch", session, "go")).sort();
          expect((await run(client, session, "kept := 41")).status).toBe("ok");
          const [first] = modules();
          expect(modules()).toEqual([first!]);
          const looping = await client.callTool<ExecSnapshot>("exec", {
            session_id: session,
            code: "for {\n}",
            yield_time_ms: 1_000,
          });
          await client.callTool("session.interrupt", { session_id: session });
          await waitForSettledExec(client, session, looping, {
            timeoutMs: EXEC_SETTLE_TIMEOUT_MS,
          });
          expect((await run(client, session, "41 + 1")).result_text).toBe("42");
          // The recycled host's module is gone; its successor's is its own.
          const after = modules();
          expect(after).toHaveLength(1);
          expect(after[0]).not.toBe(first);
          await client.callTool("session.close", { session_id: session });
        },
        { stateDir },
      );
    });
  }),
  { millis: 240_000 },
);

// A Go host keeps each cell's plugin loaded: past the server's runtime memory
// budget, as a host that comes to hold 64 MiB of its own more than it started
// with is past one of 32 MiB, it is started again from the session's checkpoint
// once an exec has ended, and the next exec told why. A plugin's text is no
// memory of its own, as the kernel takes it back as it needs.
slow(
  "a Go host past the runtime memory budget is started again from its checkpoint, the next exec told why",
  "a runtime is started",
  promised(async () => {
    await withMcpStdio(
      async (client) => {
        const sessionId = await createSession(client);
        const first = await run(
          client,
          sessionId,
          "bayma_write_checkpoint(41)\nvar held = make([]byte, 64<<20)\nfor i := range held {\n\theld[i] = 1\n}\nos.Getpid()",
        );
        expect(first.status).toBe("ok");
        expect(first.notice).toBeUndefined();
        const second = await run(
          client,
          sessionId,
          'import "fmt"\nvar answer int\nbayma_read_checkpoint(&answer)\nfmt.Sprintf("%d %d", answer+1, os.Getpid())',
        );
        expect(second.status).toBe("ok");
        expect(second.notice ?? "").toMatch(
          /^bayma: this session's runtime came to hold \d+ MiB more than it held as it started, past the server's runtime memory budget of 32 MiB, as it keeps each cell's plugin loaded, which Go never unloads, so it was started again from its checkpoint: only its checkpointed state survived, and the rest of its live state is gone\.$/,
        );
        const [answer, pid] = (second.result_text ?? "")
          .replaceAll('"', "")
          .trim()
          .split(" ");
        expect(answer).toBe("42");
        expect(pid).not.toBe((first.result_text ?? "").trim());
      },
      {
        defaultDurability: "checkpointed",
        serverArgs: ["--runtime-memory-budget-mb", "32"],
      },
    );
  }),
  { millis: EXEC_SETTLE_TIMEOUT_MS * 3 },
);
