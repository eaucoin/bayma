import { expect, live, promised } from "@bayma/testing";
import { createOpaqueId } from "@bayma/engine";
import { engineOn } from "../../support/fake-engine.ts";
import { FakeTransport } from "../../support/fake-transport.ts";
import { withTempDir } from "../../support/temp.ts";

live(
  "id scope rules are enforced",
  promised(async () => {
    await withTempDir(async (dir) => {
      const transport = new FakeTransport(false);
      const { manager } = await engineOn(dir, transport);

      const one = await manager.create("conn_a", "one", dir, "controller");
      const two = await manager.create("conn_b", "two", dir, "controller");
      expect(one.sessionId).not.toBe(two.sessionId);
      expect(one.sessionId).toMatch(/^sess_[0-9a-f]{32}$/);
      expect(two.sessionId).toMatch(/^sess_[0-9a-f]{32}$/);

      const first = await manager.submitExec(one.sessionId, "conn_a", "1 + 1");
      const second = await manager.submitExec(one.sessionId, "conn_a", "2 + 2");
      expect(first.execId).not.toBe(second.execId);
      expect(first.execId).toMatch(/^exec_[0-9a-f]{32}$/);
      expect(second.execId).toMatch(/^exec_[0-9a-f]{32}$/);
    });
  }),
);

live(
  "opaque IDs retain full UUID entropy under one canonical format",
  promised(() => {
    const ids = Array.from({ length: 1_000 }, () => createOpaqueId("scope"));
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.every((id) => /^scope_[0-9a-f]{32}$/.test(id))).toBe(true);
    expect(() => createOpaqueId("../scope")).toThrow(
      "invalid opaque ID prefix",
    );
    expect(() => createOpaqueId("a".repeat(96))).toThrow(
      "invalid opaque ID prefix",
    );
    expect(createOpaqueId("a".repeat(95))).toHaveLength(128);
  }),
);
