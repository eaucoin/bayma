import { payloadValue, ProcessTransport } from "@bayma/engine";
import type { RuntimeTransport } from "@bayma/engine";

export const CPP_PROMPT = "BAYMA> ";

/** The languages bayma-cpp-host evaluates. */
export type CppLanguage = "c" | "c++";

/** The payload variable naming the host binary, per language. */
const HOST_BIN: Record<CppLanguage, string> = {
  c: "BAYMA_C_HOST_BIN",
  "c++": "BAYMA_CPP_HOST_BIN",
};

/**
 * One bayma-cpp-host per session. JIT-compiled code cannot be interrupted
 * safely, so an interrupt replaces the host; the host leads its own process
 * group, so anything a cell started goes with it.
 */
export function createCppTransport(language: CppLanguage): RuntimeTransport {
  return new ProcessTransport({
    platformId: "stdio",
    promptRe: /(?:^|[\r\n])BAYMA> /g,
    interruptStrategy: "recycle",
    command: () => ({
      file: payloadValue(HOST_BIN[language]),
      args: [`--language=${language}`],
    }),
  });
}
