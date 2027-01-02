import { spyOn } from "bun:test";
import { promised } from "@bayma/testing";

/**
 * The body of a test that looks at what was written to stderr, which a mock
 * keeps: run with nothing kept yet, as often as it is run.
 */
export const reporting = (body: () => Promise<void> | void) =>
  promised(() => {
    spyOn(process.stderr, "write").mockClear();
    return body();
  });
