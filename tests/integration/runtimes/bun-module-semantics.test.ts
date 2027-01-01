import { expect, promised, slow } from "@bayma/testing";
import { withEngine } from "../../support/engine-harness.ts";

slow(
  "import and require behave as in the Bun REPL",
  "a runtime is started",
  promised(async () => {
    await withEngine(async ({ actor }) => {
      const { sessionId } = await actor.create("imports");
      const exec = await actor.run(
        sessionId,
        [
          'const path = await import("node:path")',
          'console.log(require("node:path").basename("/a/b"))',
          'console.log(path.basename("/a/b"))',
          "console.log(__filename)",
          "console.log(JSON.stringify(__dirname))",
        ].join("\n"),
      );
      const transcript = exec.messages.map((message) => message.text).join("");
      expect(transcript).toContain("b");
      // Cells are transpiled as TypeScript, which names the module input.ts.
      expect(transcript).toContain("input.ts");
      expect(transcript).toContain('""');
    });
  }),
);

slow(
  "a cell that is a block runs as one, and one that is an object is that object",
  "a runtime is started",
  promised(async () => {
    await withEngine(async ({ actor }) => {
      const { sessionId } = await actor.create("blocks");
      const text = async (code: string) => {
        const exec = await actor.run(sessionId, code);
        return {
          status: exec.status,
          text: exec.messages.map((message) => message.text).join(""),
        };
      };
      expect(
        await text("{\n  const n = 20;\n  console.log(`block ${n + 1}`);\n}"),
      ).toEqual({ status: "ok", text: expect.stringContaining("block 21") });
      expect(await text("{ answer: 42 }")).toEqual({
        status: "ok",
        text: expect.stringMatching(/answer: 42/u),
      });
      expect((await text("{ const n =")).status).toBe("error");
    });
  }),
);

slow(
  "TypeScript syntax evaluates as in the Bun REPL, and JavaScript is unchanged",
  "a runtime is started",
  promised(async () => {
    await withEngine(async ({ actor }) => {
      const { sessionId } = await actor.create("typescript");
      const typed = await actor.run(
        sessionId,
        [
          "interface Point { x: number; y: number }",
          "type Pair<T> = [T, T]",
          "const identity = <T,>(value: T): T => value",
          "function norm(point: Point): number { return Math.hypot(point.x, point.y) }",
          "let pair: Pair<number> = [3, 4]",
          "const point = { x: pair[0], y: pair[1] } as Point",
          "console.log(identity<string>('typed'))",
          "norm(point)",
        ].join("\n"),
      );
      const typedTranscript = typed.messages
        .map((message) => message.text)
        .join("");
      expect(typed.status).toBe("ok");
      expect(typedTranscript).toContain("typed");
      expect(typedTranscript).toContain("5");

      const plain = await actor.run(
        sessionId,
        "const doubled = [1, 2].map((n) => n * 2)\ndoubled.join(',')",
      );
      expect(plain.status).toBe("ok");
      expect(plain.messages.map((message) => message.text).join("")).toContain(
        "2,4",
      );
    });
  }),
);
