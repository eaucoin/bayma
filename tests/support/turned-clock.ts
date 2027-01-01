import { jest } from "bun:test";
import { markSandboxResumed } from "@bayma/engine";
import { promised } from "@bayma/testing";

/**
 * A test's body whose timers and clocks are turned by hand, with jest's, and the server saved no
 * more, and the clocks the machine's again, as it ends.
 */
export const onTurnedClock = (body: () => Promise<void> | void) =>
  promised(async () => {
    jest.useFakeTimers();
    try {
      await body();
    } finally {
      markSandboxResumed();
      jest.useRealTimers();
    }
  });
